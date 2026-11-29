import type { IncomingMessage, ServerResponse } from 'node:http'
import { InternalApiUnavailableError, PlaneHttp, type InternalApiRelayReply } from '@pragmatic-tech-ai/pragmatic-platform-link'
import { AgentExchangeRateLimit } from './agent-exchange-front.js'

/** What the front relays to: the platform admin console's internal listener (GET, under the internal bearer). */
export interface IHiveIssuerRelay
{
    Get(path: string, maxReplyBytes: number): Promise<InternalApiRelayReply>
}

/** One cached answer of admin: the body it gave and when the edge took it. */
class CachedIssuerDocument
{
    public constructor(public readonly Body: Buffer, public readonly TakenAt: number)
    {
    }
}

/**
 * The edge's public face of a Hosted hive's service-account issuer (workload identity): a cloud's STS reads
 * `GET /hives/<label>/sa/.well-known/openid-configuration` and `GET /hives/<label>/sa/keys` to trust the tokens its
 * cluster projects. Each is relayed to the console's internal `GET /internal/v1/hives/<label>/sa/...` under the
 * internal bearer. The edge keeps no key: it caches the console's 200 answers for five minutes (`Cache-Control:
 * public, max-age=300`), serves the last one again when the console cannot be reached, and answers 404 for a label the
 * console does not know (never cached, so a hive's first report is served at once). A label is one DNS label, checked
 * before anything is relayed; another method is 405. Each request first spends its client address's budget.
 */
export class HiveIssuerFront
{
    public static readonly CacheTtlMs = 5 * 60 * 1000
    public static readonly MaxCachedDocuments = 4096
    private static readonly PublicPattern = /^\/hives\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\/sa\/(\.well-known\/openid-configuration|keys)$/
    private static readonly DiscoverySegment = '.well-known/openid-configuration'
    private static readonly InternalDiscoveryName = 'openid-configuration'
    private static readonly InternalPrefix = '/internal/v1/hives/'
    private static readonly InternalMiddle = '/sa/'
    private static readonly QuerySeparator = '?'
    private static readonly AllowHeader = 'Allow'
    private static readonly CacheControlHeader = 'Cache-Control'
    private static readonly ContentTypeHeader = 'Content-Type'
    private static readonly RetryAfterHeader = 'Retry-After'
    private static readonly NoStore = 'no-store'
    private static readonly PublicCache = 'public, max-age=300'
    private static readonly StatusOk = 200
    private static readonly StatusNotFound = 404
    private static readonly StatusUnauthorized = 401
    private static readonly StatusMethodNotAllowed = 405
    private static readonly StatusUnavailable = 503
    private static readonly MaxReplyBytes = 64 * 1024
    private static readonly UnavailableBody = { error: 'unavailable' }
    private static readonly MethodNotAllowedBody = { error: 'method not allowed' }
    private static readonly FallbackErrorName = 'Error'
    private static readonly LogPrefix = '[hive-issuer]'
    private static readonly LinkRefusedMessage = 'the console refused the internal-API link bearer (secret files differ?)'
    private static readonly JsonType = 'application/json; charset=utf-8'

    private readonly cache = new Map<string, CachedIssuerDocument>()

    public constructor(
        private readonly admin: IHiveIssuerRelay,
        private readonly limit: AgentExchangeRateLimit = new AgentExchangeRateLimit(),
        private readonly now: () => number = () => Date.now(),
        private readonly log: (line: string) => void = line => console.error(line))
    {
    }

    /** Whether the request is a hive issuer path (and so the front's to answer, a malformed label included). */
    public static Owns(url: string): boolean
    {
        return HiveIssuerFront.PathOf(url).startsWith('/hives/')
    }

