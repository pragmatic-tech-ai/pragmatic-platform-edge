/**
 * What happened at the relay, named. One value per record so a wedge reads as a sequence of named facts rather than a
 * stream of free text: which tunnel a name was admitted to, which one a client was routed to, and why a route failed.
 */
export enum RelayEvent
{
    /** A tunnel was admitted for a set of names (the console's answer). */
    Admitted = 'admitted',
    /** A name was taken from an older tunnel by a newer one. */
    Withdrawn = 'withdrawn',
    /** A tunnel closed and every name it held was forgotten. */
    Dropped = 'dropped',
    /** A route was dropped because opening a stream on it failed definitively, so the name self-heals on the next hello. */
    Evicted = 'evicted',
    /** A client for a name was routed to a tunnel and a stream opened. */
    Served = 'served',
    /** A client arrived for a name no tunnel serves. */
    Unserved = 'unserved',
    /** A name had a tunnel, but opening a stream on it failed (the agent refused, timed out, or the tunnel was gone). */
    StreamFailed = 'stream-failed',
    /** A client sent no usable ClientHello in time. */
    HelloRefused = 'hello-refused',
    /** A new tunnel socket sent no hello in time. */
    HelloTimeout = 'hello-timeout',
    /** The console refused a tunnel hello (verified it and said no). */
    TunnelRefused = 'tunnel-refused',
    /** The console could not answer a tunnel hello. */
    ConsoleUnavailable = 'console-unavailable',
    /** The heartbeat terminated a tunnel that answered no ping. */
    HeartbeatLost = 'heartbeat-lost',
    /** A tunnel went away (its socket closed). */
    TunnelClosed = 'tunnel-closed',
    /** A periodic (or on-demand) picture of the whole route table. */
    Snapshot = 'snapshot',
}

/** The payload-free facts a record may carry; never a byte of a client's stream. */
export interface RelayFields
{
    /** The tunnel's stable id within this process (`t1`, `t2`, …). */
    Tunnel?: string
    /** The tunnel that gives a name up, when a newer one takes it. */
    FromTunnel?: string
    /** The SNI name (a hive subdomain), which is not a secret. */
    Name?: string
    /** A count (names admitted, streams open, tunnels held). */
    Count?: number
    /** A short reason code (a refusal reason, a close reason); never free client text. */
    Reason?: string
}

/** One thing the relay recorded: when, what, and the payload-free facts around it. */
export interface RelayRecord extends RelayFields
{
    /** Monotonic within this process, so gaps and order are unambiguous. */
    readonly Seq: number
    /** Epoch milliseconds. */
    readonly At: number
    readonly Event: RelayEvent
}

/** One tunnel as the snapshot sees it. */
export interface TunnelSnapshot
{
    readonly Id: string
    readonly Names: readonly string[]
    readonly Streams: number
    readonly Closed: boolean
}

/** The whole route table at one instant: every name and the tunnel it points to, and every tunnel and what it holds. */
export interface RelaySnapshot
{
    readonly At: number
    readonly Tunnels: readonly TunnelSnapshot[]
    /** name → tunnel id. */
    readonly Routes: Readonly<Record<string, string>>
}

export interface RelayDiagnosticsOptions
{
    /** Where the one-line records go (default stderr). */
    Log?: (line: string) => void
    /** The clock for timestamps and the log-sampling window (tests). */
    Now?: () => number
    /** How many records are kept in memory for an on-demand dump (default 2048). */
    Capacity?: number
    /** At most this many log lines per window; the rest are counted and summarised (a flood of bad clients cannot drown the log). */
    LogLinesPerWindow?: number
    /** The sampling window for the line cap (default 10 s). */
    LogWindowMs?: number
}

/**
 * The relay's own flight recorder. Every part of the relay reports named events here; each one is both appended to a
 * bounded in-memory ring (kept for the life of the process, so the whole run-up to a wedge is still there while the edge
 * is wedged) and written as one payload-free line to the log. The line rate is capped per window so an unauthenticated
 * flood on the SNI path cannot drown the record; the ring is never capped away. It also mints each tunnel a stable id
 * and renders the route-table snapshot. It holds no key and never sees a client's bytes.
 */
export class RelayDiagnostics
{
    public static readonly DefaultCapacity = 2048
    public static readonly DefaultLogLinesPerWindow = 40
    public static readonly DefaultLogWindowMs = 10_000
    private static readonly LogPrefix = '[relay] '
    private static readonly SuppressedEvent = 'suppressed'
    private static readonly TunnelPrefix = 't'
    private static readonly Space = ' '
    private static readonly Assign = '='

    private readonly ids = new WeakMap<object, string>()
    private idSeq = 0
    private seq = 0
    private readonly ring: RelayRecord[] = []
    private windowStart = 0
    private windowLines = 0
    private suppressed = 0

    public constructor(private readonly options: RelayDiagnosticsOptions = {})
    {
    }

