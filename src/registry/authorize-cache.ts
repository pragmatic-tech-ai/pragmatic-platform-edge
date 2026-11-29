/** Admin's internal API as the proxy uses it: one JSON POST. */
export interface IRegistryAdmin
{
    Post<T>(path: string, body: unknown): Promise<T>
}

/**
 * Whether the platform admits a hive to pull a manifest digest, asked of admin (`POST /internal/v1/registry/authorize`)
 * and remembered for 60 seconds per (hive, repository, digest), the answer `no` included, so a revocation or a withdrawal
 * takes effect within a minute and a refused hive cannot make admin work on every request. Concurrent asks for one key
 * share one call. An answer that is not a plain boolean, or a call that fails, is an error and is never remembered:
 * nothing is served on trust.
 */
export class AuthorizeCache
{
    public static readonly Path = '/internal/v1/registry/authorize'
    public static readonly TtlMs = 60_000
    public static readonly MaxEntries = 8192
    private static readonly Separator = '|'
    private static readonly NoDecision = 'admin answered no decision'

    private readonly answers = new Map<string, { Allowed: boolean, Until: number }>()
    private readonly asking = new Map<string, Promise<boolean>>()

    public constructor(private readonly admin: IRegistryAdmin, private readonly now: () => number)
    {
    }

    public async Allowed(hiveId: string, repository: string, digest: string): Promise<boolean>
    {
        const key = hiveId + AuthorizeCache.Separator + repository + AuthorizeCache.Separator + digest
        const known = this.answers.get(key)
        if (known !== undefined && known.Until > this.now())
        {
            return known.Allowed
        }
        const pending = this.asking.get(key)
        if (pending !== undefined)
        {
            return pending
        }
        const ask = this.Ask(key, hiveId, repository, digest).finally(() => this.asking.delete(key))
        this.asking.set(key, ask)
        return ask
    }

    private async Ask(key: string, hiveId: string, repository: string, digest: string): Promise<boolean>
    {
        const C = AuthorizeCache
        const answer = await this.admin.Post<{ Allowed?: unknown }>(C.Path, { HiveId: hiveId, Repository: repository, Digest: digest })
        if (typeof answer?.Allowed !== 'boolean')
        {
            throw new Error(C.NoDecision)
        }
        this.answers.delete(key)
        this.answers.set(key, { Allowed: answer.Allowed, Until: this.now() + C.TtlMs })
        if (this.answers.size > C.MaxEntries)
        {
            const oldest = this.answers.keys().next().value
            if (oldest !== undefined)
            {
                this.answers.delete(oldest)
            }
        }
        return answer.Allowed
    }
}
