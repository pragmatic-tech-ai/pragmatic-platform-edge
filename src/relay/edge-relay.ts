import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { RelayDiagnostics, type RelayDiagnosticsOptions, type RelayRecord, type RelaySnapshot } from './relay-diagnostics.js'
import { SniRelayListener, type SniRelayOptions } from './sni-relay-listener.js'
import { TunnelEndpoint, type ITunnelAdmitRelay, type TunnelEndpointOptions } from './tunnel-endpoint.js'
import { TunnelTable } from './tunnel-table.js'

export interface EdgeRelayOptions
{
    Listener?: SniRelayOptions
    Endpoint?: TunnelEndpointOptions
    Diagnostics?: RelayDiagnosticsOptions
    /** How often the whole route table is logged as one snapshot line (default 60 s). */
    SnapshotMs?: number
}

/**
 * The edge's relay as one part: the diagnostics every part reports to, the tunnel table, the endpoint agents connect
 * their tunnels to (served on the edge's public HTTP listener as an upgrade) and the SNI listener Caddy's layer-4 route
 * hands the hive names to. While it is listening it logs the whole route table every `SnapshotMs`, and `DumpNow` writes
 * the in-memory record ring and a fresh snapshot on demand (wired to a signal in the bin) so a wedge can be read without
 * restarting the edge.
 */
export class EdgeRelay
{
    public static readonly DefaultSnapshotMs = 60_000
    public readonly Diagnostics: RelayDiagnostics
    public readonly Table: TunnelTable
    public readonly Endpoint: TunnelEndpoint
    public readonly Listener: SniRelayListener
    private reporter: NodeJS.Timeout | undefined

    public constructor(admin: ITunnelAdmitRelay, private readonly options: EdgeRelayOptions = {})
    {
        this.Diagnostics = new RelayDiagnostics(options.Diagnostics)
        this.Table = new TunnelTable(this.Diagnostics)
        this.Endpoint = new TunnelEndpoint(this.Table, admin, undefined, options.Endpoint, this.Diagnostics)
        this.Listener = new SniRelayListener(this.Table, this.Diagnostics, options.Listener)
    }

    public Owns(url: string): boolean
    {
        return TunnelEndpoint.Owns(url)
    }

    public Upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, clientAddress: string): void
    {
        this.Endpoint.Upgrade(req, socket, head, clientAddress)
    }

    public async Listen(port: number, bind: string): Promise<void>
    {
        await this.Listener.Listen(port, bind)
        this.StartReporting()
    }

    /** The whole route table at this instant. */
    public Snapshot(): RelaySnapshot
    {
        return this.Table.Snapshot()
    }

    /** Every record still in the flight recorder's ring, oldest first (the run-up to a wedge), for an on-demand read. */
    public Recent(): readonly RelayRecord[]
    {
        return this.Diagnostics.Recent()
    }

    /** Writes the in-memory record ring and a fresh snapshot to the log, bypassing the line cap. */
    public DumpNow(): void
    {
        this.Diagnostics.DumpRing()
        this.Diagnostics.Dump(this.Table.Snapshot())
    }

    public Address(): AddressInfo | { address: string, port: number }
    {
        return this.Listener.Address()
    }

    public async Close(): Promise<void>
    {
        clearInterval(this.reporter)
        this.reporter = undefined
        this.Endpoint.Close()
        await this.Listener.Close()
    }

    private StartReporting(): void
    {
        if (this.reporter !== undefined)
        {
            return
        }
        this.reporter = setInterval(() => this.Diagnostics.Dump(this.Table.Snapshot()), this.options.SnapshotMs ?? EdgeRelay.DefaultSnapshotMs)
        this.reporter.unref()
    }
}
