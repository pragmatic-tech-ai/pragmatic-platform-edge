import { strict as assert } from 'node:assert'
import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, it } from 'node:test'
import { InternalApiCredential } from '@pragmatic-tech-ai/pragmatic-component'
import { InternalApiRelayReply, InternalApiUnavailableError, type AgentChannelReply, type DiscoveryReply, type IAgentChannelBackend, type IDesktopDiscoveryBackend } from '@pragmatic-tech-ai/pragmatic-platform-link'
import { AgentExchangeRateLimit } from '../agent-exchange-front.js'
import { EdgeHost } from '../edge-host.js'
import { HiveIssuerFront, type IHiveIssuerRelay } from '../hive-issuer-front.js'
import { InternalApiGetClient } from '../internal-api-get-client.js'

class IssuerReply
{
    public constructor(public readonly Status: number, public readonly Text: string, public readonly Headers: Record<string, string | string[] | undefined>)
    {
    }
}

/** The console's internal listener, standing in: the labels that have a key set, and what was asked of it. */
class FakeConsole implements IHiveIssuerRelay
{
    public static readonly Label = 'acme-ab2c'
    public readonly Asked: string[] = []
    public Down = false
    /** While set, every reply waits for it. */
    public Gate: Promise<void> | undefined
    public Status = 200
    public Version = 1
    /** Labels the console knows, besides the fixed one. */
    public readonly Known = new Set<string>([FakeConsole.Label])

    public async Get(path: string): Promise<InternalApiRelayReply>
    {
        this.Asked.push(path)
        await this.Gate
        if (this.Down)
        {
            throw new InternalApiUnavailableError()
        }
        const known = [...this.Known].some(label => path.startsWith('/internal/v1/hives/' + label + '/sa/'))
        if (this.Status !== 200 || !known)
        {
            return new InternalApiRelayReply(this.Status === 200 ? 404 : this.Status, Buffer.from('{"error":"No such issuer"}'), 'application/json')
        }
        return new InternalApiRelayReply(200, Buffer.from(JSON.stringify({ path, version: this.Version })), 'application/json; charset=utf-8')
    }
}

class UnusedBackends implements IAgentChannelBackend, IDesktopDiscoveryBackend
{
    public Handle(): Promise<AgentChannelReply>
    {
        return Promise.reject(new Error('unused'))
    }

    public ServesConsole(): boolean
    {
        return false
    }

    public Discover(): Promise<DiscoveryReply>
    {
        return Promise.reject(new Error('unused'))
    }
}

class IssuerFixture
{
    public static readonly DiscoveryPath = '/hives/acme-ab2c/sa/.well-known/openid-configuration'
    public static readonly KeysPath = '/hives/acme-ab2c/sa/keys'

    public static async Start(front: HiveIssuerFront): Promise<EdgeHost>
    {
        const backends = new UnusedBackends()
        const host = new EdgeHost(backends, backends, false, undefined, {}, undefined, front)
        await host.Listen(0, '127.0.0.1')
        return host
    }

    public static Send(host: EdgeHost, method: string, path: string): Promise<IssuerReply>
    {
        const address = host.Address()
        return new Promise((resolve, reject) =>
        {
            const req = request({ host: address.address, port: address.port, method, path }, res =>
            {
                const chunks: Buffer[] = []
                res.on('data', chunk => chunks.push(chunk as Buffer))
                res.on('end', () => resolve(new IssuerReply(res.statusCode ?? 0, Buffer.concat(chunks).toString('utf8'), res.headers)))
            })
            req.on('error', reject)
            req.end()
        })
    }
}

