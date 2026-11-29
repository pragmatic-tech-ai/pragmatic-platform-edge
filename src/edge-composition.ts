import { isIP } from 'node:net'
import { EdgeHost } from './edge-host.js'
import { InternalApiClient, InternalApiLink } from '@pragmatic-tech-ai/pragmatic-platform-link'
import { RemoteAgentChannelBackend } from './remote-agent-channel-backend.js'
import { RemoteDesktopDiscoveryBackend } from './remote-desktop-discovery-backend.js'
import { CustomerApiConsoleClient } from './customer-api-console-client.js'
import { AgentExchangeFront } from './agent-exchange-front.js'
import { HiveIssuerFront } from './hive-issuer-front.js'
import { InternalApiGetClient } from './internal-api-get-client.js'
import { CustomerApiFront } from './customer-api-front.js'
import { CustomerApiRateLimit } from './customer-api-rate-limit.js'
import { CustomerApiWire } from './customer-api-wire.js'
import { EdgeRelay } from './relay/edge-relay.js'

/** The composed keyless edge: its listener and where to bind it. */
export interface ComposedEdge
{
    Host: EdgeHost
    Port: number
    Bind: string
    TrustedProxy: boolean
    /** Whether the customer API is relayed (PRAGMATIC_EDGE_CUSTOMER_API_SECRET_FILE is set). */
    CustomerApi: boolean
    /** The SNI relay's listener and where to bind it (PRAGMATIC_EDGE_RELAY_PORT is set); its tunnel endpoint is on `Host`. */
    Relay: ComposedRelay | undefined
}

/** The relay part of the composed edge. */
export interface ComposedRelay
{
    Relay: EdgeRelay
    Port: number
    Bind: string
}

/**
 * Composes the keyless platform edge (bin/pragmatic-platform-edged). Reads only its own six settings, never a data root, key, registry or
 * the master key: everything it answers comes from admin's internal API.
 */
export class EdgeComposition
{
    private static readonly PortEnvVar = 'PRAGMATIC_AGENT_CHANNEL_PORT'
    private static readonly BindEnvVar = 'PRAGMATIC_AGENT_CHANNEL_BIND'
    private static readonly AdminUrlEnvVar = 'PRAGMATIC_EDGE_ADMIN_URL'
    private static readonly CustomerApiSecretEnvVar = 'PRAGMATIC_EDGE_CUSTOMER_API_SECRET_FILE'
    private static readonly RelayPortEnvVar = 'PRAGMATIC_EDGE_RELAY_PORT'
    private static readonly RelayBindEnvVar = 'PRAGMATIC_EDGE_RELAY_BIND'
    private static readonly TrustedProxyEnvVar = 'PRAGMATIC_EDGE_TRUSTED_PROXY'
    private static readonly DefaultBind = '0.0.0.0'
    private static readonly MaxPort = 65535
    private static readonly TrueValues: ReadonlySet<string> = new Set(['true', '1'])
    private static readonly HttpSchemes: ReadonlySet<string> = new Set(['http:', 'https:'])
    private static readonly BadPort = 'PRAGMATIC_AGENT_CHANNEL_PORT must be a port 1-65535 for the edge'
    private static readonly BadRelayPort = 'PRAGMATIC_EDGE_RELAY_PORT must be a port 1-65535'
    private static readonly BadRelayBind = 'PRAGMATIC_EDGE_RELAY_BIND must be an IP address'
    private static readonly BadBind = 'PRAGMATIC_AGENT_CHANNEL_BIND must be an IP address'
    private static readonly BadAdminUrl = 'PRAGMATIC_EDGE_ADMIN_URL must be the http(s) URL of admin\'s internal API'
    private static readonly MissingSecret = 'PRAGMATIC_INTERNAL_API_SECRET_FILE is required for the edge'

