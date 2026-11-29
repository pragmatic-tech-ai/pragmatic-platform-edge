import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream'
import { RegistryGrantToken, type IProtocolClock, type SigningPublicKey } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { AuthorizeCache, type IRegistryAdmin } from './authorize-cache.js'
import { IndexChildrenCache } from './index-children-cache.js'
import { RegistryRefusedError, RegistryRequest, RegistryRequestKind } from './registry-request.js'
import { UpstreamRefusedError, UpstreamRegistry, UpstreamUnavailableError, type UpstreamManifest } from './upstream-registry.js'

export type { IRegistryAdmin } from './authorize-cache.js'

/** The two caches the proxy keeps; each defaults to a fresh one over the proxy's clock. */
export interface RegistryCaches
{
    Authorize?: AuthorizeCache
    Children?: IndexChildrenCache
}

/**
 * The edge's read-only OCI proxy (`registry.pragmatic-tech.ai`, C3.5): serves a hive the manifests and blobs of the
 * releases the platform admits it, by digest, from GHCR's public packages. It holds no secret: the hive's pull grant is
 * verified with the trust root's public key (Basic auth, user `hive-<hive id>`, the grant as the password, on every
 * request), the platform answers "may this hive pull this digest" (`AuthorizeCache`, 60 s), and GHCR is read with its
 * anonymous pull token kept in memory (`UpstreamRegistry`).
 *
 * A manifest digest is allowed when admin admits it, or when a manifest this hive was served within the hour names it
 * (`IndexChildrenCache`: the child manifests of an index, the config and layers of an image) and that manifest is still
 * allowed. A blob has no answer of its own, only the second route, so revoking a hive or withdrawing a release stops its
 * blobs along with its manifests. Blobs stream with back-pressure and nothing is cached on disk; a client that goes away
 * ends the upstream request. An upstream failure is `503` with `Retry-After`, never relayed or kept as an answer. The log
 * names the hive id, repository and digest, never a grant, a token or a header.
 */
export class RegistryProxy
{
    public static readonly Realm = 'registry.pragmatic-tech.ai'
    public static readonly UserPrefix = 'hive-'
    public static readonly IdleTimeoutMs = 5 * 60_000
    private static readonly ApiVersionHeader = 'docker-distribution-api-version'
    private static readonly ApiVersion = 'registry/2.0'
    private static readonly DigestHeader = 'docker-content-digest'
    private static readonly ContentTypeHeader = 'content-type'
    private static readonly ContentLengthHeader = 'content-length'
    private static readonly AuthenticateHeader = 'www-authenticate'
    private static readonly AllowHeader = 'allow'
    private static readonly RetryAfterHeader = 'retry-after'
    private static readonly CacheControlHeader = 'cache-control'
    private static readonly NoStore = 'no-store'
    private static readonly JsonType = 'application/json'
    private static readonly Challenge = 'Basic realm="' + RegistryProxy.Realm + '"'
    private static readonly BasicScheme = /^Basic\s+([A-Za-z0-9+/=_-]+)$/i
    private static readonly Base64 = 'base64'
    private static readonly Utf8 = 'utf8'
    private static readonly Sha256Prefix = 'sha256:'
    private static readonly Sha256 = 'sha256'
    private static readonly HexDigest = 'hex'
    private static readonly MaxChildren = 4096
    private static readonly MaxAncestry = 3
    private static readonly DigestPattern = /^sha256:[0-9a-f]{64}$/
    private static readonly EmptyObject = '{}'
    private static readonly StatusOk = 200
    private static readonly StatusUnauthorized = 401
    private static readonly StatusForbidden = 403
    private static readonly StatusNotFound = 404
    private static readonly StatusBadGateway = 502
    private static readonly StatusUnavailable = 503
    private static readonly CodeUnauthorized = 'UNAUTHORIZED'
    private static readonly CodeDenied = 'DENIED'
    private static readonly CodeManifestUnknown = 'MANIFEST_UNKNOWN'
    private static readonly CodeBlobUnknown = 'BLOB_UNKNOWN'
    private static readonly CodeUnavailable = 'UNAVAILABLE'
    private static readonly LogPrefix = '[registry] '
    private static readonly RefusedLine = ' refused '
    private static readonly ServedLine = ' served '
    private static readonly FailedLine = ' failed '
    private static readonly UnauthenticatedLine = 'unauthenticated request '
    private static readonly HiveToken = 'hive='
    private static readonly RepositoryToken = ' repository='
    private static readonly DigestToken = ' digest='
    private static readonly StatusToken = ' status='
    private static readonly ReasonToken = ' reason='
    private static readonly ErrorToken = ' error='
    private static readonly NotAdmitted = 'not-admitted'
    private static readonly UpstreamDown = 'upstream-unavailable'
    private static readonly UpstreamOdd = 'upstream-refused'
    private static readonly DigestMismatch = 'digest-mismatch'
    private static readonly Internal = 'internal'
    private static readonly MissingGrant = 'no-grant'
    private static readonly BadGrant = 'grant-refused'
    private static readonly WrongUser = 'user-mismatch'
    private static readonly FallbackRetrySeconds = 15

