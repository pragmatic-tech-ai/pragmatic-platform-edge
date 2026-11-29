import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { TunnelFrames, TunnelReady } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import type { InternalApiRelayReply } from '@pragmatic-tech-ai/pragmatic-platform-link'
import { WebSocketServer, type WebSocket } from 'ws'
import { AgentExchangeRateLimit } from '../agent-exchange-front.js'
import { AgentTunnel } from './agent-tunnel.js'
import type { TunnelTable } from './tunnel-table.js'
import { WsTunnelSocket } from './ws-tunnel-socket.js'

/** What the endpoint asks the platform: the admin console's internal listener (InternalApiClient). */
export interface ITunnelAdmitRelay
{
    Relay(path: string, body: Buffer, contentType: string, maxReplyBytes: number): Promise<InternalApiRelayReply>
}

export interface TunnelEndpointOptions
{
    /** How long a new socket has to send its hello (default 10 s). */
    HelloTimeoutMs?: number
    /** Sockets that connected and have not yet been admitted (default 256). */
    MaxPending?: number
    /** Ping interval; a tunnel that answers no ping for another interval is closed (default 30 s). */
    HeartbeatMs?: number
    /** Tunnels admitted at once (default 4096). */
    MaxTunnels?: number
    Log?: (line: string) => void
}

/**
 * The agent's tunnel endpoint (`wss://agent.pragmatic-tech.ai/agent/v2/tunnel`): upgrades the connection, takes the
 * first text message (the signed `TunnelHello` envelope) and relays it verbatim to the platform admin console's
 * `/internal/v1/tunnel/admit`, which verifies it and answers the names this agent may serve. The edge is keyless: it
 * verifies nothing itself and admits exactly what the console answered. Admitted, the agent gets `ready` with those names
 * and the tunnel joins the table (a newer tunnel for a name replaces an older one). A socket that sends no hello in time,
 * a hello the console refuses, or a console that cannot answer is closed. Idle sockets are pinged and closed when dead.
 */
export class TunnelEndpoint
{
    public static readonly Path = '/agent/v2/tunnel'
    public static readonly AdmitPath = '/internal/v1/tunnel/admit'
    public static readonly HelloMaxBytes = 64 * 1024
    public static readonly DefaultHelloTimeoutMs = 10_000
    public static readonly DefaultMaxPending = 256
    public static readonly DefaultHeartbeatMs = 30_000
    public static readonly DefaultMaxTunnels = 4096
    private static readonly QuerySeparator = '?'
    private static readonly JsonType = 'application/json; charset=utf-8'
    private static readonly MaxReplyBytes = 8 * 1024
    private static readonly StatusOk = 200
    private static readonly PolicyViolation = 1008
    private static readonly TryAgainLater = 1013
    private static readonly MessageEvent = 'message'
    private static readonly CloseEvent = 'close'
    private static readonly PongEvent = 'pong'
    private static readonly ErrorEvent = 'error'
    private static readonly Refused503 = 'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'
    private static readonly LogPrefix = '[tunnel] '
    private static readonly AdmittedLine = 'admitted '
    private static readonly RefusedLine = 'refused a tunnel hello'
    private static readonly UnavailableLine = 'the console could not answer a tunnel hello'
    private static readonly TimeoutLine = 'no tunnel hello in time'

    private readonly server = new WebSocketServer({ noServer: true, maxPayload: TunnelEndpoint.HelloMaxBytes + 4 })
    private readonly tunnels = new Set<AgentTunnel>()
    private pending = 0

    public constructor(
        private readonly table: TunnelTable,
        private readonly admin: ITunnelAdmitRelay,
        private readonly limit: AgentExchangeRateLimit = new AgentExchangeRateLimit(),
        private readonly options: TunnelEndpointOptions = {})
    {
    }

    /** Whether the request is the tunnel's upgrade. */
    public static Owns(url: string): boolean
    {
        return url.split(TunnelEndpoint.QuerySeparator)[0] === TunnelEndpoint.Path
    }

    public get TunnelCount(): number
    {
        return this.tunnels.size
    }

