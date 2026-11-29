import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { RegistryWorld, FakeManifest } from './registry-world.js'

class ProxyCases
{
    public static readonly Config = RegistryWorld.Digest('c')
    public static readonly Layer = RegistryWorld.Digest('d')
    public static readonly Big = RegistryWorld.Digest('b')
    public static readonly Minute = 60_000
    public static readonly Hour = 60 * ProxyCases.Minute

    /** Reads a blob through the proxy, counting bytes and keeping none. */
    public static Drain(world: RegistryWorld, path: string, authorization: string, pauseMs: number, probe: () => void): Promise<number>
    {
        return new Promise((resolve, reject) =>
        {
            const req = request({ host: '127.0.0.1', port: world.Port, method: 'GET', path, headers: { authorization } }, res =>
            {
                res.pause()
                setTimeout(() =>
                {
                    probe()
                    let total = 0
                    res.on('data', (chunk: Buffer) => { total += chunk.length })
                    res.on('end', () => resolve(total))
                    res.resume()
                }, pauseMs)
            })
            req.on('error', reject)
            req.end()
        })
    }

    /** Starts a blob read and destroys the connection after the first bytes arrive. */
    public static Abort(world: RegistryWorld, path: string, authorization: string): Promise<void>
    {
        return new Promise((resolve, reject) =>
        {
            const req = request({ host: '127.0.0.1', port: world.Port, method: 'GET', path, headers: { authorization } }, res =>
            {
                res.once('data', () =>
                {
                    req.destroy()
                    resolve()
                })
            })
            req.on('error', () => undefined)
            req.on('close', () => resolve())
            req.end()
            setTimeout(() => reject(new Error('no bytes arrived')), 10_000).unref()
        })
    }
}

