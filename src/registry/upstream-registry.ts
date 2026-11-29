import { Readable } from 'node:stream'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'

/** The upstream registry cannot serve right now (down, rate-limited, timed out, or answered something unusable): try again later. */
export class UpstreamUnavailableError extends Error
{
    private static readonly ErrorName = 'UpstreamUnavailableError'
    private static readonly MessageText = 'the upstream registry is unavailable'

    public constructor(public readonly RetryAfterSeconds: number)
    {
        super(UpstreamUnavailableError.MessageText)
        this.name = UpstreamUnavailableError.ErrorName
    }
}

/** The upstream registry answered something this proxy will not relay (an unexpected status, a manifest too large). */
export class UpstreamRefusedError extends Error
{
    private static readonly ErrorName = 'UpstreamRefusedError'
    private static readonly MessageText = 'the upstream registry answered unexpectedly'

    public constructor()
    {
        super(UpstreamRefusedError.MessageText)
        this.name = UpstreamRefusedError.ErrorName
    }
}

/** A manifest from upstream: its bytes (bounded) and its content type; `Found` false when upstream has none. */
export interface UpstreamManifest
{
    Found: boolean
    ContentType: string
    Body: Buffer
    Length: number
}

/** A blob from upstream: its headers and a stream of its bytes (none for HEAD); `Abort` ends the upstream request. */
export interface UpstreamBlob
{
    Found: boolean
    Status: number
    Headers: Record<string, string>
    Body: Readable | undefined
    Abort(): void
}

interface AnonymousToken
{
    Token: string
    Until: number
}

/**
 * GHCR as the proxy reads it (the release packages are public): the registry's anonymous pull token per repository,
 * kept in memory until shortly before it expires (never written, logged or relayed), and manifests and blobs by digest
 * fetched with it. A blob is streamed, redirect followed (the token is not sent to the storage host), and its upstream
 * request ends when `Abort` is called. Rate limits, outages, timeouts and 5xx answers are `UpstreamUnavailableError`
 * with the seconds to wait; nothing of an upstream error answer is kept or relayed.
 */
