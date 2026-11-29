import { createHash } from 'node:crypto'
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { EnvelopeSigner, MessageKind, Participant, RegistryGrant, RegistryGrantToken } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { FakeClock, FakePlatform } from '@pragmatic-tech-ai/pragmatic-hive-protocol/testing'
import { AuthorizeCache } from '../authorize-cache.js'
import { IndexChildrenCache } from '../index-children-cache.js'
import { RegistryListener } from '../registry-listener.js'
import { RegistryProxy, type IRegistryAdmin } from '../registry-proxy.js'

/** One manifest the fake upstream serves. */
export class FakeManifest
{
    public readonly Digest: string

    public constructor(public readonly ContentType: string, public readonly Body: Buffer)
    {
        this.Digest = 'sha256:' + createHash('sha256').update(Body).digest('hex')
    }

    public static Image(config: string, layers: readonly string[]): FakeManifest
    {
        return new FakeManifest(RegistryWorld.ImageType, Buffer.from(JSON.stringify({
            schemaVersion: 2, mediaType: RegistryWorld.ImageType,
            config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: config, size: 2 },
            layers: layers.map(digest => ({ mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest, size: 3 })),
        })))
    }

    public static Index(children: readonly string[]): FakeManifest
    {
        return new FakeManifest(RegistryWorld.IndexType, Buffer.from(JSON.stringify({
            schemaVersion: 2, mediaType: RegistryWorld.IndexType,
            manifests: children.map(digest => ({ mediaType: RegistryWorld.ImageType, digest, size: 5, platform: { architecture: 'amd64', os: 'linux' } })),
        })))
    }
}

/** GHCR as the edge sees it, in memory: the anonymous token endpoint, manifests and blobs by digest, and ways to fail. */
export class FakeUpstream
{
    public readonly Manifests = new Map<string, FakeManifest>()
    public readonly Blobs = new Map<string, Buffer>()
    /** Digest -> size of a blob generated on demand (never held in memory), written as fast as the client drains it. */
    public readonly Streams = new Map<string, number>()
    public readonly Requests: Array<{ Method: string, Path: string, Authorization: string | undefined, Accept: string | undefined }> = []
    public readonly Tokens: string[] = []
    public Mode: 'ok' | 'down' | 'rate-limited' = 'ok'
    public RetryAfter = '7'
    public Produced = 0
    public StreamClosed: Promise<void> = Promise.resolve()
    public Redirect = false
    private server: Server | undefined
    private markClosed: () => void = () => undefined
    private readonly sockets = new Set<import('node:net').Socket>()

    public get Url(): URL
    {
        return new URL('http://127.0.0.1:' + String((this.server?.address() as AddressInfo).port))
    }

    public Serve(manifest: FakeManifest): FakeManifest
    {
        this.Manifests.set(manifest.Digest, manifest)
        return manifest
    }

    public async Listen(): Promise<void>
    {
        this.server = createServer((req, res) => this.Handle(req, res))
        this.server.on('connection', socket =>
        {
            this.sockets.add(socket)
            socket.on('close', () => this.sockets.delete(socket))
        })
        await new Promise<void>(resolve => this.server?.listen(0, '127.0.0.1', resolve))
    }

    public async Close(): Promise<void>
    {
        for (const socket of this.sockets)
        {
            socket.destroy()
        }
        await new Promise<void>(resolve => this.server?.close(() => resolve()))
    }

