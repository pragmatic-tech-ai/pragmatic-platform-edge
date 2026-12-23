import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { AgentTunnel } from '../agent-tunnel.js'
import { RelayDiagnostics, RelayEvent } from '../relay-diagnostics.js'
import { TunnelTable } from '../tunnel-table.js'
import { FakeTunnelSocket } from './fake-tunnel-socket.js'

describe('RelayDiagnostics', () =>
{
    it('mints a stable id per tunnel instance', () =>
    {
        const diagnostics = new RelayDiagnostics({ Log: () => undefined })
        const a = {}
        const b = {}
        const first = diagnostics.IdOf(a)
        assert.equal(diagnostics.IdOf(a), first, 'the same object keeps its id')
        assert.notEqual(diagnostics.IdOf(b), first, 'a different object gets a different id')
    })

    it('keeps every record in the ring and writes each as a payload-free line', () =>
    {
        const log: string[] = []
        const diagnostics = new RelayDiagnostics({ Log: line => log.push(line) })
        diagnostics.Record(RelayEvent.Served, { Name: 'acme.hives.pragmatic-tech.ai', Tunnel: 't1' })
        assert.equal(diagnostics.Recent().length, 1)
        assert.equal(diagnostics.Recent()[0]?.Event, RelayEvent.Served)
        assert.ok(log[0]?.startsWith('[relay] served '))
        assert.ok(log[0]?.includes('name=acme.hives.pragmatic-tech.ai'))
        assert.ok(log[0]?.includes('tunnel=t1'))
    })

    it('drops the oldest records past its capacity but never stops writing lines', () =>
    {
        const log: string[] = []
        const diagnostics = new RelayDiagnostics({ Log: line => log.push(line), Capacity: 3, LogLinesPerWindow: 1000 })
        for (let index = 0; index < 5; index += 1)
        {
            diagnostics.Record(RelayEvent.Served, { Name: 'n' + String(index) })
        }
        assert.equal(diagnostics.Recent().length, 3, 'ring holds only the capacity')
        assert.equal(diagnostics.Recent()[0]?.Name, 'n2', 'the oldest were dropped')
        assert.equal(log.length, 5, 'every record was still logged')
    })

    it('caps rate-limited lines per window and reports how many it left out, but never caps a trusted event', () =>
    {
        let now = 1_000
        const log: string[] = []
        const diagnostics = new RelayDiagnostics({ Log: line => log.push(line), Now: () => now, LogLinesPerWindow: 2, LogWindowMs: 10 })
        for (let index = 0; index < 5; index += 1)
        {
            diagnostics.Record(RelayEvent.Unserved, { Name: 'n' + String(index) })
        }
        assert.equal(log.length, 2, 'only the per-window cap is written')
        diagnostics.Record(RelayEvent.Admitted, { Tunnel: 't1', Count: 2 }, false)
        assert.ok(log.at(-1)?.includes('admitted'), 'a trusted event bypasses the cap')
        now += 10
        diagnostics.Record(RelayEvent.Unserved, { Name: 'again' })
        assert.ok(log.some(line => line.includes('suppressed count=3')), log.join(' | '))
    })

    it('dumps the whole ring and a snapshot on demand, bypassing the cap', () =>
    {
        const log: string[] = []
        const diagnostics = new RelayDiagnostics({ Log: line => log.push(line), LogLinesPerWindow: 0 })
        diagnostics.Record(RelayEvent.Unserved, { Name: 'a' })
        diagnostics.Record(RelayEvent.Unserved, { Name: 'b' })
        assert.equal(log.length, 0, 'the cap suppressed the live lines')
        diagnostics.DumpRing()
        assert.equal(log.length, 2, 'the dump wrote both records')
        diagnostics.Dump({ At: 0, Tunnels: [{ Id: 't1', Names: ['acme.hives.pragmatic-tech.ai'], Streams: 1, Closed: false }], Routes: { 'acme.hives.pragmatic-tech.ai': 't1' } })
        assert.ok(log.at(-1)?.includes('snapshot tunnels=1'))
        assert.ok(log.at(-1)?.includes('acme.hives.pragmatic-tech.ai=t1'))
    })
})

describe('TunnelTable snapshot', () =>
{
    it('renders every route and each tunnel with its names and stream count', () =>
    {
        const diagnostics = new RelayDiagnostics({ Log: () => undefined })
        const table = new TunnelTable(diagnostics)
        const socket = new FakeTunnelSocket()
        const tunnel = new AgentTunnel(socket, [])
        table.Admit(tunnel, ['acme.hives.pragmatic-tech.ai', 'acme-idp.hives.pragmatic-tech.ai'])
        const snapshot = table.Snapshot()
        assert.equal(snapshot.Tunnels.length, 1)
        const id = diagnostics.IdOf(tunnel)
        assert.equal(snapshot.Routes['acme.hives.pragmatic-tech.ai'], id)
        assert.equal(snapshot.Routes['acme-idp.hives.pragmatic-tech.ai'], id)
        assert.deepEqual([...snapshot.Tunnels[0]!.Names].sort(), ['acme-idp.hives.pragmatic-tech.ai', 'acme.hives.pragmatic-tech.ai'])
        assert.equal(snapshot.Tunnels[0]!.Closed, false)
    })
})
