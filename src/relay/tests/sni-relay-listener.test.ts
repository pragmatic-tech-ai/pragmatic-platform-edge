import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { connect, type Socket } from 'node:net'
import { CloseStream, StreamCloseReason } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { AgentTunnel } from '../agent-tunnel.js'
import { RelayDiagnostics, type RelayDiagnosticsOptions } from '../relay-diagnostics.js'
import { SniRelayListener, type SniRelayOptions } from '../sni-relay-listener.js'
import { TunnelTable } from '../tunnel-table.js'
import { FakeTunnelSocket } from './fake-tunnel-socket.js'
import { HelloFixtures } from './hello-fixtures.js'

class RelayWorld
{
    public static readonly Name = 'acme.hives.pragmatic-tech.ai'
    public static readonly Unserved = 'nobody.hives.pragmatic-tech.ai'
    private static readonly Loopback = '127.0.0.1'
    public readonly Table = new TunnelTable()
    public readonly Socket = new FakeTunnelSocket()
    public readonly Tunnel = new AgentTunnel(this.Socket, [], { PollMs: 5 })
    public readonly Log: string[] = []
    public readonly Diagnostics: RelayDiagnostics
    public Listener: SniRelayListener

    public constructor(options: SniRelayOptions = {}, diagnostics: RelayDiagnosticsOptions = {})
    {
        this.Table.Admit(this.Tunnel, [RelayWorld.Name])
        this.Diagnostics = new RelayDiagnostics({ ...diagnostics, Log: line => this.Log.push(line) })
        this.Listener = new SniRelayListener(this.Table, this.Diagnostics, options)
    }

    public static Hello(name: string): Buffer
    {
        return HelloFixtures.Records(HelloFixtures.HandshakeMessage([[0, HelloFixtures.ServerName(name)]]))
    }

    public async Start(): Promise<number>
    {
        await this.Listener.Listen(0, RelayWorld.Loopback)
        return this.Listener.Address().port
    }

    public static Client(port: number): Socket
    {
        const client = connect(port, RelayWorld.Loopback)
        client.on('error', () => undefined)
        return client
    }

    public static Settle(ms = 50): Promise<void>
    {
        return new Promise(resolve => setTimeout(resolve, ms))
    }

    public static Closed(client: Socket): Promise<{ Error?: NodeJS.ErrnoException, Data: Buffer }>
    {
        return new Promise(resolve =>
        {
            const chunks: Buffer[] = []
            let error: NodeJS.ErrnoException | undefined
            client.on('data', (chunk: Buffer) => chunks.push(chunk))
            client.on('error', (e: NodeJS.ErrnoException) => { error = e })
            client.on('close', () => resolve({ Error: error, Data: Buffer.concat(chunks) }))
        })
    }
}