describe('RegistryProxy', () =>
{
    const P = ProxyCases
    let world: RegistryWorld

    beforeEach(async () =>
    {
        world = await RegistryWorld.Start()
    })

    afterEach(async () =>
    {
        await world.Stop()
    })

    it('GET /v2/ asks for credentials, then answers 200 to a valid grant', async () =>
    {
        const anonymous = await world.Get('/v2/', undefined)
        assert.equal(anonymous.Status, 401)
        assert.equal(anonymous.Headers['www-authenticate'], 'Basic realm="registry.pragmatic-tech.ai"')
        const granted = await world.Get('/v2/', world.Credentials(RegistryWorld.HiveA))
        assert.equal(granted.Status, 200)
        assert.equal(granted.Headers['docker-distribution-api-version'], 'registry/2.0')
        assert.equal(world.Upstream.Requests.length, 0)
        assert.equal(world.Admin.Calls.length, 0)
    })

    it('a manifest by an admitted digest streams with its content type and digest header', async () =>
    {
        const manifest = world.Upstream.Serve(FakeManifest.Image(P.Config, [P.Layer]))
        world.Admin.Allow(RegistryWorld.HiveA, RegistryWorld.Repository, manifest.Digest)
        const credentials = world.Credentials(RegistryWorld.HiveA)
        const path = RegistryWorld.ManifestPath(RegistryWorld.Repository, manifest.Digest)
        const got = await world.Get(path, credentials, { accept: RegistryWorld.ImageType })
        assert.equal(got.Status, 200)
        assert.equal(got.Headers['content-type'], RegistryWorld.ImageType)
        assert.equal(got.Headers['docker-content-digest'], manifest.Digest)
        assert.deepEqual(got.Body, manifest.Body)
        const head = await world.Send('HEAD', path, credentials, { accept: RegistryWorld.ImageType })
        assert.deepEqual([head.Status, head.Headers['docker-content-digest'], head.Body.length], [200, manifest.Digest, 0])
        const seen = world.Upstream.Requests.find(r => r.Method === 'GET' && r.Path.endsWith(manifest.Digest))
        assert.equal(seen?.Accept, RegistryWorld.ImageType)
        assert.match(seen?.Authorization ?? '', /^Bearer anon-token-/)
        assert.equal(world.Upstream.Tokens.length, 1, 'the anonymous token is fetched once and kept in memory')
        assert.deepEqual(world.Admin.Calls[0], { Path: '/internal/v1/registry/authorize', Body: { HiveId: RegistryWorld.HiveA, Repository: RegistryWorld.Repository, Digest: manifest.Digest } })
    })

    it('a manifest of a digest the platform does not admit is 403, and upstream is not asked', async () =>
    {
        const manifest = world.Upstream.Serve(FakeManifest.Image(P.Config, [P.Layer]))
        const denied = await world.Get(RegistryWorld.ManifestPath(RegistryWorld.Repository, manifest.Digest), world.Credentials(RegistryWorld.HiveA))
        assert.equal(denied.Status, 403)
        assert.match(denied.Body.toString(), /DENIED/)
        assert.equal(world.Upstream.Requests.length, 0)
    })

    it('a tag is 404', async () =>
    {
        const credentials = world.Credentials(RegistryWorld.HiveA)
        const tag = await world.Get('/v2/' + RegistryWorld.Repository + '/manifests/latest', credentials)
        assert.equal(tag.Status, 404)
        assert.match(tag.Body.toString(), /MANIFEST_UNKNOWN/)
        const list = await world.Get('/v2/' + RegistryWorld.Repository + '/tags/list', credentials)
        assert.equal(list.Status, 404)
        assert.equal((await world.Get('/v2/_catalog', credentials)).Status, 404)
        assert.equal(world.Upstream.Requests.length, 0)
        assert.equal(world.Admin.Calls.length, 0)
    })

    it('a push method is 405', async () =>
    {
        const manifest = world.Upstream.Serve(FakeManifest.Image(P.Config, [P.Layer]))
        world.Admin.Allow(RegistryWorld.HiveA, RegistryWorld.Repository, manifest.Digest)
        const credentials = world.Credentials(RegistryWorld.HiveA)
        for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
        {
            for (const path of [RegistryWorld.ManifestPath(RegistryWorld.Repository, manifest.Digest), '/v2/' + RegistryWorld.Repository + '/blobs/uploads/', RegistryWorld.BlobPath(RegistryWorld.Repository, P.Config), '/v2/'])
            {
                const refused = await world.Send(method, path, credentials)
                assert.equal(refused.Status, 405, method + ' ' + path)
                assert.equal(refused.Headers.allow, 'GET, HEAD')
            }
        }
        assert.equal(world.Upstream.Requests.length, 0)
    })

    it('a child manifest is allowed only after its index was served to the same hive', async () =>
    {
        const child = world.Upstream.Serve(FakeManifest.Image(P.Config, [P.Layer]))
        const stranger = world.Upstream.Serve(FakeManifest.Image(RegistryWorld.Digest('1'), []))
        const index = world.Upstream.Serve(FakeManifest.Index([child.Digest]))
        world.Admin.Allow(RegistryWorld.HiveA, RegistryWorld.Repository, index.Digest)
        world.Admin.Allow(RegistryWorld.HiveB, RegistryWorld.Repository, index.Digest)
        const a = world.Credentials(RegistryWorld.HiveA)
        const b = world.Credentials(RegistryWorld.HiveB)
        const childPath = RegistryWorld.ManifestPath(RegistryWorld.Repository, child.Digest)
        assert.equal((await world.Get(childPath, a)).Status, 403, 'before its index was served')
        assert.equal((await world.Get(RegistryWorld.ManifestPath(RegistryWorld.Repository, index.Digest), a)).Status, 200)
        const served = await world.Get(childPath, a)
        assert.equal(served.Status, 200)
        assert.equal(served.Headers['docker-content-digest'], child.Digest)
        assert.equal((await world.Get(childPath, b)).Status, 403, 'another hive was never served that index')
        assert.equal((await world.Get(RegistryWorld.ManifestPath(RegistryWorld.Repository, stranger.Digest), a)).Status, 403, 'a manifest the index does not list')
        assert.equal((await world.Get(RegistryWorld.ManifestPath(RegistryWorld.Other, child.Digest), a)).Status, 403, 'the same digest under another repository')
        world.Clock.Advance(P.Hour + P.Minute)
        assert.equal((await world.Get(childPath, a)).Status, 403, 'an hour after the index was served')
        assert.equal((await world.Get(RegistryWorld.ManifestPath(RegistryWorld.Repository, index.Digest), a)).Status, 200)
        assert.equal((await world.Get(childPath, a)).Status, 200)
    })

    it('blobs of an allowed repository stream; of another repository 404', async () =>
    {
        const manifest = world.Upstream.Serve(FakeManifest.Image(P.Config, [P.Layer]))
        world.Upstream.Blobs.set(P.Layer, Buffer.from('layer bytes'))
        world.Admin.Allow(RegistryWorld.HiveA, RegistryWorld.Repository, manifest.Digest)
        const credentials = world.Credentials(RegistryWorld.HiveA)
        assert.equal((await world.Get(RegistryWorld.BlobPath(RegistryWorld.Repository, P.Layer), credentials)).Status, 403, 'a blob no served manifest lists')
        await world.Get(RegistryWorld.ManifestPath(RegistryWorld.Repository, manifest.Digest), credentials)
        const blob = await world.Get(RegistryWorld.BlobPath(RegistryWorld.Repository, P.Layer), credentials)
        assert.equal(blob.Status, 200)
        assert.equal(blob.Body.toString(), 'layer bytes')
        assert.equal(blob.Headers['content-length'], String('layer bytes'.length))
        const head = await world.Send('HEAD', RegistryWorld.BlobPath(RegistryWorld.Repository, P.Layer), credentials)
        assert.deepEqual([head.Status, head.Body.length, head.Headers['content-length']], [200, 0, String('layer bytes'.length)])
        const foreign = await world.Get(RegistryWorld.BlobPath('library/alpine', P.Layer), credentials)
        assert.equal(foreign.Status, 404)
        assert.match(foreign.Body.toString(), /NAME_UNKNOWN/)
        assert.equal((await world.Get(RegistryWorld.BlobPath(RegistryWorld.Other, P.Layer), credentials)).Status, 403, 'a blob of another release repository was not listed there')
        assert.equal((await world.Get(RegistryWorld.BlobPath('pragmatic-tech-ai/a/b', P.Layer), credentials)).Status, 404)
    })

    it('a blob read follows the registry\'s redirect to its storage', async () =>
    {
        const manifest = world.Upstream.Serve(FakeManifest.Image(P.Config, [P.Layer]))
        world.Upstream.Blobs.set(P.Layer, Buffer.from('from the cdn'))
        world.Upstream.Redirect = true
        world.Admin.Allow(RegistryWorld.HiveA, RegistryWorld.Repository, manifest.Digest)
        const credentials = world.Credentials(RegistryWorld.HiveA)
        await world.Get(RegistryWorld.ManifestPath(RegistryWorld.Repository, manifest.Digest), credentials)
        const blob = await world.Get(RegistryWorld.BlobPath(RegistryWorld.Repository, P.Layer), credentials)
        assert.deepEqual([blob.Status, blob.Body.toString()], [200, 'from the cdn'])
        const cdn = world.Upstream.Requests.find(r => r.Path.startsWith('/blobs-cdn/'))
        assert.equal(cdn?.Authorization, undefined, 'the anonymous token does not follow the redirect')
    })

    it('revocation refuses within 60 s', async () =>
    {
        const manifest = world.Upstream.Serve(FakeManifest.Image(P.Config, [P.Layer]))
        world.Upstream.Blobs.set(P.Layer, Buffer.from('layer bytes'))
        world.Admin.Allow(RegistryWorld.HiveA, RegistryWorld.Repository, manifest.Digest)
        const credentials = world.Credentials(RegistryWorld.HiveA)
        const manifestPath = RegistryWorld.ManifestPath(RegistryWorld.Repository, manifest.Digest)
        const blobPath = RegistryWorld.BlobPath(RegistryWorld.Repository, P.Layer)
        assert.equal((await world.Get(manifestPath, credentials)).Status, 200)
        assert.equal((await world.Get(blobPath, credentials)).Status, 200)
        const asked = world.Admin.Calls.length
        world.Admin.Revoke(RegistryWorld.HiveA, RegistryWorld.Repository, manifest.Digest)
        world.Clock.Advance(30_000)
        assert.equal((await world.Get(manifestPath, credentials)).Status, 200, 'inside the 60 s the answer is the cached one')
        assert.equal(world.Admin.Calls.length, asked, 'the cache answered without asking admin')
        world.Clock.Advance(31_000)
        assert.equal((await world.Get(manifestPath, credentials)).Status, 403, 'revoked: refused once the cached answer is 60 s old')
        assert.equal((await world.Get(blobPath, credentials)).Status, 403, 'the blobs of a refused manifest follow it')
        world.Admin.Allow(RegistryWorld.HiveA, RegistryWorld.Repository, manifest.Digest)
        world.Clock.Advance(61_000)
        assert.equal((await world.Get(manifestPath, credentials)).Status, 200, 'restored')
    })

    it('a grant replayed by another hive, expired, or forged is refused', async () =>
    {
        const manifest = world.Upstream.Serve(FakeManifest.Image(P.Config, [P.Layer]))
        world.Admin.Allow(RegistryWorld.HiveA, RegistryWorld.Repository, manifest.Digest)
        const path = RegistryWorld.ManifestPath(RegistryWorld.Repository, manifest.Digest)
        const grantA = world.Grant(RegistryWorld.HiveA)
        assert.equal((await world.Get(path, RegistryWorld.Pull(RegistryWorld.HiveA, grantA))).Status, 200)
        assert.equal((await world.Get(path, RegistryWorld.Pull(RegistryWorld.HiveB, grantA))).Status, 401, 'hive B presents hive A\'s grant under its own name')
        assert.equal((await world.Get(path, RegistryWorld.Basic('someone', grantA))).Status, 401)
        assert.equal((await world.Get(path, RegistryWorld.Pull(RegistryWorld.HiveB, world.Grant(RegistryWorld.HiveB)))).Status, 403, 'hive B\'s own grant is not admitted this digest')
        assert.equal((await world.Get(path, RegistryWorld.Pull(RegistryWorld.HiveA, 'forged'))).Status, 401)
        assert.equal((await world.Get(path, 'Bearer ' + grantA)).Status, 401)
        assert.equal((await world.Get(path, 'Basic ' + 'not-base64!')).Status, 401)
        world.Clock.Advance(24 * P.Hour + 3 * P.Minute)
        const expired = await world.Get(path, RegistryWorld.Pull(RegistryWorld.HiveA, grantA))
        assert.equal(expired.Status, 401)
        assert.equal(expired.Headers['www-authenticate'], 'Basic realm="registry.pragmatic-tech.ai"')
    })

    it('a 400 MB blob streams with back-pressure and an aborted client aborts upstream', async () =>
    {
        const total = 400 * 1024 * 1024
        const manifest = world.Upstream.Serve(FakeManifest.Image(P.Config, [P.Big]))
        world.Upstream.Streams.set(P.Big, total)
        world.Admin.Allow(RegistryWorld.HiveA, RegistryWorld.Repository, manifest.Digest)
        const credentials = world.Credentials(RegistryWorld.HiveA)
        await world.Get(RegistryWorld.ManifestPath(RegistryWorld.Repository, manifest.Digest), credentials)
        const path = RegistryWorld.BlobPath(RegistryWorld.Repository, P.Big)

        let producedWhileStalled = 0
        const received = await P.Drain(world, path, credentials, 700, () => { producedWhileStalled = world.Upstream.Produced })
        assert.ok(producedWhileStalled < 96 * 1024 * 1024, 'a stalled client holds the upstream back: ' + String(producedWhileStalled))
        assert.ok(producedWhileStalled > 0)
        assert.equal(received, total)
        await world.Upstream.StreamClosed

        world.Upstream.Produced = 0
        await P.Abort(world, path, credentials)
        await Promise.race([world.Upstream.StreamClosed, new Promise((_, reject) => setTimeout(() => reject(new Error('the upstream request outlived its client')), 5000).unref())])
        assert.ok(world.Upstream.Produced < total / 2, 'the upstream stopped early: ' + String(world.Upstream.Produced))
    })

    it('upstream down → 503 with Retry-After', async () =>
    {
        const manifest = world.Upstream.Serve(FakeManifest.Image(P.Config, [P.Layer]))
        world.Admin.Allow(RegistryWorld.HiveA, RegistryWorld.Repository, manifest.Digest)
        const credentials = world.Credentials(RegistryWorld.HiveA)
        const path = RegistryWorld.ManifestPath(RegistryWorld.Repository, manifest.Digest)
        world.Upstream.Mode = 'down'
        const down = await world.Get(path, credentials)
        assert.equal(down.Status, 503)
        assert.match(String(down.Headers['retry-after']), /^\d+$/)
        world.Upstream.Mode = 'rate-limited'
        const limited = await world.Get(path, credentials)
        assert.deepEqual([limited.Status, limited.Headers['retry-after']], [503, '7'])
        assert.ok(!limited.Body.toString().includes('slow down'), 'nothing of the upstream\'s answer is relayed')
        world.Upstream.Mode = 'ok'
        const recovered = await world.Get(path, credentials)
        assert.equal(recovered.Status, 200, 'an upstream failure is never cached as an answer')
        assert.deepEqual(recovered.Body, manifest.Body)
        world.Admin.Unreachable = true
        world.Clock.Advance(61_000)
        const noAdmin = await world.Get(path, credentials)
        assert.equal(noAdmin.Status, 503, 'when admin cannot be asked nothing is served on trust')
        assert.match(String(noAdmin.Headers['retry-after']), /^\d+$/)
    })

    it('a manifest whose bytes do not hash to the digest is not served', async () =>
    {
        const manifest = FakeManifest.Image(P.Config, [P.Layer])
        const wrong = RegistryWorld.Digest('9')
        world.Upstream.Manifests.set(wrong, manifest)
        world.Admin.Allow(RegistryWorld.HiveA, RegistryWorld.Repository, wrong)
        const got = await world.Get(RegistryWorld.ManifestPath(RegistryWorld.Repository, wrong), world.Credentials(RegistryWorld.HiveA))
        assert.equal(got.Status, 502)
    })

    it('an unknown manifest upstream is 404 MANIFEST_UNKNOWN', async () =>
    {
        const missing = RegistryWorld.Digest('7')
        world.Admin.Allow(RegistryWorld.HiveA, RegistryWorld.Repository, missing)
        const got = await world.Get(RegistryWorld.ManifestPath(RegistryWorld.Repository, missing), world.Credentials(RegistryWorld.HiveA))
        assert.equal(got.Status, 404)
        assert.match(got.Body.toString(), /MANIFEST_UNKNOWN/)
    })

    it('no grant text appears in the log', async () =>
    {
        const manifest = world.Upstream.Serve(FakeManifest.Image(P.Config, [P.Layer]))
        world.Admin.Allow(RegistryWorld.HiveA, RegistryWorld.Repository, manifest.Digest)
        const grantA = world.Grant(RegistryWorld.HiveA)
        const grantB = world.Grant(RegistryWorld.HiveB)
        const path = RegistryWorld.ManifestPath(RegistryWorld.Repository, manifest.Digest)
        await world.Get(path, RegistryWorld.Pull(RegistryWorld.HiveA, grantA))
        await world.Get(path, RegistryWorld.Pull(RegistryWorld.HiveB, grantB))
        await world.Get(path, RegistryWorld.Pull(RegistryWorld.HiveB, grantA))
        await world.Get(path, RegistryWorld.Pull(RegistryWorld.HiveA, grantA.slice(0, 40) + 'tampered'))
        await world.Get('/v2/', undefined)
        world.Upstream.Mode = 'down'
        world.Clock.Advance(61_000)
        world.Admin.Allow(RegistryWorld.HiveA, RegistryWorld.Repository, RegistryWorld.Digest('5'))
        await world.Get(RegistryWorld.ManifestPath(RegistryWorld.Repository, RegistryWorld.Digest('5')), RegistryWorld.Pull(RegistryWorld.HiveA, grantA))
        assert.ok(world.Log.length > 0)
        const text = world.Log.join('\n')
        for (const secret of [grantA, grantB, grantA.slice(0, 40), RegistryWorld.Pull(RegistryWorld.HiveA, grantA), Buffer.from('hive-' + RegistryWorld.HiveA + ':' + grantA).toString('base64'), 'anon-token'])
        {
            assert.ok(!text.includes(secret), 'the log carries a secret')
        }
        assert.match(text, /hvaaaaaaaaaaa/)
        assert.ok(text.includes('pragmatic-tech-ai/pragmatic-env-server'))
        assert.ok(text.includes(manifest.Digest))
    })
})
