import type { AgentTunnel } from './agent-tunnel.js'

/**
 * Which tunnel serves which SNI name. A name belongs to the newest tunnel admitted for it (an agent that restarted while
 * its old socket lingers): the older tunnel is told `ready` without that name and keeps the streams it has. A tunnel
 * that closes gives up its names, which are then unserved until an agent admits them again.
 */
export class TunnelTable
{
    private readonly routes = new Map<string, AgentTunnel>()

    /** Admits `tunnel` for `names` (the platform's answer), announces them to it, and takes them from any older tunnel. */
    public Admit(tunnel: AgentTunnel, names: readonly string[]): void
    {
        for (const name of names)
        {
            const previous = this.routes.get(name)
            this.routes.set(name, tunnel)
            if (previous !== undefined && previous !== tunnel)
            {
                previous.Withdraw(name)
            }
        }
        tunnel.Announce(names)
        tunnel.OnClosed(() => this.Drop(tunnel))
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
        for (const [name, holder] of [...this.routes])
        {
            if (holder === tunnel)
            {
                this.routes.delete(name)
            }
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
}