describe('SniRelayListener', () =>
{
    it('a connection for an admitted name is piped byte-for-byte through a stream, the first bytes included', async () =>
    {
        const world = new RelayWorld()
        const port = await world.Start()
        const hello = RelayWorld.Hello(RelayWorld.Name)
        const client = RelayWorld.Client(port)
        client.write(hello)
        await RelayWorld.Settle()
        client.write(Buffer.from('later bytes'))
        await RelayWorld.Settle()
        assert.ok(world.Socket.DataOf(1).equals(Buffer.concat([hello, Buffer.from('later bytes')])))
        const got: Buffer[] = []
        client.on('data', (chunk: Buffer) => got.push(chunk))
        world.Socket.AgentSends(1, Buffer.from('server hello'))
        await RelayWorld.Settle()
        assert.equal(Buffer.concat(got).toString(), 'server hello')
        client.destroy()
        await RelayWorld.Settle()
        assert.equal(world.Socket.ClosedStreams().length, 1, 'the agent is told the client went away')
        await world.Listener.Close()
    })

    it('an unserved name, a bad hello and a silent client each get a TCP reset or close, not a hang', async () =>
    {
        const world = new RelayWorld({ HelloTimeoutMs: 150 })
        const port = await world.Start()
        const unserved = RelayWorld.Client(port)
        unserved.write(RelayWorld.Hello(RelayWorld.Unserved))
        const first = await RelayWorld.Closed(unserved)
        assert.equal(first.Data.length, 0)
        const garbage = RelayWorld.Client(port)
        garbage.write(Buffer.from('GET / HTTP/1.1\r\n\r\n'))
        assert.equal((await RelayWorld.Closed(garbage)).Data.length, 0)
        const silent = RelayWorld.Client(port)
        const started = Date.now()
        assert.equal((await RelayWorld.Closed(silent)).Data.length, 0)
        assert.ok(Date.now() - started < 2000)
        assert.deepEqual(world.Socket.OpenedStreamIds(), [])
        await world.Listener.Close()
    })

    it('a tunnel that drops resets the connections it carried, and the name is unserved afterwards', async () =>
    {
        const world = new RelayWorld()
        const port = await world.Start()
        const client = RelayWorld.Client(port)
        client.write(RelayWorld.Hello(RelayWorld.Name))
        await RelayWorld.Settle()
        const done = RelayWorld.Closed(client)
        world.Socket.Drop()
        await done
        const after = RelayWorld.Client(port)
        after.write(RelayWorld.Hello(RelayWorld.Name))
        assert.equal((await RelayWorld.Closed(after)).Data.length, 0)
        await world.Listener.Close()
    })

    it('drops connections beyond the limit', async () =>
    {
        const world = new RelayWorld({ MaxConnections: 2 })
        const port = await world.Start()
        const a = RelayWorld.Client(port)
        const b = RelayWorld.Client(port)
        await RelayWorld.Settle()
        const c = RelayWorld.Client(port)
        const third = await RelayWorld.Closed(c)
        assert.equal(third.Data.length, 0)
        a.destroy()
        b.destroy()
        await world.Listener.Close()
    })

    it('back-pressure pauses the client socket above 1 MiB buffered', async () =>
    {
        const world = new RelayWorld()
        const port = await world.Start()
        const client = RelayWorld.Client(port)
        client.write(RelayWorld.Hello(RelayWorld.Name))
        await RelayWorld.Settle()
        world.Socket.BufferedAmount = 2 * 1024 * 1024
        const total = 6 * 1024 * 1024
        client.write(Buffer.alloc(total, 9))
        await RelayWorld.Settle(300)
        const whileBacked = world.Socket.DataOf(1).length
        assert.ok(whileBacked < 2 * 1024 * 1024, 'the relay stopped reading the client: ' + String(whileBacked))
        world.Socket.BufferedAmount = 0
        await RelayWorld.Settle(1500)
        assert.ok(world.Socket.DataOf(1).length >= total, 'everything arrives once the socket drains')
        client.destroy()
        await world.Listener.Close()
    })

    it('a flood of unserved connections writes a bounded number of log lines, then says how many it left out', async () =>
    {
        let now = 1_000_000
        const total = RelayDiagnostics.DefaultLogLinesPerWindow + 20
        const world = new RelayWorld({}, { Now: () => now })
        const port = await world.Start()
        for (let index = 0; index < total; index += 1)
        {
            const client = RelayWorld.Client(port)
            client.write(RelayWorld.Hello(RelayWorld.Unserved))
            await RelayWorld.Closed(client)
        }
        assert.equal(world.Log.length, RelayDiagnostics.DefaultLogLinesPerWindow, 'one window: at most the per-window cap')
        now += RelayDiagnostics.DefaultLogWindowMs
        const client = RelayWorld.Client(port)
        client.write(RelayWorld.Hello(RelayWorld.Unserved))
        await RelayWorld.Closed(client)
        assert.ok(world.Log.some(line => line.includes('suppressed count=20')), world.Log.slice(-3).join(' | '))
        await world.Listener.Close()
    })

    it('a nearly full relay gives a new client only two seconds for its ClientHello', async () =>
    {
        const world = new RelayWorld({ MaxConnections: 4, HelloTimeoutMs: 30_000 })
        const port = await world.Start()
        const silent = [RelayWorld.Client(port), RelayWorld.Client(port), RelayWorld.Client(port)]
        await RelayWorld.Settle(100)
        const late = RelayWorld.Client(port)
        const started = Date.now()
        await RelayWorld.Closed(late)
        const waited = Date.now() - started
        assert.ok(waited >= 1500 && waited < 5000, 'closed after about 2 s, not 30: ' + String(waited))
        silent.forEach(client => client.destroy())
        await world.Listener.Close()
    })

    it('the edge never logs payload bytes', async () =>
    {
        const world = new RelayWorld()
        const port = await world.Start()
        const client = RelayWorld.Client(port)
        client.write(RelayWorld.Hello(RelayWorld.Name))
        client.write(Buffer.from('SECRET-PAYLOAD-7f3a'))
        await RelayWorld.Settle()
        world.Socket.AgentSends(1, Buffer.from('SECRET-REPLY-91bc'))
        await RelayWorld.Settle()
        client.destroy()
        await RelayWorld.Settle()
        assert.ok(world.Log.length > 0)
        assert.ok(world.Log.every(line => !line.includes('SECRET') && line.length < 200))
        await world.Listener.Close()
    })

    it('evicts the route when the agent refuses a stream, so the name self-heals on the next hello', async () =>
    {
        const world = new RelayWorld()
        world.Socket.AutoOpen = false
        const port = await world.Start()
        const client = RelayWorld.Client(port)
        client.write(RelayWorld.Hello(RelayWorld.Name))
        await RelayWorld.Settle()
        const [streamId] = world.Socket.OpenedStreamIds()
        assert.notEqual(streamId, undefined, 'the edge asked the agent for a stream')
        world.Socket.AgentSays(new CloseStream(streamId as number, StreamCloseReason.Refused))
        await RelayWorld.Closed(client)
        assert.equal(world.Table.Route(RelayWorld.Name), undefined, 'the stranded route is evicted')
        assert.ok(world.Log.some(line => line.includes('evicted') && line.includes('name=' + RelayWorld.Name)), world.Log.slice(-3).join(' | '))
        world.Table.Admit(world.Tunnel, [RelayWorld.Name])
        assert.equal(world.Table.Route(RelayWorld.Name), world.Tunnel, 'the agent re-announcing the name restores the route')
        await world.Listener.Close()
    })

    it('a capacity refusal does not evict the route (transient load-shedding must not make a busy name flap)', async () =>
    {
        const world = new RelayWorld()
        world.Socket.AutoOpen = false
        const port = await world.Start()
        const pending: Promise<unknown>[] = []
        for (let index = 0; index < AgentTunnel.MaxStreams; index += 1)
        {
            pending.push(world.Tunnel.OpenStream(RelayWorld.Name).catch(() => undefined))
        }
        const client = RelayWorld.Client(port)
        client.write(RelayWorld.Hello(RelayWorld.Name))
        await RelayWorld.Closed(client)
        assert.equal(world.Table.Route(RelayWorld.Name), world.Tunnel, 'a capacity refusal keeps the route')
        assert.ok(world.Log.every(line => !line.includes('evicted')), 'no eviction on capacity')
        world.Socket.Drop()
        await Promise.all(pending)
        await world.Listener.Close()
    })
})
