import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { CloseStream, OpenStream, StreamCloseReason, StreamOpened } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { AgentTunnel, StreamOverflowError, StreamRefusedError, TunnelCapacityError, TunnelLostError } from '../agent-tunnel.js'
import { FakeTunnelSocket } from './fake-tunnel-socket.js'

class TunnelWorld
{
    public static readonly Name = 'acme.hives.pragmatic-tech.ai'
    public static readonly Other = 'beta.hives.pragmatic-tech.ai'
    public readonly Socket = new FakeTunnelSocket()
    public readonly Tunnel = new AgentTunnel(this.Socket, [TunnelWorld.Name], { PollMs: 5, OpenTimeoutMs: 300 })

    public static Settle(ms = 20): Promise<void>
    {
        return new Promise(resolve => setTimeout(resolve, ms))
    }
}

describe('AgentTunnel', () =>
{
    it('opens a stream for an announced name and moves bytes both ways in id-prefixed frames', async () =>
    {
        const world = new TunnelWorld()
        const stream = await world.Tunnel.OpenStream(TunnelWorld.Name)
        const [id] = world.Socket.OpenedStreamIds()
        assert.equal(id, 1)
        stream.write(Buffer.from('hello'))
        await TunnelWorld.Settle()
        assert.equal(world.Socket.DataOf(1).toString(), 'hello')
        const got: Buffer[] = []
        stream.on('data', (chunk: Buffer) => got.push(chunk))
        world.Socket.AgentSends(1, Buffer.from('world'))
        await TunnelWorld.Settle()
        assert.equal(Buffer.concat(got).toString(), 'world')
    })

    it('splits a large write into frames of at most 64 KiB', async () =>
    {
        const world = new TunnelWorld()
        const stream = await world.Tunnel.OpenStream(TunnelWorld.Name)
        stream.write(Buffer.alloc(150_000, 1))
        await TunnelWorld.Settle()
        assert.ok(world.Socket.Data.length >= 3)
        assert.ok(world.Socket.Data.every(entry => entry.Payload.length <= 65_536))
        assert.equal(world.Socket.DataOf(1).length, 150_000)
    })

    it('a name the tunnel does not serve, or one the agent refuses, is not opened', async () =>
    {
        const world = new TunnelWorld()
        await assert.rejects(world.Tunnel.OpenStream(TunnelWorld.Other), StreamRefusedError)
        world.Socket.AutoOpen = false
        const pending = world.Tunnel.OpenStream(TunnelWorld.Name)
        world.Socket.AgentSays(new CloseStream(1, StreamCloseReason.Refused))
        await assert.rejects(pending, StreamRefusedError)
        const silent = world.Tunnel.OpenStream(TunnelWorld.Name)
        await assert.rejects(silent, StreamRefusedError)
    })

    it('a dropped tunnel closes its streams with tunnel-lost and refuses new ones', async () =>
    {
        const world = new TunnelWorld()
        const first = await world.Tunnel.OpenStream(TunnelWorld.Name)
        const second = await world.Tunnel.OpenStream(TunnelWorld.Name)
        const errors: unknown[] = []
        first.on('error', error => errors.push(error))
        second.on('error', error => errors.push(error))
        world.Socket.Drop()
        await TunnelWorld.Settle()
        assert.equal(errors.length, 2)
        assert.ok(errors.every(error => error instanceof TunnelLostError && error.Reason === TunnelLostError.ReasonCode))
        assert.ok(first.destroyed && second.destroyed)
        assert.equal(world.Tunnel.StreamCount, 0)
        await assert.rejects(world.Tunnel.OpenStream(TunnelWorld.Name), TunnelLostError)
    })

    it('a pending open is rejected when the tunnel drops', async () =>
    {
        const world = new TunnelWorld()
        world.Socket.AutoOpen = false
        const pending = world.Tunnel.OpenStream(TunnelWorld.Name)
        world.Socket.Drop()
        await assert.rejects(pending, TunnelLostError)
    })

    it('the 65th stream on a tunnel is refused', async () =>
    {
        const world = new TunnelWorld()
        for (let index = 0; index < AgentTunnel.MaxStreams; index += 1)
        {
            await world.Tunnel.OpenStream(TunnelWorld.Name)
        }
        await assert.rejects(world.Tunnel.OpenStream(TunnelWorld.Name), TunnelCapacityError)
        assert.equal(world.Tunnel.StreamCount, 64)
    })

    it('back-pressure holds a write while more than 1 MiB is buffered, and the client is paused meanwhile', async () =>
    {
        const world = new TunnelWorld()
        const stream = await world.Tunnel.OpenStream(TunnelWorld.Name)
        world.Socket.BufferedAmount = 2 * 1024 * 1024
        let written = false
        const accepted = stream.write(Buffer.alloc(1000, 2), () => { written = true })
        await TunnelWorld.Settle(60)
        assert.equal(written, false, 'the write completes only when the socket drains')
        assert.equal(accepted, true)
        assert.equal(stream.write(Buffer.alloc(70_000, 3)), false, 'a producer feeding it is told to stop')
        world.Socket.BufferedAmount = 0
        await TunnelWorld.Settle(60)
        assert.equal(written, true)
    })

    it('a client that stops reading is reset once its unread bytes pass the limit; the tunnel and the other streams go on', async () =>
    {
        const socket = new FakeTunnelSocket()
        const tunnel = new AgentTunnel(socket, [TunnelWorld.Name], { PollMs: 5, OpenTimeoutMs: 300, StreamBufferBytes: 200_000 })
        const slow = await tunnel.OpenStream(TunnelWorld.Name)
        const quick = await tunnel.OpenStream(TunnelWorld.Name)
        const errors: unknown[] = []
        slow.on('error', error => errors.push(error))
        const got: Buffer[] = []
        quick.on('data', (chunk: Buffer) => got.push(chunk))
        slow.pause()
        for (let index = 0; index < 5; index += 1)
        {
            socket.AgentSends(1, Buffer.alloc(60_000, 4))
        }
        await TunnelWorld.Settle()
        assert.ok(errors.length === 1 && errors[0] instanceof StreamOverflowError)
        assert.ok(slow.destroyed)
        assert.equal(socket.Closed, false, 'the tunnel stays up: one client cannot wedge it')
        assert.equal(socket.ClosedStreams().filter(frame => frame.StreamId === 1 && frame.Reason === StreamCloseReason.Error).length, 1, 'the agent is told to drop the stream')
        socket.AgentSends(2, Buffer.from('still flowing'))
        await TunnelWorld.Settle()
        assert.equal(Buffer.concat(got).toString(), 'still flowing')
        assert.equal(tunnel.StreamCount, 1)
    })

    it('a remote close ends the stream; a local destroy tells the agent', async () =>
    {
        const world = new TunnelWorld()
        const remote = await world.Tunnel.OpenStream(TunnelWorld.Name)
        remote.resume()
        world.Socket.AgentSays(new CloseStream(1, StreamCloseReason.Done))
        await TunnelWorld.Settle()
        assert.ok(remote.destroyed)
        assert.equal(world.Socket.ClosedStreams().length, 0, 'it was closed by the agent, nothing to send back')
        const local = await world.Tunnel.OpenStream(TunnelWorld.Name)
        local.destroy()
        await TunnelWorld.Settle()
        const sent = world.Socket.ClosedStreams()
        assert.equal(sent.length, 1)
        assert.equal(sent[0]?.StreamId, 2)
        assert.equal(world.Tunnel.StreamCount, 0)
    })

    it('a malformed control frame, a stream-opened for nothing, or an oversized data frame closes the tunnel', async () =>
    {
        const world = new TunnelWorld()
        world.Socket.AgentSays(new StreamOpened(99))
        assert.equal(world.Socket.Closed, true)
        const another = new TunnelWorld()
        another.Socket.AgentSends(1, Buffer.alloc(70_000))
        assert.equal(another.Socket.Closed, true)
        const third = new TunnelWorld()
        third.Socket.AgentSays(new OpenStream(5, TunnelWorld.Name))
        assert.equal(third.Socket.Closed, true)
    })

    it('Withdraw tells the agent which names the edge still relays to it', async () =>
    {
        const world = new TunnelWorld()
        world.Tunnel.Announce([TunnelWorld.Name, TunnelWorld.Other])
        world.Tunnel.Withdraw(TunnelWorld.Name)
        assert.deepEqual(world.Socket.ReadyNames(), [[TunnelWorld.Name, TunnelWorld.Other], [TunnelWorld.Other]])
        assert.equal(world.Tunnel.Serves(TunnelWorld.Name), false)
    })
})
