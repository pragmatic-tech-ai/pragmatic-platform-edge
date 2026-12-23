import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { StreamCloseReason } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { ClientHelloRefusal, ClientHelloSni } from './client-hello-sni.js'
import { StreamRefusedError, TunnelLostError, type TunnelStream } from './agent-tunnel.js'
import { RelayDiagnostics, RelayEvent } from './relay-diagnostics.js'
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
}

/**
 * The edge's TLS-passthrough relay (Caddy's layer-4 route sends `*.hives.pragmatic-tech.ai` here as raw TCP): reads
 * only the ClientHello's SNI, opens a stream on the tunnel serving that name and pipes the connection through it, the
 * ClientHello included. It terminates no TLS and holds no key. A connection for a name no tunnel serves, or one that
 * sends no usable ClientHello in time, gets a TCP reset. Each outcome is reported to the diagnostics (the name and the
 * tunnel it routed to, never a byte of the stream); the diagnostics caps the line rate so a flood cannot drown the log.
 */
export class SniRelayListener
{
    public static readonly DefaultPort = 7443
    public static readonly DefaultMaxConnections = 1024
    public static readonly DefaultIdleTimeoutMs = 10 * 60_000
    /** When the relay is this full, a client has only `CrowdedHelloTimeoutMs` to send its ClientHello (slow clients cannot hold the cap). */
    public static readonly CrowdedShare = 0.75
    public static readonly CrowdedHelloTimeoutMs = 2000
    private static readonly ErrorEvent = 'error'
    private static readonly CloseEvent = 'close'
    private static readonly TimeoutEvent = 'timeout'
    private static readonly NotListeningMessage = 'SniRelayListener is not listening'
    private static readonly UnknownReason = 'error'
    /** Stream-open refusals that mean the route can no longer carry the name, so it is evicted (Capacity is left out: it is
     *  transient load-shedding, not a dead route, and evicting on it would make a busy route flap). */
    private static readonly DefinitiveRefusals: ReadonlySet<StreamCloseReason> = new Set([
        StreamCloseReason.Idle,
        StreamCloseReason.UnknownName,
        StreamCloseReason.Refused,
    ])

    private server: Server | undefined
    private readonly sockets = new Set<Socket>()

    public constructor(private readonly table: TunnelTable, private readonly diagnostics: RelayDiagnostics = new RelayDiagnostics(), private readonly options: SniRelayOptions = {})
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
            const hello = await ClientHelloSni.Read(socket, this.HelloTimeoutMs(), this.options.MaxHelloBytes)
            name = hello.Name
            buffered = hello.Buffered
        }
        catch (error)
        {
            this.diagnostics.Record(RelayEvent.HelloRefused, { Reason: error instanceof ClientHelloRefusal ? error.Reason : S.UnknownReason })
            socket.resetAndDestroy()
            return
        }
        const tunnel = this.table.Route(name)
        if (tunnel === undefined)
        {
            this.diagnostics.Record(RelayEvent.Unserved, { Name: name })
            socket.resetAndDestroy()
            return
        }
        const id = this.diagnostics.IdOf(tunnel)
        let stream: TunnelStream
        try
        {
            stream = await tunnel.OpenStream(name)
        }
        catch (error)
        {
            this.diagnostics.Record(RelayEvent.StreamFailed, { Name: name, Tunnel: id, Reason: error instanceof Error ? error.message : S.UnknownReason })
            if (S.IsDefinitiveFailure(error))
            {
                this.table.Evict(name, tunnel)
            }
            socket.resetAndDestroy()
            return
        }
        if (socket.destroyed)
        {
            stream.destroy()
            return
        }
        this.diagnostics.Record(RelayEvent.Served, { Name: name, Tunnel: id })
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

    /**
     * Whether a stream-open failure means the route can no longer carry the name, so the route is evicted and the name
     * self-heals on the agent's next hello. Definitive: the tunnel was lost, or the agent refused because it is draining
     * (`Refused`), did not answer (`Idle`), or no longer announces the name (`UnknownName`). A `Capacity` refusal is
     * transient load-shedding and keeps the route.
     */
    private static IsDefinitiveFailure(error: unknown): boolean
    {
        if (error instanceof TunnelLostError)
        {
            return true
        }
        return error instanceof StreamRefusedError && SniRelayListener.DefinitiveRefusals.has(error.Reason)
    }

    /** The time a client has for its ClientHello: the configured one, or a short one while the relay is nearly full. */
    private HelloTimeoutMs(): number
    {
        const S = SniRelayListener
        const configured = this.options.HelloTimeoutMs ?? ClientHelloSni.DefaultTimeoutMs
        const crowded = this.sockets.size >= (this.options.MaxConnections ?? S.DefaultMaxConnections) * S.CrowdedShare
        return crowded ? Math.min(configured, S.CrowdedHelloTimeoutMs) : configured
    }
}
