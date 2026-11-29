import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { RegistryRefusedError, RegistryRequest, RegistryRequestKind } from '../registry-request.js'

class RequestCases
{
    public static readonly Digest = 'sha256:' + 'a'.repeat(64)
    public static readonly Name = 'pragmatic-tech-ai/pragmatic-env-server'

    public static Refusal(method: string, url: string): { Status: number, Code: string }
    {
        try
        {
            RegistryRequest.Parse(method, url)
        }
        catch (error)
        {
            if (error instanceof RegistryRefusedError)
            {
                return { Status: error.Status, Code: error.Code }
            }
            throw error
        }
        throw new Error('not refused: ' + method + ' ' + url)
    }
}

describe('RegistryRequest', () =>
{
    const C = RequestCases

    it('reads the base, a manifest by digest and a blob by digest, GET and HEAD alike', () =>
    {
        assert.equal(RegistryRequest.Parse('GET', '/v2/').Kind, RegistryRequestKind.Base)
        assert.equal(RegistryRequest.Parse('GET', '/v2').Kind, RegistryRequestKind.Base)
        const manifest = RegistryRequest.Parse('HEAD', '/v2/' + C.Name + '/manifests/' + C.Digest)
        assert.deepEqual([manifest.Kind, manifest.Name, manifest.Digest, manifest.Head], [RegistryRequestKind.Manifest, C.Name, C.Digest, true])
        const blob = RegistryRequest.Parse('GET', '/v2/' + C.Name + '/blobs/' + C.Digest + '?mount=x')
        assert.deepEqual([blob.Kind, blob.Name, blob.Digest, blob.Head], [RegistryRequestKind.Blob, C.Name, C.Digest, false])
    })

    it('refuses everything off the read side with the registry\'s own codes', () =>
    {
        for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE'])
        {
            assert.deepEqual(C.Refusal(method, '/v2/' + C.Name + '/manifests/' + C.Digest), { Status: 405, Code: 'UNSUPPORTED' }, method)
        }
        assert.deepEqual(C.Refusal('GET', '/v2/' + C.Name + '/manifests/latest'), { Status: 404, Code: 'MANIFEST_UNKNOWN' })
        assert.deepEqual(C.Refusal('GET', '/v2/' + C.Name + '/manifests/sha256:short'), { Status: 404, Code: 'MANIFEST_UNKNOWN' })
        assert.deepEqual(C.Refusal('GET', '/v2/' + C.Name + '/blobs/latest'), { Status: 400, Code: 'DIGEST_INVALID' })
        assert.deepEqual(C.Refusal('GET', '/v2/' + C.Name + '/tags/list'), { Status: 404, Code: 'UNSUPPORTED' })
        assert.deepEqual(C.Refusal('GET', '/v2/_catalog'), { Status: 404, Code: 'UNSUPPORTED' })
        assert.deepEqual(C.Refusal('GET', '/v2/' + C.Name + '/blobs/uploads/'), { Status: 404, Code: 'UNSUPPORTED' })
        assert.deepEqual(C.Refusal('GET', '/healthz'), { Status: 404, Code: 'UNSUPPORTED' })
        assert.deepEqual(C.Refusal('GET', undefined as unknown as string), { Status: 404, Code: 'UNSUPPORTED' })
    })

    it('a name must be pragmatic-tech-ai/<one app>: other owners, deeper paths and path tricks are NAME_UNKNOWN', () =>
    {
        for (const name of ['library/alpine', 'pragmatic-tech-ai', 'pragmatic-tech-ai/a/b', 'pragmatic-tech-ai/Upper', 'pragmatic-tech-ai/..', 'pragmatic-tech-ai/%2e%2e', 'ghcr.io/pragmatic-tech-ai/x', 'pragmatic-tech-ai/a%2fb'])
        {
            assert.deepEqual(C.Refusal('GET', '/v2/' + name + '/manifests/' + C.Digest), { Status: 404, Code: 'NAME_UNKNOWN' }, name)
        }
    })
})