    /** The capacity this recorder keeps. */
    public get Capacity(): number
    {
        return this.options.Capacity ?? RelayDiagnostics.DefaultCapacity
    }

    /** `tunnel`'s stable id, minting one the first time it is seen. */
    public IdOf(tunnel: object): string
    {
        const existing = this.ids.get(tunnel)
        if (existing !== undefined)
        {
            return existing
        }
        this.idSeq += 1
        const id = RelayDiagnostics.TunnelPrefix + String(this.idSeq)
        this.ids.set(tunnel, id)
        return id
    }

    /**
     * Appends an event to the ring and writes it to the log. The ring is never capped away; the log line is subject to
     * the per-window cap unless `rateLimited` is false — the table-mutation events (admit, withdraw, drop) are console-
     * gated and are exactly what a wedge must show, so they are never suppressed by an unauthenticated flood on the SNI path.
     */
    public Record(event: RelayEvent, fields: RelayFields = {}, rateLimited = true): void
    {
        const now = (this.options.Now ?? Date.now)()
        this.seq += 1
        const record: RelayRecord = { Seq: this.seq, At: now, Event: event, ...fields }
        this.ring.push(record)
        if (this.ring.length > this.Capacity)
        {
            this.ring.shift()
        }
        const line = RelayDiagnostics.Line(record)
        if (rateLimited)
        {
            this.Sampled(now, () => this.Write(line))
        }
        else
        {
            this.Write(line)
        }
    }

    /** Every record still in the ring, oldest first (for an on-demand dump). */
    public Recent(): readonly RelayRecord[]
    {
        return [...this.ring]
    }

    /** Writes one snapshot line now, bypassing the line cap (a snapshot is trusted and low-rate). */
    public Dump(snapshot: RelaySnapshot): void
    {
        this.Write(RelayDiagnostics.SnapshotLine(snapshot))
    }

    /** Writes every record still in the ring as a line, bypassing the line cap: the whole run-up to a wedge, on demand. */
    public DumpRing(): void
    {
        for (const record of this.ring)
        {
            this.Write(RelayDiagnostics.Line(record))
        }
    }

    /** One record as a payload-free `[relay] event k=v …` line. */
    private static Line(record: RelayRecord): string
    {
        const parts = [record.Event]
        RelayDiagnostics.Append(parts, 'tunnel', record.Tunnel)
        RelayDiagnostics.Append(parts, 'from', record.FromTunnel)
        RelayDiagnostics.Append(parts, 'name', record.Name)
        RelayDiagnostics.Append(parts, 'count', record.Count === undefined ? undefined : String(record.Count))
        RelayDiagnostics.Append(parts, 'reason', record.Reason)
        return parts.join(RelayDiagnostics.Space)
    }

    /** One snapshot as a single line: the tunnel count, then each tunnel's names/streams, then the whole name→tunnel map. */
    private static SnapshotLine(snapshot: RelaySnapshot): string
    {
        const D = RelayDiagnostics
        const tunnels = snapshot.Tunnels
            .map(tunnel => tunnel.Id + '[' + (tunnel.Closed ? 'closed,' : '') + 'streams:' + String(tunnel.Streams) + ',names:' + tunnel.Names.join(',') + ']')
            .join(D.Space)
        const routes = Object.entries(snapshot.Routes).map(([name, id]) => name + D.Assign + id).join(D.Space)
        return [RelayEvent.Snapshot, 'tunnels' + D.Assign + String(snapshot.Tunnels.length), tunnels, 'routes', routes].filter(part => part.length > 0).join(D.Space)
    }

    private static Append(parts: string[], key: string, value: string | undefined): void
    {
        if (value !== undefined)
        {
            parts.push(key + RelayDiagnostics.Assign + value)
        }
    }

    /** Runs `emit` only while the window still has room; counts the rest and reports the tally when the next window opens. */
    private Sampled(now: number, emit: () => void): void
    {
        const D = RelayDiagnostics
        const perWindow = this.options.LogLinesPerWindow ?? D.DefaultLogLinesPerWindow
        const windowMs = this.options.LogWindowMs ?? D.DefaultLogWindowMs
        if (now - this.windowStart >= windowMs)
        {
            this.windowStart = now
            this.windowLines = 0
        }
        if (this.windowLines >= perWindow)
        {
            this.suppressed += 1
            return
        }
        if (this.suppressed > 0 && this.windowLines === 0)
        {
            this.Write(RelayDiagnostics.SuppressedEvent + RelayDiagnostics.Space + 'count' + RelayDiagnostics.Assign + String(this.suppressed))
            this.suppressed = 0
        }
        this.windowLines += 1
        emit()
    }

    private Write(line: string): void
    {
        const log = this.options.Log
        if (log === undefined)
        {
            console.error(RelayDiagnostics.LogPrefix + line)
        }
        else
        {
            log(RelayDiagnostics.LogPrefix + line)
        }
    }
}
