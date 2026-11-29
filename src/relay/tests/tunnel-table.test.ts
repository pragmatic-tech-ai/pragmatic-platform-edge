import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { AgentTunnel } from '../agent-tunnel.js'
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
})