    /** Takes over an upgrade request for the tunnel path; never throws. */
    public Upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, clientAddress: string): void
    {
        const T = TunnelEndpoint
        if (!this.limit.HitAddress(clientAddress).Allowed || this.pending >= (this.options.MaxPending ?? T.DefaultMaxPending) || this.tunnels.size >= (this.options.MaxTunnels ?? T.DefaultMaxTunnels))
        {
            socket.end(T.Refused503)
            return
        }
        // A slot is held from the upgrade until the tunnel is admitted or refused, or the raw socket closes: whichever comes first,
        // once. A handshake `ws` rejects (a bad key, version or extension) never reaches the callback, and only the close frees it.
        this.pending += 1
        let released = false
        const release = (): void =>
        {
            if (!released)
            {
                released = true
                this.pending -= 1
            }
        }
        socket.once(T.CloseEvent, release)
        this.server.handleUpgrade(req, socket, head, ws =>
        {
            void this.Admit(ws).finally(release)
        })
    }

    /** Closes every tunnel (shutdown). */
    public Close(): void
    {
        for (const tunnel of [...this.tunnels])
        {
            tunnel.Close()
        }
        for (const client of this.server.clients)
        {
            client.terminate()
        }
        this.server.close()
    }

    private async Admit(ws: WebSocket): Promise<void>
    {
        const T = TunnelEndpoint
        ws.on(T.ErrorEvent, () => ws.terminate())
        const hello = await this.FirstMessage(ws)
        if (hello === undefined)
        {
            this.Record(T.TimeoutLine)
            ws.close(T.PolicyViolation)
            return
        }
        let names: readonly string[]
        try
        {
            const reply = await this.admin.Relay(T.AdmitPath, hello, T.JsonType, T.MaxReplyBytes)
            const ready = reply.Status === T.StatusOk ? TunnelFrames.Decode(reply.Body.toString()) : undefined
            if (!(ready instanceof TunnelReady) || ready.Names.length === 0)
            {
                this.Record(T.RefusedLine)
                ws.close(T.PolicyViolation)
                return
            }
            names = ready.Names
        }
        catch
        {
            this.Record(T.UnavailableLine)
            ws.close(T.TryAgainLater)
            return
        }
        if (ws.readyState !== ws.OPEN)
        {
            return
        }
        this.Join(ws, names)
    }

    private Join(ws: WebSocket, names: readonly string[]): void
    {
        const T = TunnelEndpoint
        const tunnel = new AgentTunnel(new WsTunnelSocket(ws), [])
        this.tunnels.add(tunnel)
        const heartbeat = this.Heartbeat(ws)
        tunnel.OnClosed(() =>
        {
            clearInterval(heartbeat)
            this.tunnels.delete(tunnel)
        })
        this.table.Admit(tunnel, names)
        this.Record(T.AdmittedLine + String(names.length) + ' names')
    }

    /** Pings every interval; a socket that did not answer the previous ping is terminated. */
    private Heartbeat(ws: WebSocket): NodeJS.Timeout
    {
        const T = TunnelEndpoint
        let alive = true
        ws.on(T.PongEvent, () =>
        {
            alive = true
        })
        const timer = setInterval(() =>
        {
            if (!alive)
            {
                ws.terminate()
                return
            }
            alive = false
            ws.ping()
        }, this.options.HeartbeatMs ?? T.DefaultHeartbeatMs)
        timer.unref()
        ws.on(T.CloseEvent, () => clearInterval(timer))
        return timer
    }

    /** The first text message within the deadline, as bytes; undefined when none came (or a binary one did). */
    private FirstMessage(ws: WebSocket): Promise<Buffer | undefined>
    {
        const T = TunnelEndpoint
        return new Promise(resolve =>
        {
            const timer = setTimeout(() => settle(undefined), this.options.HelloTimeoutMs ?? T.DefaultHelloTimeoutMs)
            const settle = (value: Buffer | undefined): void =>
            {
                clearTimeout(timer)
                ws.off(T.MessageEvent, onMessage)
                ws.off(T.CloseEvent, onClose)
                resolve(value)
            }
            const onMessage = (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean): void =>
            {
                settle(isBinary ? undefined : (Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer)))
            }
            const onClose = (): void => settle(undefined)
            ws.on(T.MessageEvent, onMessage)
            ws.on(T.CloseEvent, onClose)
        })
    }

    private Record(line: string): void
    {
        const log = this.options.Log
        if (log === undefined)
        {
            console.error(TunnelEndpoint.LogPrefix + line)
        }
        else
        {
            log(TunnelEndpoint.LogPrefix + line)
        }
    }
}