    private Handle(req: IncomingMessage, res: ServerResponse): void
    {
        const url = new URL(req.url ?? '/', 'http://upstream')
        if (this.Mode === 'down')
        {
            req.socket.destroy()
            return
        }
        if (url.pathname === '/token')
        {
            const token = 'anon-token-' + String(this.Tokens.length + 1)
            this.Tokens.push(token)
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ token, expires_in: 300 }))
            return
        }
        this.Requests.push({ Method: req.method ?? '', Path: url.pathname, Authorization: req.headers.authorization, Accept: req.headers.accept })
        if (!url.pathname.startsWith('/blobs-cdn/') && !(req.headers.authorization ?? '').startsWith('Bearer anon-token-'))
        {
            res.writeHead(401, { 'www-authenticate': 'Bearer realm="x"' }).end()
            return
        }
        if (this.Mode === 'rate-limited')
        {
            res.writeHead(429, { 'retry-after': this.RetryAfter }).end('slow down')
            return
        }
        const manifest = /^\/v2\/([^/]+\/[^/]+)\/manifests\/(.+)$/.exec(url.pathname)
        if (manifest !== null)
        {
            const found = this.Manifests.get(manifest[2] as string)
            if (found === undefined)
            {
                res.writeHead(404, { 'content-type': 'application/json' }).end('{"errors":[{"code":"MANIFEST_UNKNOWN"}]}')
                return
            }
            res.writeHead(200, { 'content-type': found.ContentType, 'content-length': found.Body.length, 'docker-content-digest': found.Digest })
            res.end(req.method === 'HEAD' ? undefined : found.Body)
            return
        }
        const blob = /^\/v2\/([^/]+\/[^/]+)\/blobs\/(.+)$/.exec(url.pathname)
        if (blob !== null)
        {
            if (this.Redirect)
            {
                res.writeHead(307, { location: 'http://localhost:' + String((this.server?.address() as AddressInfo).port) + '/blobs-cdn/' + (blob[2] as string) }).end()
                return
            }
            this.Blob(req, res, blob[2] as string)
            return
        }
        if (url.pathname.startsWith('/blobs-cdn/'))
        {
            this.Blob(req, res, url.pathname.slice('/blobs-cdn/'.length))
            return
        }
        res.writeHead(404).end()
    }

    private Blob(req: IncomingMessage, res: ServerResponse, digest: string): void
    {
        const small = this.Blobs.get(digest)
        if (small !== undefined)
        {
            res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': small.length })
            res.end(req.method === 'HEAD' ? undefined : small)
            return
        }
        const total = this.Streams.get(digest)
        if (total === undefined)
        {
            res.writeHead(404).end()
            return
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': total })
        this.StreamClosed = new Promise<void>(resolve => { this.markClosed = resolve })
        res.on('close', () => this.markClosed())
        const chunk = Buffer.alloc(64 * 1024, 7)
        let sent = 0
        const pump = (): void =>
        {
            while (sent < total && !res.destroyed)
            {
                const ok = res.write(chunk)
                sent += chunk.length
                this.Produced += chunk.length
                if (!ok)
                {
                    res.once('drain', pump)
                    return
                }
            }
            res.end()
        }
        pump()
    }
}

/** The platform admin's authorize answer, in memory. */
export class FakeAdmin implements IRegistryAdmin
{
    public readonly Calls: Array<{ Path: string, Body: { HiveId: string, Repository: string, Digest: string } }> = []
    public readonly Allowed = new Set<string>()
    public Unreachable = false

    public static Key(hiveId: string, repository: string, digest: string): string
    {
        return hiveId + '|' + repository + '|' + digest
    }

    public Allow(hiveId: string, repository: string, digest: string): void
    {
        this.Allowed.add(FakeAdmin.Key(hiveId, repository, digest))
    }

    public Revoke(hiveId: string, repository: string, digest: string): void
    {
        this.Allowed.delete(FakeAdmin.Key(hiveId, repository, digest))
    }

    public Post<T>(path: string, body: unknown): Promise<T>
    {
        const asked = body as { HiveId: string, Repository: string, Digest: string }
        this.Calls.push({ Path: path, Body: asked })
        if (this.Unreachable)
        {
            return Promise.reject(new Error('admin unreachable'))
        }
        return Promise.resolve({ Allowed: this.Allowed.has(FakeAdmin.Key(asked.HiveId, asked.Repository, asked.Digest)) } as T)
    }
}

export interface RegistryReply
{
    Status: number
    Headers: Record<string, string | string[] | undefined>
    Body: Buffer
}

