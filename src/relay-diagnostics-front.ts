import type { IncomingMessage, ServerResponse } from 'node:http'
import type { InternalApiCredential } from '@pragmatic-tech-ai/pragmatic-component'
import { PlaneHttp } from '@pragmatic-tech-ai/pragmatic-platform-link'
import type { RelayRecord, RelaySnapshot } from './relay/relay-diagnostics.js'

/** The in-process relay state this front reads: the whole route table now, and the flight recorder's kept ring. */
export interface IRelayDiagnosticsSource
{
    Snapshot(): RelaySnapshot
    Recent(): readonly RelayRecord[]
}

/** The read's body: when it was taken, the route-table snapshot, and every record still in the ring (oldest first). */
export interface RelayDiagnosticsReading
{
    readonly At: number
    readonly Snapshot: RelaySnapshot
    readonly Recent: readonly RelayRecord[]
}

/**
 * The edge's authenticated read of the relay's own flight recorder: `GET /internal/v1/relay/diagnostics` returns the
 * live route-table snapshot and the kept record ring (the run-up to a wedge) as JSON, so the platform admin console can
 * surface relay state through a governed read instead of a SIGUSR2 on the box. It is read-only, holds no key and sees no
 * client bytes — the records are payload-free (hive subdomain names, counts, short reason codes, never a secret). The
 * same shared internal-API secret the edge authenticates its own calls to admin with gates it (the default link
 * bearer), so only a holder of that secret reads it; an absent or wrong bearer is 401, another method 405, another path
 * 404. It lives on the edge's one HTTP listener beside the other fronts; Caddy does not route `/internal/` publicly.
 */
export class RelayDiagnosticsFront
{
    public static readonly Path = '/internal/v1/relay/diagnostics'
    private static readonly QuerySeparator = '?'
    private static readonly AllowHeader = 'Allow'
    private static readonly CacheControlHeader = 'Cache-Control'
    private static readonly NoStore = 'no-store'
    private static readonly StatusOk = 200
    private static readonly StatusUnauthorized = 401
    private static readonly StatusMethodNotAllowed = 405
    private static readonly UnauthorizedBody = { error: 'unauthorized' }
    private static readonly MethodNotAllowedBody = { error: 'method not allowed' }

    public constructor(private readonly credential: InternalApiCredential, private readonly relay: IRelayDiagnosticsSource, private readonly now: () => number = () => Date.now())
    {
    }

    /** Whether the request is the relay-diagnostics path (and so this front's to answer, a wrong method included). */
    public static Owns(url: string): boolean
    {
        return RelayDiagnosticsFront.PathOf(url) === RelayDiagnosticsFront.Path
    }

    /** Answers a relay-diagnostics request; never throws. */
    public Handle(req: IncomingMessage, res: ServerResponse): void
    {
        const F = RelayDiagnosticsFront
        req.resume()
        if (req.method !== PlaneHttp.MethodGet)
        {
            res.setHeader(F.AllowHeader, PlaneHttp.MethodGet)
            F.Refuse(res, F.StatusMethodNotAllowed, F.MethodNotAllowedBody)
            return
        }
        if (!this.credential.MatchesAuthorization(req.headers.authorization))
        {
            F.Refuse(res, F.StatusUnauthorized, F.UnauthorizedBody)
            return
        }
        const reading: RelayDiagnosticsReading = { At: this.now(), Snapshot: this.relay.Snapshot(), Recent: this.relay.Recent() }
        res.setHeader(F.CacheControlHeader, F.NoStore)
        PlaneHttp.WriteJson(res, F.StatusOk, reading)
    }

    private static Refuse(res: ServerResponse, status: number, body: unknown): void
    {
        res.setHeader(RelayDiagnosticsFront.CacheControlHeader, RelayDiagnosticsFront.NoStore)
        PlaneHttp.WriteJson(res, status, body)
    }

    private static PathOf(url: string): string
    {
        return url.split(RelayDiagnosticsFront.QuerySeparator)[0] as string
    }
}