    public static Compose(env: NodeJS.ProcessEnv): ComposedEdge
    {
        const E = EdgeComposition
        const port = Number(env[E.PortEnvVar]?.trim() ?? '')
        if (!Number.isInteger(port) || port < 1 || port > E.MaxPort)
        {
            throw new Error(E.BadPort)
        }
        const bind = env[E.BindEnvVar]?.trim() || E.DefaultBind
        if (isIP(bind) === 0)
        {
            throw new Error(E.BadBind)
        }
        const adminUrl = E.AdminUrlOf(env[E.AdminUrlEnvVar])
        const secretFile = env[InternalApiLink.SecretFileEnvVar]?.trim() ?? ''
        if (secretFile === '')
        {
            throw new Error(E.MissingSecret)
        }
        const client = new InternalApiClient(adminUrl, InternalApiLink.Credential(secretFile))
        const trustedProxy = E.TrueValues.has(env[E.TrustedProxyEnvVar]?.trim().toLowerCase() ?? '')
        const customerSecretFile = env[E.CustomerApiSecretEnvVar]?.trim() ?? ''
        const customer = customerSecretFile === ''
            ? undefined
            : new CustomerApiFront(new CustomerApiConsoleClient(adminUrl, CustomerApiWire.Credential(customerSecretFile, E.CustomerApiSecretEnvVar)), new CustomerApiRateLimit())
        const relay = E.RelayOf(env, client)
        const host = new EdgeHost(new RemoteAgentChannelBackend(client), new RemoteDesktopDiscoveryBackend(client), trustedProxy, customer, {}, new AgentExchangeFront(client), new HiveIssuerFront(new InternalApiGetClient(adminUrl, InternalApiLink.Credential(secretFile))), relay?.Relay)
        return { Host: host, Port: port, Bind: bind, TrustedProxy: trustedProxy, CustomerApi: customer !== undefined, Relay: relay }
    }

    /** The SNI relay, when its port is set: the tunnel endpoint asks admin to admit each agent's hello. */
    private static RelayOf(env: NodeJS.ProcessEnv, client: InternalApiClient): ComposedRelay | undefined
    {
        const E = EdgeComposition
        const raw = env[E.RelayPortEnvVar]?.trim() ?? ''
        if (raw === '')
        {
            return undefined
        }
        const port = Number(raw)
        if (!Number.isInteger(port) || port < 1 || port > E.MaxPort)
        {
            throw new Error(E.BadRelayPort)
        }
        const bind = env[E.RelayBindEnvVar]?.trim() || E.DefaultBind
        if (isIP(bind) === 0)
        {
            throw new Error(E.BadRelayBind)
        }
        return { Relay: new EdgeRelay(client), Port: port, Bind: bind }
    }

    private static AdminUrlOf(raw: string | undefined): string
    {
        const value = raw?.trim() ?? ''
        let url: URL
        try
        {
            url = new URL(value)
        }
        catch
        {
            throw new Error(EdgeComposition.BadAdminUrl)
        }
        if (!EdgeComposition.HttpSchemes.has(url.protocol))
        {
            throw new Error(EdgeComposition.BadAdminUrl)
        }
        return value
    }
}

/** What EdgeShutdown closes: the edge's listener. */
export interface IClosable
{
    Close(): Promise<void>
}

/**
 * The edge's SIGTERM/SIGINT handling. It runs as PID 1 in its container, where a signal without a handler is ignored,
 * so `podman stop` would otherwise wait out its timeout and SIGKILL in-flight requests. Closes the listener, then exits
 * 128+signal; exits even when closing fails.
 */
export class EdgeShutdown
{
    private static readonly Signals: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM']
    private static readonly SignalExitBase = 128
    private static readonly SignalNumbers: Readonly<Record<string, number>> = { SIGINT: 2, SIGTERM: 15 }

    public static Install(host: IClosable, proc: NodeJS.Process = process): void
    {
        for (const signal of EdgeShutdown.Signals)
        {
            proc.once(signal, () =>
            {
                const code = EdgeShutdown.SignalExitBase + (EdgeShutdown.SignalNumbers[signal] ?? 0)
                host.Close().then(() => proc.exit(code), () => proc.exit(code))
            })
        }
    }
}
