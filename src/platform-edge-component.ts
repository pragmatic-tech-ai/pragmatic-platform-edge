import { SettingType, type ComponentDescriptor, ComponentDeclarations, type ComponentDeclaration } from '@pragmatic-tech-ai/pragmatic-component'

/**
 * The component descriptor of the platform edge image (ControlPlaneServer in the edge role): what `EdgeComposition.Compose`
 * reads. The keyless public process: agent channel and desktop discovery, answered by admin over its internal API.
 */
export class PlatformEdgeComponent
{
    public static readonly Name = 'pragmatic-platform-edge'
    /** The descriptor version: this application's package version (the release test pins it to package.json). */
    public static readonly Version = '0.1.10'

    private static readonly Declaration: ComponentDeclaration = {
        name: PlatformEdgeComponent.Name,
        version: PlatformEdgeComponent.Version,
        options: [
            {
                name: 'core',
                description: 'The public agent channel and the internal API of admin it relays to.',
                settings: [
                    { name: 'agentChannelPort', type: SettingType.Integer, source: 'PRAGMATIC_AGENT_CHANNEL_PORT', default: 7100, description: 'Port of the public agent channel (the image sets 7100).' },
                    { name: 'agentChannelBind', type: SettingType.String, source: 'PRAGMATIC_AGENT_CHANNEL_BIND', default: '0.0.0.0', description: 'Address of the public agent channel (an IP address).' },
                    { name: 'adminUrl', type: SettingType.Url, source: 'PRAGMATIC_EDGE_ADMIN_URL', required: true, description: 'The http(s) URL of the internal API of admin.' },
                    { name: 'internalApiSecret', type: SettingType.String, source: 'PRAGMATIC_INTERNAL_API_SECRET_FILE', required: true, secret: true, description: 'The shared secret for the internal API of admin (a mounted secret file).' },
                    { name: 'trustedProxy', type: SettingType.Boolean, source: 'PRAGMATIC_EDGE_TRUSTED_PROXY', default: false, description: 'Whether the edge sits behind a trusted proxy (x-forwarded-for is then the client).' },
                ],
            },
            {
                name: 'customerApi',
                description: 'The customer API relay: /api/customer/v1/<operation> on the public listener, relayed to the internal customer API of admin with the customer\'s own central-login token, which admin verifies. Without it the prefix answers 404.',
                settings: [
                    { name: 'secretFile', type: SettingType.String, source: 'PRAGMATIC_EDGE_CUSTOMER_API_SECRET_FILE', required: true, secret: true, description: 'The shared secret of the edge to admin customer API link (a mounted secret file, at least 32 bytes; the same secret as admin\'s PRAGMATIC_ADMIN_CUSTOMER_API_SECRET_FILE).' },
                ],
            },
            {
                name: 'relay',
                description: 'The TLS-passthrough relay for hive subdomains: an SNI listener (Caddy\'s layer-4 route hands `*.hives.pragmatic-tech.ai` to it) and the agents\' tunnel endpoint on the public listener, `/agent/v2/tunnel`, admitted by the platform admin console. Reads only the ClientHello SNI and holds no key. Without it the tunnel path answers 404.',
                settings: [
                    { name: 'relayPort', type: SettingType.Integer, source: 'PRAGMATIC_EDGE_RELAY_PORT', required: true, description: 'Port of the SNI relay listener (7443 behind the frontdoor\'s Caddy).' },
                    { name: 'relayBind', type: SettingType.String, source: 'PRAGMATIC_EDGE_RELAY_BIND', default: '0.0.0.0', description: 'Address of the SNI relay listener (an IP address).' },
                ],
            },
            {
                name: 'registry',
                description: 'The read-only image proxy for registry.pragmatic-tech.ai (C3.5): hives pull release images by digest through it. It verifies each hive\'s pull grant with the trust root public key, asks admin which digests the hive may pull, and reads the upstream registry\'s public packages anonymously. It holds no secret. Without it the image proxy is off.',
                settings: [
                    { name: 'registryPort', type: SettingType.Integer, source: 'PRAGMATIC_EDGE_REGISTRY_PORT', required: true, description: 'Port of the image proxy listener (7110 behind the frontdoor\'s Caddy).' },
                    { name: 'registryBind', type: SettingType.String, source: 'PRAGMATIC_EDGE_REGISTRY_BIND', default: '0.0.0.0', description: 'Address of the image proxy listener (an IP address).' },
                    { name: 'trustRootFile', type: SettingType.String, source: 'PRAGMATIC_EDGE_TRUST_ROOT_FILE', required: true, description: 'A file holding the platform trust root PUBLIC key (raw base64url or an SPKI PEM; not a secret) that hive pull grants are verified with.' },
                    { name: 'upstream', type: SettingType.Url, source: 'PRAGMATIC_EDGE_REGISTRY_UPSTREAM', default: 'https://ghcr.io', description: 'The http(s) URL of the upstream registry whose public packages the proxy reads.' },
                ],
            },
        ],
        roles: [],
        postgres: false,
        ports: [{ name: 'agent-channel', number: 7100 }],
        health: { port: 'agent-channel', path: '/healthz' },
    }

    public static Descriptor(): ComponentDescriptor
    {
        return ComponentDeclarations.Build(PlatformEdgeComponent.Declaration)
    }
}
