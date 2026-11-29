import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { SniRelayListener, type SniRelayOptions } from './sni-relay-listener.js'
import { TunnelEndpoint, type ITunnelAdmitRelay, type TunnelEndpointOptions } from './tunnel-endpoint.js'
import { TunnelTable } from './tunnel-table.js'

export interface EdgeRelayOptions
{
    Listener?: SniRelayOptions
    Endpoint?: TunnelEndpointOptions
}

/**
 * The edge's relay as one part: the tunnel table, the endpoint agents connect their tunnels to (served on the edge's
 * public HTTP listener as an upgrade) and the SNI listener Caddy's layer-4 route hands the hive names to.
 */
export class EdgeRelay
{
    public readonly Table = new TunnelTable()
    public readonly Endpoint: TunnelEndpoint
    public readonly Listener: SniRelayListener

    public constructor(admin: ITunnelAdmitRelay, options: EdgeRelayOptions = {})
    {
        this.Endpoint = new TunnelEndpoint(this.Table, admin, undefined, options.Endpoint)
        this.Listener = new SniRelayListener(this.Table, options.Listener)
    }

    public Owns(url: string): boolean
    {
        return TunnelEndpoint.Owns(url)
    }

    public Upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, clientAddress: string): void
    {
        this.Endpoint.Upgrade(req, socket, head, clientAddress)
    }

    public Listen(port: number, bind: string): Promise<void>
    {
        return this.Listener.Listen(port, bind)
    }

    public Address(): AddressInfo | { address: string, port: number }
    {
        return this.Listener.Address()
    }

    public async Close(): Promise<void>
    {
        this.Endpoint.Close()
        await this.Listener.Close()
    }
}
