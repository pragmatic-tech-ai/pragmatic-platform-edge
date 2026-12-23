import type { AgentTunnel } from './agent-tunnel.js'
import { RelayDiagnostics, RelayEvent, type RelaySnapshot, type TunnelSnapshot } from './relay-diagnostics.js'

/**
 * Which tunnel serves which SNI name. A name belongs to the newest tunnel admitted for it (an agent that restarted while
 * its old socket lingers): the older tunnel is told `ready` without that name and keeps the streams it has. A tunnel
 * that closes gives up its names, which are then unserved until an agent admits them again. Every admit, withdraw and
 * drop is reported to the diagnostics, which also renders the table's snapshot.
 */
export class TunnelTable
{
    private readonly routes = new Map<string, AgentTunnel>()

    public constructor(private readonly diagnostics: RelayDiagnostics = new RelayDiagnostics())
    {
    }

    /** Admits `tunnel` for `names` (the platform's answer), announces them to it, and takes them from any older tunnel. */
    public Admit(tunnel: AgentTunnel, names: readonly string[]): void
    {
        const id = this.diagnostics.IdOf(tunnel)
        for (const name of names)
        {
            const previous = this.routes.get(name)
            this.routes.set(name, tunnel)
            if (previous !== undefined && previous !== tunnel)
            {
                previous.Withdraw(name)
                this.diagnostics.Record(RelayEvent.Withdrawn, { Tunnel: id, FromTunnel: this.diagnostics.IdOf(previous), Name: name }, false)
            }
        }
        tunnel.Announce(names)
        tunnel.OnClosed(() => this.Drop(tunnel))
        this.diagnostics.Record(RelayEvent.Admitted, { Tunnel: id, Count: names.length }, false)
    }

    /** The tunnel serving `name`, if one is connected. */
    public Route(name: string): AgentTunnel | undefined
    {
        const tunnel = this.routes.get(name)
        return tunnel !== undefined && tunnel.Serves(name) ? tunnel : undefined
    }

    /** Forgets every name `tunnel` served. */
    public Drop(tunnel: AgentTunnel): void
    {
        let dropped = 0
        for (const [name, holder] of [...this.routes])
        {
            if (holder === tunnel)
            {
                this.routes.delete(name)
                dropped += 1
            }
        }
        if (dropped > 0)
        {
            this.diagnostics.Record(RelayEvent.Dropped, { Tunnel: this.diagnostics.IdOf(tunnel), Count: dropped }, false)
        }
    }

    public get NameCount(): number
    {
        return this.routes.size
    }

    /** The tunnels currently holding at least one name. */
    public Tunnels(): AgentTunnel[]
    {
        return [...new Set(this.routes.values())]
    }

    /** The whole route table at this instant: each tunnel and what it holds, and every name → its tunnel's id. */
    public Snapshot(): RelaySnapshot
    {
        const tunnels: TunnelSnapshot[] = this.Tunnels().map(tunnel => ({
            Id: this.diagnostics.IdOf(tunnel),
            Names: [...tunnel.Names],
            Streams: tunnel.StreamCount,
            Closed: tunnel.IsClosed,
        }))
        const routes: Record<string, string> = {}
        for (const [name, tunnel] of this.routes)
        {
            routes[name] = this.diagnostics.IdOf(tunnel)
        }
        return { At: Date.now(), Tunnels: tunnels, Routes: routes }
    }
}
