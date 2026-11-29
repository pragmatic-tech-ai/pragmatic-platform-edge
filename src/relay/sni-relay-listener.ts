import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { ClientHelloRefusal, ClientHelloSni } from './client-hello-sni.js'
import type { TunnelStream } from './agent-tunnel.js'
import type { TunnelTable } from './tunnel-table.js'

export interface SniRelayOptions
{
    /** How long a client has to send its ClientHello (default 10 s). */
    HelloTimeoutMs?: number
    /** The longest ClientHello accepted (default 16 KiB). */
    MaxHelloBytes?: number
    /** Connections the relay holds at once; further ones are dropped at accept (default 1024). */
    MaxConnections?: number
    /** A connection with no bytes either way for this long is closed (default 10 minutes). */
    IdleTimeoutMs?: number
    /** Where the one-line, payload-free records go (default stderr). */
    Log?: (line: string) => void
}

/**
 * The edge's TLS-passthrough relay (Caddy's layer-4 route sends `*.hives.pragmatic-tech.ai` here as raw TCP): reads
 * only the ClientHello's SNI, opens a stream on the tunnel serving that name and pipes the connection through it, the
 * ClientHello included. It terminates no TLS and holds no key. A connection for a name no tunnel serves, or one that
 * sends no usable ClientHello in time, gets a TCP reset. It logs the name and the outcome, never a byte of the stream.
 */
export class SniRelayListener
{
    public static readonly DefaultPort = 7443
    public static readonly DefaultMaxConnections = 1024
    public static readonly DefaultIdleTimeoutMs = 10 * 60_000
    private static readonly ErrorEvent = 'error'
    private static readonly CloseEvent = 'close'
    private static readonly TimeoutEvent = 'timeout'
    private static readonly NotListeningMessage = 'SniRelayListener is not listening'
    private static readonly LogPrefix = '[relay] '
    private static readonly ServedLine = 'served '
    private static readonly UnservedLine = 'unserved '
    private static readonly RefusedLine = 'refused hello: '
    private static readonly FailedLine = 'stream failed for '
    private static readonly UnknownReason = 'error'

    private server: Server | undefined
    private readonly sockets = new Set<Socket>()

    public constructor(private readonly table: TunnelTable, private readonly options: SniRelayOptions = {})
    {
    }

    public Listen(port: number, bind: string): Promise<void>
    {
        const S = SniRelayListener
        const server = createServer(socket => void this.Serve(socket))
        server.maxConnections = this.options.MaxConnections ?? S.DefaultMaxConnections
        return new Promise((resolve, reject) =>
        {
            server.once(S.ErrorEvent, reject)
            server.listen(port, bind, () =>
            {
                server.off(S.ErrorEvent, reject)
                this.server = server
                resolve()
            })
        })
    }

    public Address(): { address: string, port: number }
    {
        const a = this.server?.address() as AddressInfo | null | undefined
        if (a === null || a === undefined)
        {
            throw new Error(SniRelayListener.NotListeningMessage)
        }
        return { address: a.address, port: a.port }
    }

    public async Close(): Promise<void>
    {
        const server = this.server
        this.server = undefined
        for (const socket of [...this.sockets])
        {
            socket.resetAndDestroy()
        }
        if (server !== undefined)
        {
            await new Promise<void>(resolve => server.close(() => resolve()))
        }
    }

    private async Serve(socket: Socket): Promise<void>
    {
        const S = SniRelayListener
        this.sockets.add(socket)
        socket.on(S.CloseEvent, () => this.sockets.delete(socket))
        socket.on(S.ErrorEvent, () => undefined)
        let name: string
        let buffered: Buffer
        try
        {
            const hello = await ClientHelloSni.Read(socket, this.options.HelloTimeoutMs, this.options.MaxHelloBytes)
            name = hello.Name
            buffered = hello.Buffered
        }
        catch (error)
        {
            this.Record(S.RefusedLine + (error instanceof ClientHelloRefusal ? error.Reason : S.UnknownReason))
            socket.resetAndDestroy()
            return
        }
        const tunnel = this.table.Route(name)
        if (tunnel === undefined)
        {
            this.Record(S.UnservedLine + name)
            socket.resetAndDestroy()
            return
        }
        let stream: TunnelStream
        try
        {
            stream = await tunnel.OpenStream(name)
        }
        catch
        {
            this.Record(S.FailedLine + name)
            socket.resetAndDestroy()
            return
        }
        if (socket.destroyed)
        {
            stream.destroy()
            return
        }
        this.Record(S.ServedLine + name)
        this.Pipe(socket, stream, buffered)
    }

    private Pipe(socket: Socket, stream: TunnelStream, hello: Buffer): void
    {
        const S = SniRelayListener
        socket.setTimeout(this.options.IdleTimeoutMs ?? S.DefaultIdleTimeoutMs)
        socket.on(S.TimeoutEvent, () => stream.destroy())
        stream.on(S.ErrorEvent, () => socket.resetAndDestroy())
        stream.on(S.CloseEvent, () => socket.end())
        socket.on(S.CloseEvent, () => stream.destroy())
        stream.write(hello)
        socket.pipe(stream)
        stream.pipe(socket)
        socket.resume()
    }

    private Record(line: string): void
    {
        const log = this.options.Log
        if (log === undefined)
        {
            console.error(SniRelayListener.LogPrefix + line)
        }
        else
        {
            log(SniRelayListener.LogPrefix + line)
        }
    }
}
