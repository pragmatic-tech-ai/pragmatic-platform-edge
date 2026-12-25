import { strict as assert } from 'node:assert'
import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { InternalApiCredential } from '@pragmatic-tech-ai/pragmatic-component'
import { RelayDiagnosticsFront, type IRelayDiagnosticsSource } from '../relay-diagnostics-front.js'
import { RelayEvent, type RelayRecord, type RelaySnapshot } from '../relay/relay-diagnostics.js'

/** A fixed relay state the front reads from. */
class FakeRelay implements IRelayDiagnosticsSource
{
    public constructor(private readonly snapshot: RelaySnapshot, private readonly recent: readonly RelayRecord[])
    {
    }

    public Snapshot(): RelaySnapshot
    {
        return this.snapshot
    }

    public Recent(): readonly RelayRecord[]
    {
        return this.recent
    }
}

type Reply = { status: number, allow?: string, cacheControl?: string, body: unknown }

describe('RelayDiagnosticsFront', () =>
{
    const credential = InternalApiCredential.FromSecret(Buffer.alloc(32, 7))
    const snapshot: RelaySnapshot = { At: 10, Tunnels: [{ Id: 't1', Names: ['acme-ab2c'], Streams: 2, Closed: false }], Routes: { 'acme-ab2c': 't1' } }
    const recent: readonly RelayRecord[] = [
        { Seq: 1, At: 5, Event: RelayEvent.Admitted, Tunnel: 't1', Name: 'acme-ab2c', Count: 1 },
        { Seq: 2, At: 7, Event: RelayEvent.StreamFailed, Tunnel: 't1', Name: 'acme-ab2c', Reason: 'refused' },
    ]
    let server: Server
    let port: number

    function Send(method: string, path: string, authorization?: string): Promise<Reply>
    {
        return new Promise((resolve, reject) =>
        {
            const headers = authorization === undefined ? {} : { authorization }
            const req = request({ host: '127.0.0.1', port, method, path, headers }, res =>
            {
                const chunks: Buffer[] = []
                res.on('data', c => chunks.push(c as Buffer))
                res.on('end', () =>
                {
                    const text = Buffer.concat(chunks).toString('utf8')
                    resolve({ status: res.statusCode ?? 0, allow: res.headers.allow as string | undefined, cacheControl: res.headers['cache-control'] as string | undefined, body: text.length === 0 ? undefined : JSON.parse(text) })
                })
            })
            req.on('error', reject)
            req.end()
        })
    }

    before(async () =>
    {
        const front = new RelayDiagnosticsFront(credential, new FakeRelay(snapshot, recent), () => 42)
        server = createServer((req, res) => front.Handle(req, res))
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        port = (server.address() as AddressInfo).port
    })

    after(async () =>
    {
        await new Promise<void>(resolve => server.close(() => resolve()))
    })

    it('owns only its own path (query stripped), nothing else', () =>
    {
        assert.equal(RelayDiagnosticsFront.Owns('/internal/v1/relay/diagnostics'), true)
        assert.equal(RelayDiagnosticsFront.Owns('/internal/v1/relay/diagnostics?x=1'), true)
        assert.equal(RelayDiagnosticsFront.Owns('/internal/v1/relay/other'), false)
        assert.equal(RelayDiagnosticsFront.Owns('/healthz'), false)
    })

    it('returns the snapshot and the ring under the right bearer', async () =>
    {
        const reply = await Send('GET', RelayDiagnosticsFront.Path, credential.AuthorizationValue())
        assert.equal(reply.status, 200)
        assert.equal(reply.cacheControl, 'no-store')
        const body = reply.body as { At: number, Snapshot: RelaySnapshot, Recent: RelayRecord[] }
        assert.equal(body.At, 42)
        assert.deepEqual(body.Snapshot, snapshot)
        assert.deepEqual(body.Recent, recent)
    })

    it('refuses an absent bearer with 401', async () =>
    {
        assert.equal((await Send('GET', RelayDiagnosticsFront.Path)).status, 401)
    })

    it('refuses a wrong bearer with 401', async () =>
    {
        assert.equal((await Send('GET', RelayDiagnosticsFront.Path, 'Bearer ' + 'b'.repeat(43))).status, 401)
    })

    it('refuses another method with 405 and an Allow: GET header', async () =>
    {
        const reply = await Send('POST', RelayDiagnosticsFront.Path, credential.AuthorizationValue())
        assert.equal(reply.status, 405)
        assert.equal(reply.allow, 'GET')
    })
})