describe('HiveIssuerFront', () =>
{
    const F = IssuerFixture
    let host: EdgeHost | undefined
    let clock = 0

    const Front = (console: FakeConsole, logs: string[] = [], limit: AgentExchangeRateLimit = new AgentExchangeRateLimit()): HiveIssuerFront =>
        new HiveIssuerFront(console, limit, () => clock, line => logs.push(line))

    afterEach(async () =>
    {
        await host?.Close()
        host = undefined
        clock = 0
    })

    it('relays the discovery document and the keys of a label to the console\'s internal route, cached for five minutes', async () =>
    {
        const console = new FakeConsole()
        host = await F.Start(Front(console))
        const discovery = await F.Send(host, 'GET', F.DiscoveryPath)
        assert.equal(discovery.Status, 200)
        assert.equal(discovery.Headers['cache-control'], 'public, max-age=300')
        assert.match(String(discovery.Headers['content-type']), /^application\/json/)
        assert.equal((JSON.parse(discovery.Text) as { path: string }).path, '/internal/v1/hives/acme-ab2c/sa/openid-configuration')
        const keys = await F.Send(host, 'GET', F.KeysPath)
        assert.equal(keys.Status, 200)
        assert.equal((JSON.parse(keys.Text) as { path: string }).path, '/internal/v1/hives/acme-ab2c/sa/keys')
        assert.deepEqual(console.Asked, ['/internal/v1/hives/acme-ab2c/sa/openid-configuration', '/internal/v1/hives/acme-ab2c/sa/keys'])
    })

    it('answers from the cache for five minutes, then asks the console again', async () =>
    {
        const console = new FakeConsole()
        host = await F.Start(Front(console))
        await F.Send(host, 'GET', F.KeysPath)
        clock += 4 * 60 * 1000 + 59_000
        assert.equal((JSON.parse((await F.Send(host, 'GET', F.KeysPath)).Text) as { version: number }).version, 1)
        assert.equal(console.Asked.length, 1)
        console.Version = 2
        clock += 2_000
        assert.equal((JSON.parse((await F.Send(host, 'GET', F.KeysPath)).Text) as { version: number }).version, 2)
        assert.equal(console.Asked.length, 2)
    })

    it('an unknown label is a 404 that is not cached, so a first report is served at once', async () =>
    {
        const console = new FakeConsole()
        host = await F.Start(Front(console))
        const unknown = await F.Send(host, 'GET', '/hives/nobody-zzzz/sa/keys')
        assert.equal(unknown.Status, 404)
        assert.equal(unknown.Headers['cache-control'], 'no-store')
        assert.equal((await F.Send(host, 'GET', '/hives/nobody-zzzz/sa/keys')).Status, 404)
        assert.equal(console.Asked.length, 1)
        clock += 31_000
        await F.Send(host, 'GET', '/hives/nobody-zzzz/sa/keys')
        assert.equal(console.Asked.length, 2)
    })

    it('a label that was unknown is served within thirty seconds of its first report', async () =>
    {
        const console = new FakeConsole()
        host = await F.Start(Front(console))
        assert.equal((await F.Send(host, 'GET', '/hives/late-aaaa/sa/keys')).Status, 404)
        console.Known.add('late-aaaa')
        assert.equal((await F.Send(host, 'GET', '/hives/late-aaaa/sa/keys')).Status, 404)
        clock += 31_000
        assert.equal((await F.Send(host, 'GET', '/hives/late-aaaa/sa/keys')).Status, 200)
    })

    it('requests for one document that arrive while it is being fetched share one relay', async () =>
    {
        const console = new FakeConsole()
        let release: () => void = () => undefined
        console.Gate = new Promise<void>(resolve => { release = resolve })
        host = await F.Start(Front(console))
        const replies = [F.Send(host, 'GET', F.KeysPath), F.Send(host, 'GET', F.KeysPath), F.Send(host, 'GET', F.KeysPath)]
        while (console.Asked.length === 0)
        {
            await new Promise<void>(resolve => setTimeout(resolve, 5))
        }
        await new Promise<void>(resolve => setTimeout(resolve, 100))
        release()
        assert.deepEqual((await Promise.all(replies)).map(reply => reply.Status), [200, 200, 200])
        assert.equal(console.Asked.length, 1)
    })

    it('a label that is not a DNS label, another path under /hives or a query is never relayed as such', async () =>
    {
        const console = new FakeConsole()
        host = await F.Start(Front(console))
        for (const path of ['/hives/ACME/sa/keys', '/hives/a..b/sa/keys', '/hives/%2e%2e/sa/keys', '/hives/acme-ab2c/sa/other', '/hives/acme-ab2c/keys', '/hives/-bad/sa/keys', '/hives/acme-ab2c/sa/keys/extra'])
        {
            assert.equal((await F.Send(host, 'GET', path)).Status, 404, path)
        }
        assert.deepEqual(console.Asked, [])
        const withQuery = await F.Send(host, 'GET', F.KeysPath + '?x=/../../other')
        assert.equal(withQuery.Status, 200)
        assert.deepEqual(console.Asked, ['/internal/v1/hives/acme-ab2c/sa/keys'])
    })

    it('another method is 405 and relays nothing', async () =>
    {
        const console = new FakeConsole()
        host = await F.Start(Front(console))
        const reply = await F.Send(host, 'POST', F.KeysPath)
        assert.equal(reply.Status, 405)
        assert.equal(reply.Headers.allow, 'GET')
        assert.deepEqual(console.Asked, [])
    })

    it('a console that cannot answer is 503, or the last good document once the edge has one; its refusal of the link bearer is logged', async () =>
    {
        const console = new FakeConsole()
        const logs: string[] = []
        host = await F.Start(Front(console, logs))
        console.Down = true
        assert.equal((await F.Send(host, 'GET', F.KeysPath)).Status, 503)
        console.Down = false
        await F.Send(host, 'GET', F.KeysPath)
        console.Down = true
        clock += 10 * 60 * 1000
        const stale = await F.Send(host, 'GET', F.KeysPath)
        assert.equal(stale.Status, 200)
        assert.equal(stale.Headers['cache-control'], 'public, max-age=60')
        console.Down = false
        console.Status = 401
        clock += 10 * 60 * 1000
        assert.equal((await F.Send(host, 'GET', F.KeysPath)).Status, 200)
        assert.equal(logs.length, 1)
        assert.equal((await F.Send(host, 'GET', F.DiscoveryPath)).Status, 503)
    })

    it('a document is never served stale for more than a day, however long the console stays away', async () =>
    {
        const console = new FakeConsole()
        host = await F.Start(Front(console))
        await F.Send(host, 'GET', F.KeysPath)
        console.Down = true
        clock += HiveIssuerFront.MaxStaleMs - 1000
        assert.equal((await F.Send(host, 'GET', F.KeysPath)).Status, 200)
        clock += 2000
        assert.equal((await F.Send(host, 'GET', F.KeysPath)).Status, 503)
    })

    it('spends the client address\'s budget only on requests the cache cannot answer: past it, 503 with Retry-After', async () =>
    {
        const console = new FakeConsole()
        host = await F.Start(Front(console, [], new AgentExchangeRateLimit({ PerAddressPerMinute: 2 })))
        for (let n = 0; n < 5; n++)
        {
            assert.equal((await F.Send(host, 'GET', F.KeysPath)).Status, 200)
        }
        assert.equal((await F.Send(host, 'GET', F.DiscoveryPath)).Status, 200)
        const limited = await F.Send(host, 'GET', '/hives/other-bbbb/sa/keys')
        assert.equal(limited.Status, 503)
        assert.ok(limited.Headers['retry-after'] !== undefined)
        assert.equal((await F.Send(host, 'GET', F.KeysPath)).Status, 200)
    })

    it('without the front the paths are 404', async () =>
    {
        const backends = new UnusedBackends()
        host = new EdgeHost(backends, backends, false)
        await host.Listen(0, '127.0.0.1')
        assert.equal((await F.Send(host, 'GET', F.KeysPath)).Status, 404)
    })
})

