import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { InternalApiCredential } from '@pragmatic-tech-ai/pragmatic-component'
import { InternalApiRelayReply, InternalApiUnavailableError } from '@pragmatic-tech-ai/pragmatic-platform-link'

/**
 * GETs of admin's internal API under the internal bearer (the shared InternalApiClient only POSTs): the answer is
 * returned as it came, whatever its status. Only a transport failure, the deadline or a reply over `maxReplyBytes`
 * rejects (InternalApiUnavailableError, which carries nothing of admin's reply).
 */
export class InternalApiGetClient
{
    public static readonly DefaultTimeoutMs = 5000
    private static readonly HttpsScheme = 'https:'
    private static readonly MethodGet = 'GET'
    private static readonly ContentTypeHeader = 'content-type'
    private static readonly AuthorizationHeader = 'authorization'
    private static readonly BearerPrefix = 'Bearer '
    private static readonly DataEvent = 'data'
    private static readonly EndEvent = 'end'
    private static readonly ErrorEvent = 'error'
    private static readonly CloseEvent = 'close'
    private static readonly TimeoutEvent = 'timeout'

    private readonly base: URL

    public constructor(baseUrl: string, private readonly credential: InternalApiCredential, private readonly timeoutMs: number = InternalApiGetClient.DefaultTimeoutMs)
    {
        this.base = new URL(baseUrl)
    }

    public Get(path: string, maxReplyBytes: number): Promise<InternalApiRelayReply>
    {
        const C = InternalApiGetClient
        const url = new URL(path, this.base)
        const send = url.protocol === C.HttpsScheme ? httpsRequest : httpRequest
        return new Promise<InternalApiRelayReply>((resolve, reject) =>
        {
            const fail = (): void => reject(new InternalApiUnavailableError())
            const req = send(url, {
                method: C.MethodGet,
                timeout: this.timeoutMs,
                headers: { [C.AuthorizationHeader]: C.BearerPrefix + this.credential.Bearer() },
            }, res =>
            {
                const chunks: Buffer[] = []
                let size = 0
                res.on(C.DataEvent, (chunk: Buffer) =>
                {
                    size += chunk.length
                    if (size > maxReplyBytes)
                    {
                        req.destroy()
                        fail()
                        return
                    }
                    chunks.push(chunk)
                })
                res.on(C.ErrorEvent, fail)
                res.on(C.EndEvent, () =>
                {
                    const type = res.headers[C.ContentTypeHeader]
                    resolve(new InternalApiRelayReply(res.statusCode ?? 0, Buffer.concat(chunks), typeof type === 'string' ? type : null))
                })
            })
            // A hard deadline for the whole exchange, not only socket inactivity.
            const deadline = setTimeout(() => req.destroy(), this.timeoutMs)
            req.on(C.CloseEvent, () => clearTimeout(deadline))
            req.on(C.TimeoutEvent, () => req.destroy())
            req.on(C.ErrorEvent, fail)
            req.end()
        })
    }
}