/** The edge's registry proxy over a fake GHCR and a fake admin, listening on loopback, with a clock tests move. */
export class RegistryWorld
{
    public static readonly ImageType = 'application/vnd.oci.image.manifest.v1+json'
    public static readonly IndexType = 'application/vnd.oci.image.index.v1+json'
    public static readonly Repository = 'pragmatic-tech-ai/pragmatic-env-server'
    public static readonly Other = 'pragmatic-tech-ai/pragmatic-hive-agent'
    public static readonly HiveA = 'hvaaaaaaaaaaa'
    public static readonly HiveB = 'hvbbbbbbbbbbb'
    public readonly Clock = new FakeClock()
    public readonly Platform = new FakePlatform(this.Clock)
    public readonly Upstream = new FakeUpstream()
    public readonly Admin = new FakeAdmin()
    public readonly Log: string[] = []
    public Listener!: RegistryListener
    public Port = 0
    private readonly signer = new EnvelopeSigner(this.Platform.SigningKey, Participant.Platform, this.Clock)

    public static async Start(): Promise<RegistryWorld>
    {
        const world = new RegistryWorld()
        await world.Upstream.Listen()
        const now = (): number => world.Clock.Now().getTime()
        const proxy = new RegistryProxy(world.Upstream.Url, world.Admin, world.Platform.TrustRoot, {
            Authorize: new AuthorizeCache(world.Admin, now),
            Children: new IndexChildrenCache(now),
        }, world.Clock, line => world.Log.push(line))
        world.Listener = new RegistryListener(proxy)
        await world.Listener.Listen(0, '127.0.0.1')
        world.Port = world.Listener.Address().port
        return world
    }

    public async Stop(): Promise<void>
    {
        await this.Listener.Close()
        await this.Upstream.Close()
    }

    /** A grant for `hiveId`, as the text an imagePullSecret carries. */
    public Grant(hiveId: string): string
    {
        return RegistryGrantToken.Of(this.signer.Sign(MessageKind.RegistryGrant, Participant.Hive(hiveId), RegistryGrant.Issue(hiveId, this.Clock.Now()), RegistryGrant.LifetimeMs)).Text
    }

    public static Basic(user: string, password: string): string
    {
        return 'Basic ' + Buffer.from(user + ':' + password).toString('base64')
    }

    /** The Basic credentials of an imagePullSecret: user `hive-<hive id>`, the grant as the password. */
    public static Pull(hiveId: string, grant: string): string
    {
        return RegistryWorld.Basic('hive-' + hiveId, grant)
    }

    public Credentials(hiveId: string): string
    {
        return RegistryWorld.Pull(hiveId, this.Grant(hiveId))
    }

    public Send(method: string, path: string, authorization: string | undefined, headers: Record<string, string> = {}): Promise<RegistryReply>
    {
        return new Promise((resolve, reject) =>
        {
            const req = request({ host: '127.0.0.1', port: this.Port, method, path, headers: { ...(authorization === undefined ? {} : { authorization }), ...headers } }, res =>
            {
                const chunks: Buffer[] = []
                res.on('data', chunk => chunks.push(chunk as Buffer))
                res.on('end', () => resolve({ Status: res.statusCode ?? 0, Headers: res.headers, Body: Buffer.concat(chunks) }))
            })
            req.on('error', reject)
            req.end()
        })
    }

    public Get(path: string, authorization: string | undefined, headers: Record<string, string> = {}): Promise<RegistryReply>
    {
        return this.Send('GET', path, authorization, headers)
    }

    public static ManifestPath(repository: string, digest: string): string
    {
        return '/v2/' + repository + '/manifests/' + digest
    }

    public static BlobPath(repository: string, digest: string): string
    {
        return '/v2/' + repository + '/blobs/' + digest
    }

    public static Digest(seed: string): string
    {
        return 'sha256:' + seed.repeat(64).slice(0, 64)
    }
}
