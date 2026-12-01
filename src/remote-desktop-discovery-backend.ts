import { type DiscoveryReply, type IDesktopDiscoveryBackend, type InternalApiClient, InternalApiRoutes } from '@pragmatic-tech-ai/pragmatic-platform-link'

/** The edge's desktop discovery: matching runs on admin (the fingerprint keys are sealed under its master key).
 *  Admin unreachable or malformed = 503 `unavailable`. */
export class RemoteDesktopDiscoveryBackend implements IDesktopDiscoveryBackend
{
    /** The one body the edge answers when admin can't. */
    public static readonly UnavailableBody = { error: 'unavailable' }
    public static readonly UnavailableStatus = 503
    private static readonly UnavailableReply: DiscoveryReply = { Status: RemoteDesktopDiscoveryBackend.UnavailableStatus, Body: RemoteDesktopDiscoveryBackend.UnavailableBody }
    private static readonly EmailField = 'email'

    public constructor(private readonly client: InternalApiClient)
    {
    }

    public async Discover(email: string): Promise<DiscoveryReply>
    {
        try
        {
            const reply = await this.client.Post<DiscoveryReply>(InternalApiRoutes.Discover, { [RemoteDesktopDiscoveryBackend.EmailField]: email })
            return RemoteDesktopDiscoveryBackend.IsReply(reply) ? reply : RemoteDesktopDiscoveryBackend.UnavailableReply
        }
        catch
        {
            return RemoteDesktopDiscoveryBackend.UnavailableReply
        }
    }

    public static IsReply(reply: unknown): reply is DiscoveryReply
    {
        const status = (reply as { Status?: unknown } | null)?.Status
        return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
    }
}