    /** Answers a hive issuer request; never throws. */
    public async Handle(req: IncomingMessage, res: ServerResponse, clientAddress: string): Promise<void>
    {
        const H = HiveIssuerFront
        req.resume()
        const budget = this.limit.HitAddress(clientAddress)
        if (!budget.Allowed)
        {
            res.setHeader(H.RetryAfterHeader, String(budget.RetryAfterSeconds()))
            H.Refuse(res, H.StatusUnavailable, H.UnavailableBody)
            return
        }
        if (req.method !== PlaneHttp.MethodGet)
        {
            res.setHeader(H.AllowHeader, PlaneHttp.MethodGet)
            H.Refuse(res, H.StatusMethodNotAllowed, H.MethodNotAllowedBody)
            return
        }
        const matched = H.PublicPattern.exec(H.PathOf(req.url ?? ''))
        if (matched === null)
        {
            res.setHeader(H.CacheControlHeader, H.NoStore)
            PlaneHttp.WriteNotFound(res)
            return
        }
        const label = matched[1] as string
        const internalName = matched[2] === H.DiscoverySegment ? H.InternalDiscoveryName : matched[2] as string
        await this.Serve(res, H.InternalPrefix + label + H.InternalMiddle + internalName)
    }

    private async Serve(res: ServerResponse, internalPath: string): Promise<void>
    {
        const H = HiveIssuerFront
        const cached = this.cache.get(internalPath)
        if (cached !== undefined && this.now() - cached.TakenAt < H.CacheTtlMs)
        {
            H.Answer(res, cached.Body)
            return
        }
        let reply: InternalApiRelayReply
        try
        {
            reply = await this.admin.Get(internalPath, H.MaxReplyBytes)
        }
        catch (error)
        {
            if (!(error instanceof InternalApiUnavailableError))
            {
                this.log(H.LogPrefix + ' ' + (error instanceof Error ? error.name : H.FallbackErrorName))
            }
            this.AnswerStaleOrUnavailable(res, cached)
            return
        }
        if (reply.Status === H.StatusOk)
        {
            this.Remember(internalPath, reply.Body)
            H.Answer(res, reply.Body)
            return
        }
        if (reply.Status === H.StatusNotFound)
        {
            this.cache.delete(internalPath)
            res.setHeader(H.CacheControlHeader, H.NoStore)
            PlaneHttp.WriteNotFound(res)
            return
        }
        if (reply.Status === H.StatusUnauthorized)
        {
            this.log(H.LogPrefix + ' ' + H.LinkRefusedMessage)
        }
        this.AnswerStaleOrUnavailable(res, cached)
    }

    /** The console could not answer: the last good document (public keys change rarely) or 503. */
    private AnswerStaleOrUnavailable(res: ServerResponse, cached: CachedIssuerDocument | undefined): void
    {
        const H = HiveIssuerFront
        if (cached !== undefined)
        {
            H.Answer(res, cached.Body)
            return
        }
        H.Refuse(res, H.StatusUnavailable, H.UnavailableBody)
    }

    private Remember(internalPath: string, body: Buffer): void
    {
        const H = HiveIssuerFront
        if (!this.cache.has(internalPath) && this.cache.size >= H.MaxCachedDocuments)
        {
            const oldest = this.cache.keys().next().value
            if (oldest !== undefined)
            {
                this.cache.delete(oldest)
            }
        }
        this.cache.set(internalPath, new CachedIssuerDocument(body, this.now()))
    }

    private static Answer(res: ServerResponse, body: Buffer): void
    {
        const H = HiveIssuerFront
        res.writeHead(H.StatusOk, { [H.ContentTypeHeader]: H.JsonType, [H.CacheControlHeader]: H.PublicCache })
        res.end(body)
    }

    private static Refuse(res: ServerResponse, status: number, body: unknown): void
    {
        res.setHeader(HiveIssuerFront.CacheControlHeader, HiveIssuerFront.NoStore)
        PlaneHttp.WriteJson(res, status, body)
    }

    private static PathOf(url: string): string
    {
        return url.split(HiveIssuerFront.QuerySeparator)[0] as string
    }
}
