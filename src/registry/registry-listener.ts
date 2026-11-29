import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Socket } from 'node:net'
import type { RegistryProxy } from './registry-proxy.js'

/**
 * The edge's listener for the image proxy (default port 7110, `PRAGMATIC_EDGE_REGISTRY_PORT`): the frontdoor's Caddy
 * hands `registry.pragmatic-tech.ai` to it. Plain HTTP on the loopback or the container network; TLS ends at Caddy. A
 * request carries no body (the proxy is read-only), headers must arrive within 30 seconds, and a connection that is idle
 * with nothing in flight is closed after 5 seconds.
 */
export class RegistryListener
{
    public static readonly DefaultPort = 7110
    public static readonly HeadersTimeoutMs = 30_000
    public static readonly KeepAliveMs = 5000
    private static readonly ErrorEvent = 'error'
    private static readonly ConnectionEvent = 'connection'
    private static readonly CloseEvent = 'close'
    private static readonly NotListeningMessage = 'RegistryListener is not listening'

    private server: Server | undefined
    private readonly sockets = new Set<Socket>()

    public constructor(private readonly proxy: RegistryProxy)
    {
    }

    public Listen(port: number, bind: string): Promise<void>
    {
        const L = RegistryListener
        const server = createServer((req, res) =>
        {
            void this.proxy.Handle(req, res)
        })
        server.headersTimeout = L.HeadersTimeoutMs
        server.keepAliveTimeout = L.KeepAliveMs
        server.requestTimeout = L.HeadersTimeoutMs
        server.on(L.ConnectionEvent, socket =>
        {
            this.sockets.add(socket)
            socket.on(L.CloseEvent, () => this.sockets.delete(socket))
        })
        return new Promise((resolve, reject) =>
        {
            server.once(L.ErrorEvent, reject)
            server.listen(port, bind, () =>
            {
                server.off(L.ErrorEvent, reject)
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
            throw new Error(RegistryListener.NotListeningMessage)
        }
        return { address: a.address, port: a.port }
    }

    /** Stops accepting and ends every open connection (an in-flight blob is cut, its upstream request with it). */
    public async Close(): Promise<void>
    {
        const server = this.server
        this.server = undefined
        for (const socket of [...this.sockets])
        {
            socket.destroy()
        }
        if (server !== undefined)
        {
            await new Promise<void>(resolve => server.close(() => resolve()))
        }
    }
}
