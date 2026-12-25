import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { SigningPublicKey, SystemProtocolClock } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { EdgeHost } from './edge-host.js'
import { InternalApiClient, InternalApiLink } from '@pragmatic-tech-ai/pragmatic-platform-link'
import { RemoteDesktopDiscoveryBackend } from './remote-desktop-discovery-backend.js'
import { CustomerApiConsoleClient } from './customer-api-console-client.js'
import { AgentExchangeFront } from './agent-exchange-front.js'
import { HiveIssuerFront } from './hive-issuer-front.js'
import { InternalApiGetClient } from './internal-api-get-client.js'
import { CustomerApiFront } from './customer-api-front.js'
import { CustomerApiRateLimit } from './customer-api-rate-limit.js'
import { CustomerApiWire } from './customer-api-wire.js'
import { EdgeRelay } from './relay/edge-relay.js'
import { RelayDiagnosticsFront } from './relay-diagnostics-front.js'
import { RegistryListener } from './registry/registry-listener.js'
import { RegistryProxy } from './registry/registry-proxy.js'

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
    /** The image proxy's listener and where to bind it (PRAGMATIC_EDGE_REGISTRY_PORT is set). */
    Registry: ComposedRegistry | undefined
}

/** The image proxy part of the composed edge. */
export interface ComposedRegistry
{
    Listener: RegistryListener
    Port: number
    Bind: string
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
    private static readonly RegistryPortEnvVar = 'PRAGMATIC_EDGE_REGISTRY_PORT'
    private static readonly RegistryBindEnvVar = 'PRAGMATIC_EDGE_REGISTRY_BIND'
    private static readonly RegistryUpstreamEnvVar = 'PRAGMATIC_EDGE_REGISTRY_UPSTREAM'
    private static readonly TrustRootEnvVar = 'PRAGMATIC_EDGE_TRUST_ROOT_FILE'
    private static readonly DefaultUpstream = 'https://ghcr.io'
    private static readonly PemMarker = '-----BEGIN'
    private static readonly Utf8 = 'utf8'
    private static readonly TrustedProxyEnvVar = 'PRAGMATIC_EDGE_TRUSTED_PROXY'
    private static readonly DefaultBind = '0.0.0.0'
    private static readonly MaxPort = 65535
    private static readonly TrueValues: ReadonlySet<string> = new Set(['true', '1'])
    private static readonly HttpSchemes: ReadonlySet<string> = new Set(['http:', 'https:'])
    private static readonly BadPort = 'PRAGMATIC_AGENT_CHANNEL_PORT must be a port 1-65535 for the edge'
    private static readonly BadRelayPort = 'PRAGMATIC_EDGE_RELAY_PORT must be a port 1-65535'
    private static readonly BadRelayBind = 'PRAGMATIC_EDGE_RELAY_BIND must be an IP address'
    private static readonly BadRegistryPort = 'PRAGMATIC_EDGE_REGISTRY_PORT must be a port 1-65535'
    private static readonly BadRegistryBind = 'PRAGMATIC_EDGE_REGISTRY_BIND must be an IP address'
    private static readonly BadRegistryUpstream = 'PRAGMATIC_EDGE_REGISTRY_UPSTREAM must be the http(s) URL of the upstream registry'
    private static readonly MissingTrustRoot = 'PRAGMATIC_EDGE_TRUST_ROOT_FILE is required for the image proxy'
    private static readonly BadTrustRoot = 'PRAGMATIC_EDGE_TRUST_ROOT_FILE must name a file holding the trust root public key (an Ed25519 key, raw base64url or an SPKI PEM)'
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
        const registry = E.RegistryOf(env, client)
        // The relay's governed diagnostics read (admin -> edge): present whenever the relay is, gated by the same shared
        // internal-API secret the edge authenticates its own calls to admin with (the default link bearer); no new secret.
        const relayDiagnostics = relay === undefined ? undefined : new RelayDiagnosticsFront(InternalApiLink.Credential(secretFile), relay.Relay)
        const host = new EdgeHost(new RemoteDesktopDiscoveryBackend(client), trustedProxy, customer, {}, new AgentExchangeFront(client), new HiveIssuerFront(new InternalApiGetClient(adminUrl, InternalApiLink.Credential(secretFile))), relay?.Relay, relayDiagnostics)
        return { Host: host, Port: port, Bind: bind, TrustedProxy: trustedProxy, CustomerApi: customer !== undefined, Relay: relay, Registry: registry }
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

    /** The image proxy (C3.5), when its port is set: verifies grants with the trust root's public key and asks admin per digest. */
    private static RegistryOf(env: NodeJS.ProcessEnv, client: InternalApiClient): ComposedRegistry | undefined
    {
        const E = EdgeComposition
        const raw = env[E.RegistryPortEnvVar]?.trim() ?? ''
        if (raw === '')
        {
            return undefined
        }
        const port = Number(raw)
        if (!Number.isInteger(port) || port < 1 || port > E.MaxPort)
        {
            throw new Error(E.BadRegistryPort)
        }
        const bind = env[E.RegistryBindEnvVar]?.trim() || E.DefaultBind
        if (isIP(bind) === 0)
        {
            throw new Error(E.BadRegistryBind)
        }
        const upstream = E.UpstreamOf(env[E.RegistryUpstreamEnvVar])
        const trustRoot = E.TrustRootOf(env[E.TrustRootEnvVar])
        return { Listener: new RegistryListener(new RegistryProxy(upstream, client, trustRoot, {}, new SystemProtocolClock())), Port: port, Bind: bind }
    }

    private static UpstreamOf(raw: string | undefined): URL
    {
        const E = EdgeComposition
        let url: URL
        try
        {
            url = new URL(raw?.trim() || E.DefaultUpstream)
        }
        catch
        {
            throw new Error(E.BadRegistryUpstream)
        }
        if (!E.HttpSchemes.has(url.protocol))
        {
            throw new Error(E.BadRegistryUpstream)
        }
        return url
    }

    /** The trust root's public key from its file: raw base64url (as the protocol writes it) or an SPKI PEM. No secret. */
    private static TrustRootOf(file: string | undefined): SigningPublicKey
    {
        const E = EdgeComposition
        const path = file?.trim() ?? ''
        if (path === '')
        {
            throw new Error(E.MissingTrustRoot)
        }
        try
        {
            const text = readFileSync(path, E.Utf8).trim()
            return text.startsWith(E.PemMarker) ? SigningPublicKey.FromPem(text) : SigningPublicKey.Parse(text)
        }
        catch
        {
            throw new Error(E.BadTrustRoot)
        }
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
