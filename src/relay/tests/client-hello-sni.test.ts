import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, connect, type Server, type Socket } from 'node:net'
import { ClientHelloRefusal, ClientHelloRefusalReason, ClientHelloSni, type ClientHelloRead } from '../client-hello-sni.js'
import { HelloFixtures } from './hello-fixtures.js'

class SniWorld
{
    public static readonly Name = 'acme.hives.pragmatic-tech.ai'
    private static readonly Loopback = '127.0.0.1'
    private static readonly PauseMs = 15

    /** Feeds `segments` to a server socket in order (a pause between each) and returns what Read made of them. */
    public static async ReadFrom(segments: readonly Buffer[], timeoutMs = 2000, maxBytes = 16_384, keepOpen = false): Promise<ClientHelloRead | ClientHelloRefusal>
    {
        const S = SniWorld
        let client: Socket | undefined
        let listening: Server | undefined
        const outcome = await new Promise<ClientHelloRead | ClientHelloRefusal>((resolve) =>
        {
            const server = createServer(socket =>
            {
                ClientHelloSni.Read(socket, timeoutMs, maxBytes).then(resolve, (error: unknown) => resolve(error as ClientHelloRefusal))
            })
            listening = server
            server.listen(0, S.Loopback, () =>
            {
                const port = (server.address() as { port: number }).port
                client = connect(port, S.Loopback, async () =>
                {
                    for (const segment of segments)
                    {
                        client?.write(segment)
                        await new Promise(r => setTimeout(r, S.PauseMs))
                    }
                    if (!keepOpen)
                    {
                        client?.end()
                    }
                })
                client.on('error', () => undefined)
            })
        })
        client?.destroy()
        listening?.close()
        return outcome
    }
}

describe('ClientHelloSni', () =>
{
    it('extracts the SNI from TLS 1.2 and 1.3 ClientHellos split across TCP segments', async () =>
    {
        for (const version of ['TLSv1.2', 'TLSv1.3'] as const)
        {
            const hello = await HelloFixtures.Capture(SniWorld.Name, version)
            const half = Math.floor(hello.length / 2)
            const result = await SniWorld.ReadFrom([hello.subarray(0, 7), hello.subarray(7, half), hello.subarray(half)], 2000, 16_384, true)
            assert.ok(!(result instanceof Error), version)
            assert.equal(result.Name, SniWorld.Name)
            assert.ok(result.Buffered.equals(hello), 'every byte read is returned for forwarding')
        }
    })

    it('reads the outer SNI of an ECH hello and a hello fragmented across handshake records', async () =>
    {
        const ech = HelloFixtures.HandshakeMessage([[0xfe0d, Buffer.alloc(40, 1)], [0, HelloFixtures.ServerName(SniWorld.Name)]])
        const asRecords = HelloFixtures.Records(ech, 30)
        const result = await SniWorld.ReadFrom([asRecords], 2000, 16_384, true)
        assert.ok(!(result instanceof Error))
        assert.equal(result.Name, SniWorld.Name)
        assert.ok(result.Buffered.equals(asRecords))
    })

    it('no SNI, a malformed name, a non-hello or a ClientHello over 16 KiB is refused', async () =>
    {
        const noSni = await HelloFixtures.Capture(undefined, 'TLSv1.3')
        assert.ok((await SniWorld.ReadFrom([noSni], 2000, 16_384, true)) instanceof ClientHelloRefusal)
        const upper = HelloFixtures.Records(HelloFixtures.HandshakeMessage([[0, HelloFixtures.ServerName('ACME.hives.pragmatic-tech.ai')]]))
        assert.ok((await SniWorld.ReadFrom([upper], 2000, 16_384, true)) instanceof ClientHelloRefusal)
        assert.ok((await SniWorld.ReadFrom([Buffer.from('GET / HTTP/1.1\r\nHost: x\r\n\r\n')], 2000, 16_384, true)) instanceof ClientHelloRefusal)
        const big = HelloFixtures.Records(HelloFixtures.HandshakeMessage([[0x1234, Buffer.alloc(20_000, 1)], [0, HelloFixtures.ServerName(SniWorld.Name)]]))
        const refusal = await SniWorld.ReadFrom([big], 2000, 16_384, true)
        assert.ok(refusal instanceof ClientHelloRefusal && refusal.Reason === ClientHelloRefusalReason.TooLarge)
    })

    it('a client that sends no ClientHello within the deadline, or hangs up, is refused', async () =>
    {
        const silent = await SniWorld.ReadFrom([], 100, 16_384, true)
        assert.ok(silent instanceof ClientHelloRefusal && silent.Reason === ClientHelloRefusalReason.Timeout)
        const partial = await SniWorld.ReadFrom([Buffer.from([0x16, 3, 1, 0, 200, 1])], 100, 16_384, true)
        assert.ok(partial instanceof ClientHelloRefusal && partial.Reason === ClientHelloRefusalReason.Timeout)
        const hungUp = await SniWorld.ReadFrom([Buffer.from([0x16, 3, 1])], 2000, 16_384, false)
        assert.ok(hungUp instanceof ClientHelloRefusal && hungUp.Reason === ClientHelloRefusalReason.Closed)
    })
})