export class UpstreamRegistry
{
    public static readonly MaxManifestBytes = 4 * 1024 * 1024
    public static readonly HeaderTimeoutMs = 15_000
    public static readonly DefaultRetrySeconds = 15
    public static readonly MaxRetrySeconds = 120
    private static readonly DefaultTokenSeconds = 300
    private static readonly TokenMarginSeconds = 30
    private static readonly MinTokenSeconds = 60
    private static readonly MillisPerSecond = 1000
    private static readonly TokenPath = '/token'
    private static readonly ServiceParam = 'service'
    private static readonly ScopeParam = 'scope'
    private static readonly ScopePrefix = 'repository:'
    private static readonly ScopeSuffix = ':pull'
    private static readonly MethodGet = 'GET'
    private static readonly MethodHead = 'HEAD'
    private static readonly AuthorizationHeader = 'authorization'
    private static readonly BearerPrefix = 'Bearer '
    private static readonly AcceptHeader = 'accept'
    private static readonly RangeHeader = 'range'
    private static readonly EncodingHeader = 'accept-encoding'
    private static readonly Identity = 'identity'
    private static readonly RetryAfterHeader = 'retry-after'
    private static readonly ContentTypeHeader = 'content-type'
    private static readonly DefaultContentType = 'application/octet-stream'
    private static readonly BlobHeaders: readonly string[] = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'docker-content-digest']
    private static readonly StatusOk = 200
    private static readonly StatusPartial = 206
    private static readonly StatusNotFound = 404
    private static readonly StatusUnauthorized = 401
    private static readonly StatusRequestTimeout = 408
    private static readonly StatusTooMany = 429
    private static readonly StatusServerError = 500

    private readonly tokens = new Map<string, AnonymousToken>()
    private readonly fetching = new Map<string, Promise<string>>()

    public constructor(private readonly base: URL, private readonly now: () => number, private readonly fetcher: typeof fetch = fetch)
    {
    }

    /** A manifest by digest (HEAD: its type and length only). */
    public async Manifest(repository: string, digest: string, accept: string | undefined, head: boolean): Promise<UpstreamManifest>
    {
        const U = UpstreamRegistry
        const headers: Record<string, string> = accept === undefined ? {} : { [U.AcceptHeader]: accept }
        const call = await this.Call(repository, '/v2/' + repository + '/manifests/' + digest, headers, head)
        try
        {
            if (call.Response.status === U.StatusNotFound)
            {
                return { Found: false, ContentType: U.DefaultContentType, Body: Buffer.alloc(0), Length: 0 }
            }
            const contentType = call.Response.headers.get(U.ContentTypeHeader) ?? U.DefaultContentType
            if (head)
            {
                return { Found: true, ContentType: contentType, Body: Buffer.alloc(0), Length: Number(call.Response.headers.get('content-length') ?? 0) }
            }
            const body = await UpstreamRegistry.ReadBounded(call.Response, U.MaxManifestBytes)
            return { Found: true, ContentType: contentType, Body: body, Length: body.length }
        }
        finally
        {
            call.Settle()
        }
    }

    /** A blob by digest, streamed; `range` is the client's Range header. */
    public async Blob(repository: string, digest: string, range: string | undefined, head: boolean): Promise<UpstreamBlob>
    {
        const U = UpstreamRegistry
        const headers: Record<string, string> = range === undefined ? {} : { [U.RangeHeader]: range }
        const call = await this.Call(repository, '/v2/' + repository + '/blobs/' + digest, headers, head)
        if (call.Response.status === U.StatusNotFound)
        {
            call.Response.body?.cancel().catch(() => undefined)
            call.Settle()
            return { Found: false, Status: U.StatusNotFound, Headers: {}, Body: undefined, Abort: () => undefined }
        }
        const out: Record<string, string> = {}
        for (const name of U.BlobHeaders)
        {
            const value = call.Response.headers.get(name)
            if (value !== null)
            {
                out[name] = value
            }
        }
        const stream = head || call.Response.body === null ? undefined : Readable.fromWeb(call.Response.body as unknown as WebReadableStream<Uint8Array>)
        if (stream === undefined)
        {
            call.Settle()
        }
        else
        {
            stream.once('close', () => call.Settle())
        }
        return { Found: true, Status: call.Response.status, Headers: out, Body: stream, Abort: () => call.Abort() }
    }

    /** One upstream GET or HEAD with the anonymous token; a 401 gets a fresh token and one more try. */
    private async Call(repository: string, path: string, headers: Record<string, string>, head: boolean): Promise<UpstreamCall>
    {
        const U = UpstreamRegistry
        for (let attempt = 0; attempt < 2; attempt++)
        {
            const token = await this.Token(repository, attempt > 0)
            const call = this.Send(path, { ...headers, [U.AuthorizationHeader]: U.BearerPrefix + token, [U.EncodingHeader]: U.Identity }, head)
            const response = await call.Started
            if (response.status === U.StatusUnauthorized && attempt === 0)
            {
                response.body?.cancel().catch(() => undefined)
                call.Settle()
                this.tokens.delete(repository)
                continue
            }
            if (response.status === U.StatusOk || response.status === U.StatusPartial || response.status === U.StatusNotFound)
            {
                return call.With(response)
            }
            const retry = UpstreamRegistry.RetryAfter(response)
            response.body?.cancel().catch(() => undefined)
            call.Settle()
            if (response.status === U.StatusTooMany || response.status === U.StatusRequestTimeout || response.status >= U.StatusServerError)
            {
                throw new UpstreamUnavailableError(retry)
            }
            throw new UpstreamRefusedError()
        }
        throw new UpstreamRefusedError()
    }

    private Send(path: string, headers: Record<string, string>, head: boolean): UpstreamCall
    {
        const U = UpstreamRegistry
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), U.HeaderTimeoutMs)
        const started = this.fetcher(new URL(path, this.base), { method: head ? U.MethodHead : U.MethodGet, headers, signal: controller.signal, redirect: 'follow' })
            .catch(() => { throw new UpstreamUnavailableError(U.DefaultRetrySeconds) })
            .finally(() => clearTimeout(timer))
        return new UpstreamCall(controller, started)
    }

    private async Token(repository: string, refresh: boolean): Promise<string>
    {
        const known = this.tokens.get(repository)
        if (!refresh && known !== undefined && known.Until > this.now())
        {
            return known.Token
        }
        const pending = this.fetching.get(repository)
        if (pending !== undefined)
        {
            return pending
        }
        const fetching = this.FetchToken(repository).finally(() => this.fetching.delete(repository))
        this.fetching.set(repository, fetching)
        return fetching
    }

    private async FetchToken(repository: string): Promise<string>
    {
        const U = UpstreamRegistry
        const url = new URL(U.TokenPath, this.base)
        url.searchParams.set(U.ServiceParam, this.base.hostname)
        url.searchParams.set(U.ScopeParam, U.ScopePrefix + repository + U.ScopeSuffix)
        let body: { token?: unknown, access_token?: unknown, expires_in?: unknown }
        try
        {
            const response = await this.fetcher(url, { method: U.MethodGet, signal: AbortSignal.timeout(U.HeaderTimeoutMs) })
            if (response.status !== U.StatusOk)
            {
                response.body?.cancel().catch(() => undefined)
                throw new UpstreamUnavailableError(UpstreamRegistry.RetryAfter(response))
            }
            body = await response.json() as typeof body
        }
        catch (error)
        {
            throw error instanceof UpstreamUnavailableError ? error : new UpstreamUnavailableError(U.DefaultRetrySeconds)
        }
        const token = typeof body.token === 'string' ? body.token : body.access_token
        if (typeof token !== 'string' || token === '')
        {
            throw new UpstreamUnavailableError(U.DefaultRetrySeconds)
        }
        const seconds = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : U.DefaultTokenSeconds
        const usable = Math.max(U.MinTokenSeconds, seconds) - U.TokenMarginSeconds
        this.tokens.set(repository, { Token: token, Until: this.now() + usable * U.MillisPerSecond })
        return token
    }

    private static RetryAfter(response: Response): number
    {
        const U = UpstreamRegistry
        const seconds = Number(response.headers.get(U.RetryAfterHeader))
        return Number.isInteger(seconds) && seconds > 0 ? Math.min(seconds, U.MaxRetrySeconds) : U.DefaultRetrySeconds
    }

    private static async ReadBounded(response: Response, limit: number): Promise<Buffer>
    {
        const reader = response.body?.getReader()
        if (reader === undefined)
        {
            return Buffer.alloc(0)
        }
        const chunks: Buffer[] = []
        let size = 0
        try
        {
            for (;;)
            {
                const { done, value } = await reader.read()
                if (done)
                {
                    break
                }
                size += value.length
                if (size > limit)
                {
                    await reader.cancel()
                    throw new UpstreamRefusedError()
                }
                chunks.push(Buffer.from(value))
            }
        }
        catch (error)
        {
            if (error instanceof UpstreamRefusedError)
            {
                throw error
            }
            throw new UpstreamUnavailableError(UpstreamRegistry.DefaultRetrySeconds)
        }
        return Buffer.concat(chunks)
    }
}

/** One in-flight upstream request: its start, its abort, and the response once it has headers. */
class UpstreamCall
{
    public Response!: Response
    private settled = false

    public constructor(private readonly controller: AbortController, public readonly Started: Promise<Response>)
    {
    }

    public With(response: Response): this
    {
        this.Response = response
        return this
    }

    /** The request is over (its body read or abandoned): nothing is left to abort. */
    public Settle(): void
    {
        this.settled = true
    }

    public Abort(): void
    {
        if (!this.settled)
        {
            this.controller.abort()
        }
    }
}