    private readonly upstream: UpstreamRegistry
    private readonly authorize: AuthorizeCache
    private readonly children: IndexChildrenCache

    public constructor(
        upstream: URL,
        admin: IRegistryAdmin,
        private readonly trustRoot: SigningPublicKey,
        caches: RegistryCaches,
        private readonly clock: IProtocolClock,
        private readonly log: (line: string) => void = line => console.error(line))
    {
        const now = (): number => clock.Now().getTime()
        this.upstream = new UpstreamRegistry(upstream, now)
        this.authorize = caches.Authorize ?? new AuthorizeCache(admin, now)
        this.children = caches.Children ?? new IndexChildrenCache(now)
    }

    public async Handle(req: IncomingMessage, res: ServerResponse): Promise<void>
    {
        const P = RegistryProxy
        let hiveId: string | undefined
        let repository = ''
        let digest = ''
        try
        {
            const request = RegistryRequest.Parse(req.method, req.url)
            hiveId = await this.Authenticate(req)
            repository = request.Name
            digest = request.Digest
            if (request.Kind === RegistryRequestKind.Base)
            {
                res.writeHead(P.StatusOk, { [P.ApiVersionHeader]: P.ApiVersion, [P.ContentTypeHeader]: P.JsonType, [P.ContentLengthHeader]: P.EmptyObject.length })
                res.end(request.Head ? undefined : P.EmptyObject)
                return
            }
            if (!await this.Allowed(hiveId, repository, digest, request.Kind === RegistryRequestKind.Manifest))
            {
                this.Record(hiveId, repository, digest, P.RefusedLine, P.StatusForbidden, P.NotAdmitted)
                throw new RegistryRefusedError(P.StatusForbidden, P.CodeDenied)
            }
            if (request.Kind === RegistryRequestKind.Manifest)
            {
                await this.ServeManifest(hiveId, request, req, res)
            }
            else
            {
                await this.ServeBlob(hiveId, request, req, res)
            }
        }
        catch (error)
        {
            this.Fail(res, error, hiveId, repository, digest)
        }
    }

    /** The hive id of a valid Basic credential: user `hive-<id>`, password a grant that names `<id>`. */
    private async Authenticate(req: IncomingMessage): Promise<string>
    {
        const P = RegistryProxy
        const match = P.BasicScheme.exec(req.headers.authorization ?? '')
        if (match === null)
        {
            this.Note(P.UnauthenticatedLine + P.MissingGrant)
            throw new RegistryRefusedError(P.StatusUnauthorized, P.CodeUnauthorized)
        }
        const decoded = Buffer.from(match[1] as string, P.Base64).toString(P.Utf8)
        const split = decoded.indexOf(':')
        const user = split < 0 ? decoded : decoded.slice(0, split)
        const password = split < 0 ? '' : decoded.slice(split + 1)
        let hiveId: string
        try
        {
            hiveId = (await RegistryGrantToken.Parse(password).Verify(this.trustRoot, this.clock)).HiveId
        }
        catch
        {
            this.Note(P.UnauthenticatedLine + P.BadGrant)
            throw new RegistryRefusedError(P.StatusUnauthorized, P.CodeUnauthorized)
        }
        if (user !== P.UserPrefix + hiveId)
        {
            this.Note(P.UnauthenticatedLine + P.WrongUser)
            throw new RegistryRefusedError(P.StatusUnauthorized, P.CodeUnauthorized)
        }
        return hiveId
    }

    /** Whether the hive may pull the digest: admin admits it (manifests only), or a manifest served to the hive names it and is itself allowed. */
    private async Allowed(hiveId: string, repository: string, digest: string, manifest: boolean): Promise<boolean>
    {
        return this.AllowedWithin(hiveId, repository, digest, manifest, RegistryProxy.MaxAncestry)
    }

    private async AllowedWithin(hiveId: string, repository: string, digest: string, direct: boolean, depth: number): Promise<boolean>
    {
        if (depth > 0)
        {
            for (const parent of this.children.ParentsOf(hiveId, repository, digest))
            {
                if (await this.AllowedWithin(hiveId, repository, parent, true, depth - 1))
                {
                    return true
                }
            }
        }
        return direct && await this.authorize.Allowed(hiveId, repository, digest)
    }

