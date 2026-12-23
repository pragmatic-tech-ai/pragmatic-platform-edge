import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { AgentTunnel } from '../agent-tunnel.js'
import { RelayDiagnostics } from '../relay-diagnostics.js'
import { TunnelTable } from '../tunnel-table.js'
import { FakeTunnelSocket } from './fake-tunnel-socket.js'

class TableWorld
{
    public static readonly A = 'acme.hives.pragmatic-tech.ai'
    public static readonly AIdp = 'acme-idp.hives.pragmatic-tech.ai'
    public readonly Table = new TunnelTable()

    public Tunnel(): { Socket: FakeTunnelSocket, Tunnel: AgentTunnel }
    {
        const socket = new FakeTunnelSocket()
        return { Socket: socket, Tunnel: new AgentTunnel(socket, []) }
    }
}

describe('TunnelTable', () =>
{
    it('routes an admitted name to its tunnel and answers ready with the names', () =>
    {
        const world = new TableWorld()
        const { Socket, Tunnel } = world.Tunnel()
        world.Table.Admit(Tunnel, [TableWorld.A, TableWorld.AIdp])
        assert.equal(world.Table.Route(TableWorld.A), Tunnel)
        assert.equal(world.Table.Route(TableWorld.AIdp), Tunnel)
        assert.equal(world.Table.Route('other.hives.pragmatic-tech.ai'), undefined)
        assert.deepEqual(Socket.ReadyNames(), [[TableWorld.A, TableWorld.AIdp]])
    })

    it('the newer tunnel for a name wins and the older one is told ready without it', () =>
    {
        const world = new TableWorld()
        const older = world.Tunnel()
        const newer = world.Tunnel()
        world.Table.Admit(older.Tunnel, [TableWorld.A, TableWorld.AIdp])
        world.Table.Admit(newer.Tunnel, [TableWorld.A])
        assert.equal(world.Table.Route(TableWorld.A), newer.Tunnel)
        assert.equal(world.Table.Route(TableWorld.AIdp), older.Tunnel)
        assert.deepEqual(older.Socket.ReadyNames().at(-1), [TableWorld.AIdp])
        older.Socket.Drop()
        assert.equal(world.Table.Route(TableWorld.A), newer.Tunnel, 'the old socket finally dropping does not take the name back')
        assert.equal(world.Table.Route(TableWorld.AIdp), undefined)
    })

    it('a dropped tunnel leaves its names unserved until an agent admits them again', async () =>
    {
        const world = new TableWorld()
        const first = world.Tunnel()
        world.Table.Admit(first.Tunnel, [TableWorld.A])
        first.Socket.Drop()
        assert.equal(world.Table.Route(TableWorld.A), undefined)
        assert.equal(world.Table.NameCount, 0)
        const second = world.Tunnel()
        world.Table.Admit(second.Tunnel, [TableWorld.A])
        assert.equal(world.Table.Route(TableWorld.A), second.Tunnel)
        assert.deepEqual(world.Table.Tunnels(), [second.Tunnel])
    })

    it('evicts a route so the name is unserved, and the agent re-admitting it restores the route', () =>
    {
        const world = new TableWorld()
        const first = world.Tunnel()
        world.Table.Admit(first.Tunnel, [TableWorld.A, TableWorld.AIdp])
        world.Table.Evict(TableWorld.A, first.Tunnel)
        assert.equal(world.Table.Route(TableWorld.A), undefined, 'the evicted name is unserved')
        assert.equal(world.Table.Route(TableWorld.AIdp), first.Tunnel, 'only the named route is evicted')
        world.Table.Admit(first.Tunnel, [TableWorld.A])
        assert.equal(world.Table.Route(TableWorld.A), first.Tunnel, 'the next hello re-admits the name')
    })

    it('evicts only while the route still points at that tunnel (a newer tunnel keeps the name)', () =>
    {
        const world = new TableWorld()
        const older = world.Tunnel()
        const newer = world.Tunnel()
        world.Table.Admit(older.Tunnel, [TableWorld.A])
        world.Table.Admit(newer.Tunnel, [TableWorld.A])
        world.Table.Evict(TableWorld.A, older.Tunnel)
        assert.equal(world.Table.Route(TableWorld.A), newer.Tunnel, 'an evict naming the older tunnel does not drop the newer route')
    })

    it('records an evicted event so each heal is visible in the log', () =>
    {
        const log: string[] = []
        const table = new TunnelTable(new RelayDiagnostics({ Log: line => log.push(line) }))
        const socket = new FakeTunnelSocket()
        const tunnel = new AgentTunnel(socket, [])
        table.Admit(tunnel, [TableWorld.A])
        table.Evict(TableWorld.A, tunnel)
        assert.ok(log.some(line => line.includes('evicted') && line.includes('name=' + TableWorld.A)), log.join(' | '))
    })
})
