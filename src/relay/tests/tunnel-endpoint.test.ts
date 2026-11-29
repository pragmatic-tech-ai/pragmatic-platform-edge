import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { connect, type Socket } from 'node:net'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { OpenStream, StreamOpened, TunnelFrames, TunnelReady } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { InternalApiRelayReply, InternalApiUnavailableError } from '@pragmatic-tech-ai/pragmatic-platform-link'
import { EdgeHost } from '../../edge-host.js'
import { EdgeRelay } from '../edge-relay.js'
import type { ITunnelAdmitRelay } from '../tunnel-endpoint.js'
import { TunnelEndpoint } from '../tunnel-endpoint.js'
import { HelloFixtures } from './hello-fixtures.js'

/** The console's admit route, in memory: what the edge relayed to it, and what it answers. */
class FakeAdmin implements ITunnelAdmitRelay
{
    public readonly Calls: Array<{ Path: string, Body: string, ContentType: string }> = []
    public Answer: (body: string) => InternalApiRelayReply | Error = () => new InternalApiRelayReply(500, Buffer.alloc(0), null)

    public Relay(path: string, body: Buffer, contentType: string): Promise<InternalApiRelayReply>
    {
        this.Calls.push({ Path: path, Body: body.toString(), ContentType: contentType })
        const answer = this.Answer(body.toString())
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer)
    }

    public static Ready(...names: string[]): InternalApiRelayReply
    {
        return new InternalApiRelayReply(200, Buffer.from(TunnelFrames.Encode(new TunnelReady(names))), 'application/json')
    }
}

class EndpointWorld
{
    public static readonly Name = 'acme.hives.pragmatic-tech.ai'
    public static readonly Idp = 'acme-idp.hives.pragmatic-tech.ai'
    public readonly Admin = new FakeAdmin()
    public readonly Relay: EdgeRelay
    public Host: EdgeHost | undefined
    public Port = 0
    public RelayPort = 0
    public readonly Log: string[] = []

    public constructor(helloTimeoutMs = 2000, maxPending?: number)
    {
        this.Relay = new EdgeRelay(this.Admin, { Endpoint: { HelloTimeoutMs: helloTimeoutMs, ...(maxPending === undefined ? {} : { MaxPending: maxPending }), HeartbeatMs: 60_000, Log: line => this.Log.push(line) }, Listener: { Log: line => this.Log.push(line) } })
    }

    public async Start(): Promise<void>
    {
        const never = { Handle: () => Promise.reject(new Error('unused')) } as never
        this.Host = new EdgeHost(never, never, false, undefined, {}, undefined, undefined, this.Relay)
        await this.Host.Listen(0, '127.0.0.1')
        this.Port = this.Host.Address().port
        await this.Relay.Listen(0, '127.0.0.1')
        this.RelayPort = this.Relay.Address().port
    }

    public async Stop(): Promise<void>
    {
        await this.Host?.Close()
    }

    public Agent(): WebSocket
    {
        const ws = new WebSocket('ws://127.0.0.1:' + String(this.Port) + TunnelEndpoint.Path)
        ws.on('error', () => undefined)
        return ws
    }

    public static Next(ws: WebSocket): Promise<{ Text: string | undefined, Binary: Buffer | undefined }>
    {
        return new Promise(resolve =>
        {
            ws.once('message', (data: Buffer, isBinary: boolean) => resolve(isBinary ? { Text: undefined, Binary: data } : { Text: data.toString(), Binary: undefined }))
            ws.once('close', () => resolve({ Text: undefined, Binary: undefined }))
        })
    }

    public static Closed(ws: WebSocket): Promise<number>
    {
        return new Promise(resolve => ws.once('close', code => resolve(code)))
    }

    public static Settle(ms = 60): Promise<void>
    {
        return new Promise(resolve => setTimeout(resolve, ms))
    }
}

