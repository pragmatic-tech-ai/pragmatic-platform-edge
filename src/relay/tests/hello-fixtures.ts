import { createServer, type Server, type Socket } from 'node:net'
import { connect } from 'node:tls'

/** TLS ClientHellos for the relay's tests: captured from Node's own TLS client, or built byte by byte. */
export class HelloFixtures
{
    private static readonly Loopback = '127.0.0.1'
    private static readonly DataEvent = 'data'
    private static readonly ErrorEvent = 'error'

    /** The first bytes a real Node TLS client sends to a server that never answers (`version` pins the protocol). */
    public static async Capture(servername: string | undefined, version: 'TLSv1.2' | 'TLSv1.3'): Promise<Buffer>
    {
        const F = HelloFixtures
        let server: Server | undefined
        const hello = await new Promise<Buffer>((resolve, reject) =>
        {
            server = createServer((socket: Socket) =>
            {
                socket.once(F.DataEvent, (chunk: Buffer) =>
                {
                    socket.destroy()
                    resolve(chunk)
                })
                socket.on(F.ErrorEvent, () => undefined)
            })
            server.listen(0, F.Loopback, () =>
            {
                const port = (server?.address() as { port: number }).port
                const client = connect({ host: F.Loopback, port, servername, minVersion: version, maxVersion: version })
                client.on(F.ErrorEvent, () => undefined)
            })
            server.on(F.ErrorEvent, reject)
        })
        server?.close()
        return hello
    }

    /** A handshake-layer ClientHello with the given extensions (type, body), as one handshake message (no record header). */
    public static HandshakeMessage(extensions: ReadonlyArray<readonly [number, Buffer]>): Buffer
    {
        const F = HelloFixtures
        const ext = Buffer.concat(extensions.map(([type, body]) => Buffer.concat([F.U16(type), F.U16(body.length), body])))
        const body = Buffer.concat([
            Buffer.from([3, 3]), Buffer.alloc(32, 7), Buffer.from([0]),
            F.U16(2), Buffer.from([0x13, 0x01]), Buffer.from([1, 0]),
            F.U16(ext.length), ext,
        ])
        return Buffer.concat([Buffer.from([1, (body.length >> 16) & 0xff, (body.length >> 8) & 0xff, body.length & 0xff]), body])
    }

    /** The server_name extension body for `name`. */
    public static ServerName(name: string): Buffer
    {
        const F = HelloFixtures
        const bytes = Buffer.from(name, 'ascii')
        const entry = Buffer.concat([Buffer.from([0]), F.U16(bytes.length), bytes])
        return Buffer.concat([F.U16(entry.length), entry])
    }

    /** `message` wrapped in TLS handshake records of at most `chunk` bytes each (a fragmented ClientHello). */
    public static Records(message: Buffer, chunk: number = 16_384): Buffer
    {
        const F = HelloFixtures
        const parts: Buffer[] = []
        for (let at = 0; at < message.length; at += chunk)
        {
            const piece = message.subarray(at, at + chunk)
            parts.push(Buffer.concat([Buffer.from([0x16, 3, 1]), F.U16(piece.length), piece]))
        }
        return Buffer.concat(parts)
    }

    private static U16(value: number): Buffer
    {
        return Buffer.from([(value >> 8) & 0xff, value & 0xff])
    }
}
