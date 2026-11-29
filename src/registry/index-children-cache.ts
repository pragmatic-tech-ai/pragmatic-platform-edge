/**
 * What the proxy served to each hive: for a manifest it served, the digests that manifest names (an index's child
 * manifests; an image manifest's config and layers). The release signs only the digests of its indexes, so a child
 * manifest or a blob has no answer of its own from the platform: it is allowed only when a manifest the same hive was
 * served, in the same repository, within the hour, names it, and that manifest is itself still allowed (the proxy asks
 * `ParentsOf` and then the authorisation cache). Bounded; the oldest entries go first.
 */
export class IndexChildrenCache
{
    public static readonly TtlMs = 3_600_000
    public static readonly MaxEntries = 65_536
    private static readonly Separator = '|'

    private readonly entries = new Map<string, Map<string, number>>()

    public constructor(private readonly now: () => number)
    {
    }

    /** Notes that `parent`, a manifest of `repository`, was served to `hiveId` and names `children`. */
    public Record(hiveId: string, repository: string, parent: string, children: readonly string[]): void
    {
        const C = IndexChildrenCache
        const until = this.now() + C.TtlMs
        for (const child of children)
        {
            const key = C.KeyOf(hiveId, repository, child)
            const parents = this.entries.get(key) ?? new Map<string, number>()
            parents.set(parent, until)
            this.entries.delete(key)
            this.entries.set(key, parents)
        }
        while (this.entries.size > C.MaxEntries)
        {
            const oldest = this.entries.keys().next().value
            if (oldest === undefined)
            {
                break
            }
            this.entries.delete(oldest)
        }
    }

    /** The manifests served to `hiveId` within the hour that name `digest`. */
    public ParentsOf(hiveId: string, repository: string, digest: string): readonly string[]
    {
        const key = IndexChildrenCache.KeyOf(hiveId, repository, digest)
        const parents = this.entries.get(key)
        if (parents === undefined)
        {
            return []
        }
        const now = this.now()
        for (const [parent, until] of parents)
        {
            if (until <= now)
            {
                parents.delete(parent)
            }
        }
        if (parents.size === 0)
        {
            this.entries.delete(key)
        }
        return [...parents.keys()]
    }

    private static KeyOf(hiveId: string, repository: string, digest: string): string
    {
        return hiveId + IndexChildrenCache.Separator + repository + IndexChildrenCache.Separator + digest
    }
}