describe('TunnelEndpoint', () =>
{
    it('relays the hello verbatim to the console and answers ready with the names it admitted', async () =>
    {
        const world = new EndpointWorld()
        world.Admin.Answer = () => FakeAdmin.Ready(EndpointWorld.Name, EndpointWorld.Idp)
        await world.Start()
        const agent = world.Agent()
        await once(agent, 'open')
        agent.send('{"signed":"envelope"}')
        const ready = await EndpointWorld.Next(agent)
        assert.deepEqual(world.Admin.Calls, [{ Path: '/internal/v1/tunnel/admit', Body: '{"signed":"envelope"}', ContentType: 'application/json; charset=utf-8' }])
        const frame = TunnelFrames.Decode(ready.Text as string)
        assert.ok(frame instanceof TunnelReady)
        assert.deepEqual([...frame.Names], [EndpointWorld.Name, EndpointWorld.Idp])
        assert.ok(world.Relay.Table.Route(EndpointWorld.Name) !== undefined)
        agent.close()
        await EndpointWorld.Settle()
        assert.equal(world.Relay.Table.Route(EndpointWorld.Name), undefined, 'a closed tunnel leaves its names unserved')
        await world.Stop()
    })

    it('a client reaching the relay port is carried through the tunnel to the agent', async () =>
    {
        const world = new EndpointWorld()
        world.Admin.Answer = () => FakeAdmin.Ready(EndpointWorld.Name)
        await world.Start()
        const agent = world.Agent()
        await once(agent, 'open')
        agent.send('hello')
        await EndpointWorld.Next(agent)
        const hello = HelloFixtures.Records(HelloFixtures.HandshakeMessage([[0, HelloFixtures.ServerName(EndpointWorld.Name)]]))
        const client: Socket = connect(world.RelayPort, '127.0.0.1')
        client.on('error', () => undefined)
        client.write(hello)
        const open = TunnelFrames.Decode((await EndpointWorld.Next(agent)).Text as string)
        assert.ok(open instanceof OpenStream && open.Name === EndpointWorld.Name)
        agent.send(TunnelFrames.Encode(new StreamOpened(open.StreamId)))
        const data = await EndpointWorld.Next(agent)
        assert.ok((data.Binary as Buffer).subarray(4).equals(hello))
        const header = Buffer.alloc(4)
        header.writeUInt32BE(open.StreamId, 0)
        const back = new Promise<Buffer>(resolve => client.once('data', resolve))
        agent.send(Buffer.concat([header, Buffer.from('from the hive')]))
        assert.equal((await back).toString(), 'from the hive')
        client.destroy()
        await world.Stop()
    })

    it('a hello the console refuses, or cannot answer, closes the socket and admits nothing', async () =>
    {
        const world = new EndpointWorld()
        await world.Start()
        world.Admin.Answer = () => new InternalApiRelayReply(403, Buffer.from('{"error":"x"}'), null)
        const refused = world.Agent()
        await once(refused, 'open')
        refused.send('hello')
        assert.equal(await EndpointWorld.Closed(refused), 1008)
        world.Admin.Answer = () => new InternalApiUnavailableError()
        const down = world.Agent()
        await once(down, 'open')
        down.send('hello')
        assert.equal(await EndpointWorld.Closed(down), 1013)
        world.Admin.Answer = () => new InternalApiRelayReply(200, Buffer.from('{"Frame":"close-stream","StreamId":1,"Reason":"done"}'), null)
        const odd = world.Agent()
        await once(odd, 'open')
        odd.send('hello')
        assert.equal(await EndpointWorld.Closed(odd), 1008)
        assert.equal(world.Relay.Table.NameCount, 0)
        await world.Stop()
    })

    it('a socket that sends no hello in time is closed', async () =>
    {
        const world = new EndpointWorld(120)
        await world.Start()
        const agent = world.Agent()
        await once(agent, 'open')
        assert.equal(await EndpointWorld.Closed(agent), 1008)
        assert.equal(world.Admin.Calls.length, 0)
        await world.Stop()
    })

    it('upgrades the edge rejects never use up the pending slots: a good agent still gets in afterwards', async () =>
    {
        const world = new EndpointWorld(2000, 2)
        world.Admin.Answer = () => FakeAdmin.Ready(EndpointWorld.Name)
        await world.Start()
        for (let index = 0; index < 6; index += 1)
        {
            const raw = connect(world.Port, '127.0.0.1')
            raw.on('error', () => undefined)
            raw.write('GET ' + TunnelEndpoint.Path + ' HTTP/1.1\r\nHost: edge\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n\r\n')
            raw.resume()
            await new Promise<void>(resolve => raw.once('close', () => resolve()))
        }
        const agent = world.Agent()
        await once(agent, 'open')
        agent.send('hello')
        const ready = await EndpointWorld.Next(agent)
        assert.ok(TunnelFrames.Decode(ready.Text as string) instanceof TunnelReady)
        agent.close()
        await world.Stop()
    })

    it('only the tunnel path upgrades; any other upgrade is dropped', async () =>
    {
        const world = new EndpointWorld()
        await world.Start()
        const other = new WebSocket('ws://127.0.0.1:' + String(world.Port) + '/somewhere/else')
        const failed = await new Promise<boolean>(resolve =>
        {
            other.on('error', () => resolve(true))
            other.on('open', () => resolve(false))
        })
        assert.equal(failed, true)
        await world.Stop()
    })

    it('without a relay the tunnel path is not an upgrade at all', async () =>
    {
        const never = { Handle: () => Promise.reject(new Error('unused')) } as never
        const host = new EdgeHost(never, never, false)
        await host.Listen(0, '127.0.0.1')
        const ws = new WebSocket('ws://127.0.0.1:' + String(host.Address().port) + TunnelEndpoint.Path)
        const failed = await new Promise<boolean>(resolve =>
        {
            ws.on('error', () => resolve(true))
            ws.on('open', () => resolve(false))
        })
        assert.equal(failed, true)
        await host.Close()
    })
})