describe('InternalApiGetClient', () =>
{
    let server: Server | undefined

    afterEach(async () =>
    {
        server?.closeAllConnections()
        await new Promise<void>(resolve => (server === undefined ? resolve() : server.close(() => resolve())))
        server = undefined
    })

    const Listen = async (status: number, body: string, seen: { Auth?: string, Path?: string }): Promise<string> =>
    {
        server = createServer((req, res) =>
        {
            seen.Auth = req.headers.authorization
            seen.Path = req.url
            res.writeHead(status, { 'content-type': 'application/json' })
            res.end(body)
        })
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
        return 'http://127.0.0.1:' + String((server.address() as AddressInfo).port)
    }

    const Credential = (): InternalApiCredential => ({ Bearer: () => 'b'.repeat(40) }) as InternalApiCredential

    it('GETs under the internal bearer and returns the status and bytes as they came', async () =>
    {
        const seen: { Auth?: string, Path?: string } = {}
        const client = new InternalApiGetClient(await Listen(404, '{"error":"x"}', seen), Credential())
        const reply = await client.Get('/internal/v1/hives/acme-ab2c/sa/keys', 1024)
        assert.equal(reply.Status, 404)
        assert.equal(reply.Body.toString('utf8'), '{"error":"x"}')
        assert.equal(seen.Auth, 'Bearer ' + 'b'.repeat(40))
        assert.equal(seen.Path, '/internal/v1/hives/acme-ab2c/sa/keys')
    })

    it('a reply over the limit, or no listener, is unavailable', async () =>
    {
        const seen: { Auth?: string, Path?: string } = {}
        const base = await Listen(200, 'x'.repeat(2048), seen)
        await assert.rejects(new InternalApiGetClient(base, Credential()).Get('/a', 1024), InternalApiUnavailableError)
        await assert.rejects(new InternalApiGetClient('http://127.0.0.1:1', Credential()).Get('/a', 1024), InternalApiUnavailableError)
    })
})
