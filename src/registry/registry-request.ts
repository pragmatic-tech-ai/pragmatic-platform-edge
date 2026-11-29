/** A request the proxy turns away, with the OCI error it answers (never text from the request). */
export class RegistryRefusedError extends Error
{
    private static readonly ErrorName = 'RegistryRefusedError'

    public constructor(public readonly Status: number, public readonly Code: string, public readonly Allow?: string)
    {
        super(Code)
        this.name = RegistryRefusedError.ErrorName
    }
}

export enum RegistryRequestKind
{
    Base = 'base',
    Manifest = 'manifest',
    Blob = 'blob',
}

/**
 * One request on the read side of the OCI Distribution API: the API base (`/v2/`), a manifest by digest or a blob by
 * digest of `pragmatic-tech-ai/<app>`, by GET or HEAD. Everything else is refused here: a method that writes is 405, a
 * tag reference 404 `MANIFEST_UNKNOWN` (hives pull by digest only), another owner, a deeper name or any other path 404.
 * The query string is dropped and never forwarded.
 */
export class RegistryRequest
{
    public static readonly AllowedMethods = 'GET, HEAD'
    private static readonly MethodGet = 'GET'
    private static readonly MethodHead = 'HEAD'
    private static readonly QuerySeparator = '?'
    private static readonly BasePath = /^\/v2\/?$/
    private static readonly ObjectPath = /^\/v2\/(.+)\/(manifests|blobs)\/([^/]+)$/
    private static readonly NamePattern = /^pragmatic-tech-ai\/[a-z0-9]+(?:[._-][a-z0-9]+)*$/
    private static readonly DigestPattern = /^sha256:[0-9a-f]{64}$/
    private static readonly ManifestsSegment = 'manifests'
    private static readonly Unsupported = 'UNSUPPORTED'
    private static readonly NameUnknown = 'NAME_UNKNOWN'
    private static readonly ManifestUnknown = 'MANIFEST_UNKNOWN'
    private static readonly DigestInvalid = 'DIGEST_INVALID'
    private static readonly StatusNotFound = 404
    private static readonly StatusMethodNotAllowed = 405
    private static readonly StatusBadRequest = 400

    private constructor(public readonly Kind: RegistryRequestKind, public readonly Name: string, public readonly Digest: string, public readonly Head: boolean)
    {
    }

    public static Parse(method: string | undefined, url: string | undefined): RegistryRequest
    {
        const R = RegistryRequest
        if (method !== R.MethodGet && method !== R.MethodHead)
        {
            throw new RegistryRefusedError(R.StatusMethodNotAllowed, R.Unsupported, R.AllowedMethods)
        }
        const head = method === R.MethodHead
        const path = (url ?? '').split(R.QuerySeparator, 1)[0] ?? ''
        if (R.BasePath.test(path))
        {
            return new RegistryRequest(RegistryRequestKind.Base, '', '', head)
        }
        const object = R.ObjectPath.exec(path)
        if (object === null)
        {
            throw new RegistryRefusedError(R.StatusNotFound, R.Unsupported)
        }
        const name = object[1] as string
        const isManifest = object[2] === R.ManifestsSegment
        const reference = object[3] as string
        if (!R.NamePattern.test(name))
        {
            throw new RegistryRefusedError(R.StatusNotFound, R.NameUnknown)
        }
        if (!R.DigestPattern.test(reference))
        {
            throw isManifest ? new RegistryRefusedError(R.StatusNotFound, R.ManifestUnknown) : new RegistryRefusedError(R.StatusBadRequest, R.DigestInvalid)
        }
        return new RegistryRequest(isManifest ? RegistryRequestKind.Manifest : RegistryRequestKind.Blob, name, reference, head)
    }
}