    private async ServeManifest(hiveId: string, request: RegistryRequest, req: IncomingMessage, res: ServerResponse): Promise<void>
    {
        const P = RegistryProxy
        const accept = typeof req.headers.accept === 'string' ? req.headers.accept : undefined
        const manifest = await this.upstream.Manifest(request.Name, request.Digest, accept, request.Head)
        if (!manifest.Found)
        {
            throw new RegistryRefusedError(P.StatusNotFound, P.CodeManifestUnknown)
        }
        if (!request.Head)
        {
            if (P.Sha256Prefix + createHash(P.Sha256).update(manifest.Body).digest(P.HexDigest) !== request.Digest)
            {
                this.Record(hiveId, request.Name, request.Digest, P.FailedLine, P.StatusBadGateway, P.DigestMismatch)
                throw new UpstreamRefusedError()
            }
            this.children.Record(hiveId, request.Name, request.Digest, RegistryProxy.ChildrenOf(manifest))
        }
        res.writeHead(P.StatusOk, { [P.ContentTypeHeader]: manifest.ContentType, [P.ContentLengthHeader]: request.Head ? manifest.Length : manifest.Body.length, [P.DigestHeader]: request.Digest })
        res.end(request.Head ? undefined : manifest.Body)
        this.Record(hiveId, request.Name, request.Digest, P.ServedLine, P.StatusOk, undefined)
    }

    private async ServeBlob(hiveId: string, request: RegistryRequest, req: IncomingMessage, res: ServerResponse): Promise<void>
    {
        const P = RegistryProxy
        const range = typeof req.headers.range === 'string' ? req.headers.range : undefined
        const blob = await this.upstream.Blob(request.Name, request.Digest, range, request.Head)
        if (!blob.Found)
        {
            throw new RegistryRefusedError(P.StatusNotFound, P.CodeBlobUnknown)
        }
        res.socket?.setTimeout(P.IdleTimeoutMs)
        res.socket?.once('timeout', () => res.destroy())
        res.on('close', () =>
        {
            if (!res.writableFinished)
            {
                blob.Abort()
            }
        })
        res.writeHead(blob.Status, { ...blob.Headers, [P.DigestHeader]: request.Digest })
        this.Record(hiveId, request.Name, request.Digest, P.ServedLine, blob.Status, undefined)
        if (blob.Body === undefined)
        {
            res.end()
            return
        }
        await new Promise<void>(resolve =>
        {
            pipeline(blob.Body as NodeJS.ReadableStream, res, () => resolve())
        })
    }

    /** The digests a manifest names: an index's child manifests, or an image manifest's config and layers. */
    private static ChildrenOf(manifest: UpstreamManifest): string[]
    {
        let parsed: { manifests?: unknown, config?: unknown, layers?: unknown }
        try
        {
            parsed = JSON.parse(manifest.Body.toString(RegistryProxy.Utf8)) as typeof parsed
        }
        catch
        {
            return []
        }
        const found: string[] = []
        const take = (entry: unknown): void =>
        {
            const digest = (entry as { digest?: unknown } | null)?.digest
            if (typeof digest === 'string' && RegistryProxy.DigestPattern.test(digest) && found.length < RegistryProxy.MaxChildren)
            {
                found.push(digest)
            }
        }
        for (const list of [parsed?.manifests, parsed?.layers])
        {
            if (Array.isArray(list))
            {
                list.forEach(take)
            }
        }
        take(parsed?.config)
        return found
    }

    private Fail(res: ServerResponse, error: unknown, hiveId: string | undefined, repository: string, digest: string): void
    {
        const P = RegistryProxy
        let status = P.StatusUnavailable
        let code = P.CodeUnavailable
        const headers: Record<string, string | number> = { [P.CacheControlHeader]: P.NoStore }
        if (error instanceof RegistryRefusedError)
        {
            status = error.Status
            code = error.Code
            if (status === P.StatusUnauthorized)
            {
                headers[P.AuthenticateHeader] = P.Challenge
            }
            if (error.Allow !== undefined)
            {
                headers[P.AllowHeader] = error.Allow
            }
        }
        else if (error instanceof UpstreamRefusedError)
        {
            status = P.StatusBadGateway
            this.Record(hiveId, repository, digest, P.FailedLine, status, P.UpstreamOdd)
        }
        else
        {
            headers[P.RetryAfterHeader] = error instanceof UpstreamUnavailableError ? error.RetryAfterSeconds : P.FallbackRetrySeconds
            this.Record(hiveId, repository, digest, P.FailedLine, status, error instanceof UpstreamUnavailableError ? P.UpstreamDown : P.Internal + P.ErrorToken + (error instanceof Error ? error.name : P.Internal))
        }
        if (res.headersSent)
        {
            res.destroy()
            return
        }
        const body = JSON.stringify({ errors: [{ code, message: code }] })
        headers[P.ContentTypeHeader] = P.JsonType
        headers[P.ContentLengthHeader] = Buffer.byteLength(body)
        res.writeHead(status, headers)
        res.end(body)
    }

    private Record(hiveId: string | undefined, repository: string, digest: string, verb: string, status: number, reason: string | undefined): void
    {
        const P = RegistryProxy
        this.Note(P.HiveToken + (hiveId ?? '') + verb + P.RepositoryToken.trim() + repository + P.DigestToken + digest + P.StatusToken + String(status) + (reason === undefined ? '' : P.ReasonToken + reason))
    }

    private Note(line: string): void
    {
        this.log(RegistryProxy.LogPrefix + line)
    }
}
