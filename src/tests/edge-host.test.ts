import { strict as assert } from 'node:assert'
import { request } from 'node:http'
import { afterEach, describe, it } from 'node:test'
import type { DiscoveryReply, IDesktopDiscoveryBackend } from '@pragmatic-tech-ai/pragmatic-platform-link'
import { InternalApiCredential } from '@pragmatic-tech-ai/pragmatic-component'
import { EdgeClientAddress } from '../edge-client-address.js'
import { EdgeHost } from '../edge-host.js'
import { RelayDiagnosticsFront, type IRelayDiagnosticsSource } from '../relay-diagnostics-front.js'
import { RelayEvent } from '../relay/relay-diagnostics.js'

type Reply = { status: number; body: unknown }

class CountingDiscovery implements IDesktopDiscoveryBackend
{
    public Calls = 0

    public async Discover(): Promise<DiscoveryReply>
    {
        this.Calls++
        return { Status: 404, Body: { error: 'no-account' } }
    }
}

class EdgeFixture
{
    public static Send(host: EdgeHost, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Reply>
    {
        const addr = host.Address()
        return new Promise((resolve, reject) =>
        {
            const req = request({ host: addr.address, port: addr.port, method, path, headers: { 'content-type': 'application/json', ...headers } }, res =>
            {
                const chunks: Buffer[] = []
                res.on('data', c => chunks.push(c as Buffer))
                res.on('end', () =>
                {
                    const text = Buffer.concat(chunks).toString('utf8')
                    resolve({ status: res.statusCode ?? 0, body: text.length === 0 ? undefined : JSON.parse(text) })
                })
            })
            req.on('error', reject)
            req.end(body)
        })
    }

    public static Discover(host: EdgeHost, xff?: string): Promise<Reply>
    {
        return EdgeFixture.Send(host, 'POST', '/api/desktop/discover', xff === undefined ? {} : { 'x-forwarded-for': xff }, JSON.stringify({ email: 'ann@acme.test' }))
    }
}

describe('EdgeClientAddress', () =>
{
    const req = (xff: string | undefined, remote: string) => ({ headers: xff === undefined ? {} : { 'x-forwarded-for': xff }, socket: { remoteAddress: remote } }) as never

    it('uses the socket address unless the proxy is trusted', () =>
    {
        assert.equal(EdgeClientAddress.Of(req('203.0.113.9', '127.0.0.1'), false), '127.0.0.1')
    })

    it('with a trusted proxy, uses the last forwarded hop when it looks like an address', () =>
    {
        assert.equal(EdgeClientAddress.Of(req('198.51.100.1, 203.0.113.9', '127.0.0.1'), true), '203.0.113.9')
        assert.equal(EdgeClientAddress.Of(req('2001:db8::1', '127.0.0.1'), true), '2001:db8::1')
    })

    it('falls back to the socket for a forwarded value that is not an address', () =>
    {
        assert.equal(EdgeClientAddress.Of(req('<script>', '127.0.0.1'), true), '127.0.0.1')
        assert.equal(EdgeClientAddress.Of(req('', '127.0.0.1'), true), '127.0.0.1')
        for (const junk of ['a', '....', 'ff:ff:ff', '999.1.1.1'])
        {
            assert.equal(EdgeClientAddress.Of(req(junk, '127.0.0.1'), true), '127.0.0.1', junk)
        }
    })
})

describe('EdgeHost', () =>
{
    let host: EdgeHost | undefined

    afterEach(async () =>
    {
        await host?.Close()
        host = undefined
    })

    async function Start(trustedProxy: boolean): Promise<{ discovery: CountingDiscovery }>
    {
        const discovery = new CountingDiscovery()
        host = new EdgeHost(discovery, trustedProxy)
        await host.Listen(0, '127.0.0.1')
        return { discovery }
    }

    it('answers /healthz, and discovery on one listener, 404 for anything else', async () =>
    {
        const { discovery } = await Start(false)
        assert.deepEqual(await EdgeFixture.Send(host!, 'GET', '/healthz'), { status: 200, body: { ok: true } })
        assert.equal((await EdgeFixture.Discover(host!)).status, 404)
        assert.equal(discovery.Calls, 1)
        for (const path of ['/', '/api/hives', '/api/session', '/internal/v1/agent', '/api/desktop/discover?x=1'])
        {
            assert.equal((await EdgeFixture.Send(host!, 'GET', path)).status, 404, path)
        }
    })

    it('serves the relay diagnostics read under the internal bearer when a diagnostics front is wired', async () =>
    {
        const credential = InternalApiCredential.FromSecret(Buffer.alloc(32, 3))
        const source: IRelayDiagnosticsSource = {
            Snapshot: () => ({ At: 1, Tunnels: [], Routes: {} }),
            Recent: () => [{ Seq: 1, At: 1, Event: RelayEvent.Snapshot }],
        }
        const discovery = new CountingDiscovery()
        host = new EdgeHost(discovery, false, undefined, {}, undefined, undefined, undefined, new RelayDiagnosticsFront(credential, source))
        await host.Listen(0, '127.0.0.1')
        assert.equal((await EdgeFixture.Send(host, 'GET', RelayDiagnosticsFront.Path)).status, 401)
        const ok = await EdgeFixture.Send(host, 'GET', RelayDiagnosticsFront.Path, { authorization: credential.AuthorizationValue() })
        assert.equal(ok.status, 200)
        assert.deepEqual((ok.body as { Recent: unknown[] }).Recent.length, 1)
    })

    it('without a diagnostics front, the relay diagnostics path is 404', async () =>
    {
        await Start(false)
        assert.equal((await EdgeFixture.Send(host!, 'GET', RelayDiagnosticsFront.Path)).status, 404)
    })

    it('the edge no longer serves the legacy agent channel', async () =>
    {
        await Start(false)
        for (const path of ['/agent/hives/abc/target', '/agent/hives/abc/snapshot', '/agent/hives/abc/console'])
        {
            assert.equal((await EdgeFixture.Send(host!, 'GET', path, { authorization: 'Bearer tok' })).status, 404, path)
        }
        assert.equal((await EdgeFixture.Send(host!, 'GET', '/healthz')).status, 200)
    })

    it('without a trusted proxy, a spoofed X-Forwarded-For does not dodge the 10/min throttle', async () =>
    {
        const { discovery } = await Start(false)
        for (let i = 0; i < 10; i++)
        {
            assert.equal((await EdgeFixture.Discover(host!, '198.51.100.' + String(i))).status, 404)
        }
        assert.equal((await EdgeFixture.Discover(host!, '198.51.100.99')).status, 429)
        assert.equal(discovery.Calls, 10)
    })

    it('with a trusted proxy, throttles per forwarded client address', async () =>
    {
        await Start(true)
        for (let i = 0; i < 10; i++)
        {
            await EdgeFixture.Discover(host!, '198.51.100.7')
        }
        assert.equal((await EdgeFixture.Discover(host!, '198.51.100.7')).status, 429)
        assert.equal((await EdgeFixture.Discover(host!, '198.51.100.8')).status, 404)
    })
})
