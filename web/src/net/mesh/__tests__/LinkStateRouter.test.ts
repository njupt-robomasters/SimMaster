import { describe, expect, it } from 'vitest';
import { performance } from 'node:perf_hooks';
import {
  LinkStateRouter,
  MAX_FORWARD_TTL,
  MAX_MESH_NODES,
  canRelayCoreTraffic,
  packLsaBinary,
  unpackLsaBinary,
  type DeviceRelayClass,
  type ForwardPacketHeader,
  type LinkStateAdvertisement,
  type LinkTransportKind,
  type MeshNodeId,
  type MeshNodeRole,
} from '../index';

class SimulatedMeshNetwork {
  public readonly routers = new Map<MeshNodeId, LinkStateRouter>();

  public addNode(
    id: MeshNodeId,
    opts: { role?: MeshNodeRole; deviceClass?: DeviceRelayClass; isDualStack?: boolean; displayName?: string } = {}
  ): LinkStateRouter {
    const router = new LinkStateRouter(id, {
      role: opts.role,
      deviceClass: opts.deviceClass ?? 'desktop',
      isDualStack: opts.isDualStack ?? false,
      nowMs: 1000,
    });
    if (opts.displayName) router.setDisplayName(id, opts.displayName);
    this.routers.set(id, router);
    return router;
  }

  public connect(a: MeshNodeId, b: MeshNodeId, rttMs: number, transport: LinkTransportKind, nowMs = 1000): void {
    this.routers.get(a)!.upsertDirectNeighbor(b, rttMs, transport, nowMs);
    this.routers.get(b)!.upsertDirectNeighbor(a, rttMs, transport, nowMs);
  }

  public convergeGossip(nowMs = 1000): number {
    let deliveries = 0;
    const queue: Array<{ from: MeshNodeId; lsa: LinkStateAdvertisement }> = [];
    for (const [id, r] of this.routers) queue.push({ from: id, lsa: r.getLocalLsa() });
    while (queue.length > 0) {
      const { from, lsa } = queue.shift()!;
      const sender = this.routers.get(from);
      if (!sender) continue;
      for (const neighborId of sender.getDirectNeighbors().keys()) {
        const peer = this.routers.get(neighborId);
        if (!peer) continue;
        const res = peer.ingestLsa(lsa, nowMs);
        if (res.accepted) {
          deliveries++;
          if (res.shouldFlood) queue.push({ from: neighborId, lsa });
        }
      }
    }
    return deliveries;
  }

  public sendPacket(
    originId: MeshNodeId,
    targetId: MeshNodeId,
    packetId: number,
    ttl = MAX_FORWARD_TTL,
    nowMs = 1000
  ): { delivered: boolean; hops: MeshNodeId[]; dropReason?: string; retransmitUsed: boolean } {
    let curId: MeshNodeId = originId;
    let ingress: MeshNodeId | undefined;
    let header: ForwardPacketHeader = { ttl, originId, targetId, packetId, channel: 0, hops: 0 };
    const hops: MeshNodeId[] = [originId];
    let retransmitUsed = false;

    for (let guard = 0; guard < 16; guard++) {
      const router = this.routers.get(curId);
      if (!router) return { delivered: false, hops, dropReason: 'node-offline', retransmitUsed };
      const dec = router.decideForward(header, ingress, nowMs);
      if (dec.action === 'deliver') return { delivered: true, hops, retransmitUsed };
      if (dec.action === 'drop') return { delivered: false, hops, dropReason: dec.reason, retransmitUsed };
      if (dec.retransmit) retransmitUsed = true;
      expect(dec.rawPassthrough).toBe(true);
      ingress = curId;
      curId = dec.nextHopId;
      header = dec.outHeader;
      hops.push(curId);
    }
    return { delivered: false, hops, dropReason: 'guard-limit', retransmitUsed };
  }
}

describe('LinkStateRouter — Trusted Core Mesh V2 (Dynamic Scaling + Strict Role Isolation)', () => {
  it.each([
    { clean: 9, lossy: 5, intermediate: 'B', destination: 'C' },
    { clean: 5, lossy: 4, intermediate: 'C', destination: 'B' },
  ])('compares RTT bands after adding the final edge ($clean ms vs $lossy ms)', ({
    clean, lossy, intermediate, destination,
  }) => {
    const net = new SimulatedMeshNetwork();
    const a = net.addNode('A');
    for (const id of 'BCDT') net.addNode(id);
    net.connect('A', 'B', 2, 'lan');
    net.connect('B', 'D', clean - 2, 'lan');
    net.connect('A', 'C', 2, 'lan');
    a.upsertDirectNeighbor('C', 2, 'lan', 1000, 1);
    net.connect('C', 'D', lossy - 2, 'lan');
    net.connect('D', 'T', 2, 'lan');
    net.convergeGossip();
    const route = ['A', destination, 'D', 'T'];
    expect(a.getRoute('D')?.nextHopId).toBe(intermediate);
    expect(a.getTopologySnapshot().routes.get('T')?.path).toEqual(route);
    expect(net.sendPacket('A', 'T', 1).hops).toEqual(route);
    expect(net.routers.get('T')?.getRoute('A')?.path).toEqual([...route].reverse());
    expect(net.sendPacket('T', 'A', 2).hops).toEqual([...route].reverse());
  });

  it('keeps the sender’s stable tie-break after two relay legs without changing local routes', () => {
    const net = new SimulatedMeshNetwork();
    for (const id of 'ABCDFT') net.addNode(id);
    net.connect('T', 'F', 1, 'lan');
    net.connect('F', 'D', 1, 'lan');
    net.connect('D', 'B', 2, 'lan');
    net.connect('B', 'A', 3, 'lan');
    net.connect('D', 'C', 2, 'lan');
    net.connect('C', 'A', 2, 'lan');
    net.convergeGossip();
    const relay = net.routers.get('D')!;
    expect(relay.getRoute('A')?.nextHopId).toBe('C');
    const path = ['T', 'F', 'D', 'B', 'A'];
    expect(net.routers.get('T')?.getTopologySnapshot().routes.get('A')?.path).toEqual(path);
    expect(net.sendPacket('T', 'A', 1).hops).toEqual(path);
    expect(net.sendPacket('D', 'A', 2).hops).toEqual(['D', 'C', 'A']);
    expect(net.sendPacket('T', 'A', 3).hops).toEqual(path);
  });

  it('tracks a changed relay suffix even inside the sender’s hysteresis window', () => {
    const net = new SimulatedMeshNetwork();
    for (const id of 'ABCDTXY') net.addNode(id);
    net.connect('A', 'B', 70, 'lan');
    net.connect('B', 'C', 10, 'lan');
    net.connect('C', 'T', 20, 'lan');
    net.connect('B', 'D', 10, 'lan');
    net.connect('D', 'T', 30, 'lan');
    const check = (path: string, seq: number) => {
      net.convergeGossip();
      expect(net.routers.get('A')!.getTopologySnapshot().routes.get('T')?.path).toEqual([...path]);
      expect(net.sendPacket('A', 'T', seq).hops).toEqual([...path]);
    };
    check('ABCT', 1);
    net.connect('D', 'T', 14, 'lan');
    check('ABDT', 2);
    net.connect('A', 'X', 30, 'lan');
    net.connect('X', 'Y', 30, 'lan');
    net.connect('Y', 'T', 26, 'lan');
    check('AXYT', 3);
    // An unbranched previous suffix can still absorb a small improvement.
    net.connect('D', 'T', 2, 'lan');
    check('AXYT', 4);
  });

  it('keeps a second route to a relay when the cheaper path uses the whole TTL', () => {
    const net = new SimulatedMeshNetwork();
    for (const id of 'ABCDUXT') net.addNode(id);
    for (const [from, to] of ['AB', 'BC', 'CD', 'DU', 'UT']) net.connect(from, to, 2, 'lan');
    net.connect('A', 'X', 80, 'turn');
    net.connect('X', 'U', 80, 'turn');
    net.convergeGossip();
    expect(net.routers.get('A')!.getRoute('U')?.path).toEqual(['A', 'B', 'C', 'D', 'U']);
    expect(net.routers.get('A')!.getRoute('T')?.path).toEqual(['A', 'X', 'U', 'T']);
    expect(net.sendPacket('A', 'T', 42)).toMatchObject({ delivered: true, hops: ['A', 'X', 'U', 'T'] });
  });

  it('does not prune the previous frontier when a newer layer undercuts its relay cost', () => {
    const net = new SimulatedMeshNetwork();
    for (const id of 'ABCUXVT') net.addNode(id);
    for (const [from, to] of ['AB', 'BC', 'CU', 'UV', 'VT']) net.connect(from, to, 2, 'lan');
    net.connect('A', 'X', 80, 'turn');
    net.connect('X', 'U', 80, 'turn');
    net.convergeGossip();
    expect(net.routers.get('A')!.getRoute('U')?.path).toEqual(['A', 'B', 'C', 'U']);
    expect(net.routers.get('A')!.getRoute('T')?.path).toEqual(['A', 'X', 'U', 'V', 'T']);
    expect(net.sendPacket('A', 'T', 42)).toMatchObject({ delivered: true, hops: ['A', 'X', 'U', 'V', 'T'] });
  });

  it('1. bridges NAT4 IPv4-only <-> Dual-Stack PC <-> IPv6-only in 1 hop with zero TURN', () => {
    const net = new SimulatedMeshNetwork();
    const nodeA = net.addNode('A-nat4', { deviceClass: 'browser-pc' });
    net.addNode('B-bridge', { deviceClass: 'desktop', isDualStack: true });
    net.addNode('C-ipv6', { deviceClass: 'browser-pc' });
    nodeA.setDisplayName('B-bridge', '红4');

    net.connect('A-nat4', 'B-bridge', 20, 'ipv4-direct', 1000);
    net.connect('B-bridge', 'C-ipv6', 15, 'ipv6', 1000);
    net.convergeGossip(1000);

    const routeAC = nodeA.getRoute('C-ipv6')!;
    expect(routeAC.nextHopId).toBe('B-bridge');
    expect(routeAC.path).toEqual(['A-nat4', 'B-bridge', 'C-ipv6']);
    expect(routeAC.relayCount).toBe(1);
    expect(routeAC.estimatedRttMs).toBe(35);
    expect(routeAC.usesTurn).toBe(false);
    expect(routeAC.pathLabel).toBe('经[红4] 1跳 35ms');

    expect(net.sendPacket('A-nat4', 'C-ipv6', 101, 4, 1000)).toEqual({
      delivered: true, hops: ['A-nat4', 'B-bridge', 'C-ipv6'], retransmitUsed: false,
    });
    expect(net.sendPacket('C-ipv6', 'A-nat4', 102, 4, 1000).delivered).toBe(true);

    const snapA = nodeA.getTopologySnapshot();
    expect(snapA.peerLabels['B-bridge']).toBe('直连·IPv4 20ms');
    expect(snapA.peerLabels['C-ipv6']).toBe('经[红4] 1跳 35ms');
    expect(snapA.unreachableIds).toEqual([]);
    expect(snapA.edges.length).toBe(4);
    expect(snapA.edges.every((e) => e.bidirectional)).toBe(true);

    const lanNet = new SimulatedMeshNetwork();
    const l1 = lanNet.addNode('L1');
    lanNet.addNode('L2');
    lanNet.addNode('V6');
    lanNet.connect('L1', 'L2', 2, 'lan', 1000);
    lanNet.connect('L1', 'V6', 14, 'ipv6', 1000);
    lanNet.convergeGossip(1000);
    expect(l1.getTopologySnapshot().peerLabels['L2']).toBe('直连·LAN 2ms');
    expect(l1.getTopologySnapshot().peerLabels['V6']).toBe('直连·IPv6 14ms');
  });

  it('2. uses measured RTT instead of device class for equal relay counts', () => {
    const net = new SimulatedMeshNetwork();
    const nodeA = net.addNode('A', { deviceClass: 'browser-pc' });
    const phone = net.addNode('M-phone', { deviceClass: 'mobile', isDualStack: true });
    const pc = net.addNode('D-pc', { deviceClass: 'desktop', isDualStack: true });
    net.addNode('C', { deviceClass: 'browser-pc' });

    net.connect('A', 'M-phone', 8, 'ipv6', 1000);
    net.connect('M-phone', 'C', 8, 'ipv6', 1000);
    net.connect('A', 'D-pc', 28, 'ipv6', 1000);
    net.connect('D-pc', 'C', 28, 'ipv6', 1000);
    net.convergeGossip(1000);

    expect(nodeA.getRoute('C')?.nextHopId).toBe('M-phone');
    const tx = net.sendPacket('A', 'C', 201, 4, 1000);
    expect(tx.delivered).toBe(true);
    expect(tx.hops).toEqual(['A', 'M-phone', 'C']);
    expect(phone.getForwardStats().forwarded).toBe(1);
    expect(pc.getForwardStats().forwarded).toBe(0);

    pc.setLocalRelayLoad(10, 1100);
    net.addNode('D-pc2', { deviceClass: 'desktop', isDualStack: true });
    net.connect('A', 'D-pc2', 30, 'ipv6', 1100);
    net.connect('D-pc2', 'C', 30, 'ipv6', 1100);
    net.convergeGossip(1100);
    expect(nodeA.getRoute('C')?.nextHopId).toBe('M-phone');
    expect(nodeA.getTopologySnapshot().nodes.find(n => n.nodeId === 'D-pc')?.activeRelayFlows).toBe(10);

    nodeA.onNeighborTimeout('D-pc', 2600);
    nodeA.onNeighborTimeout('D-pc2', 2600);
    expect(nodeA.getRoute('C')?.nextHopId).toBe('M-phone');
  });

  it('orders healthy routes by relay count, then 5ms RTT band, loss and stable ID', () => {
    const net = new SimulatedMeshNetwork();
    const a = net.addNode('A');
    for (const id of ['B', 'C', 'D', 'E']) net.addNode(id);
    net.connect('A', 'B', 1, 'lan');
    net.connect('B', 'C', 1, 'lan');
    net.connect('C', 'E', 1, 'lan');
    net.connect('A', 'D', 50, 'ipv6');
    net.connect('D', 'E', 50, 'ipv6');
    net.convergeGossip();
    expect(a.getRoute('E')?.nextHopId).toBe('D');
    net.connect('B', 'E', 70, 'ipv6');
    a.upsertDirectNeighbor('B', 1, 'lan', 1000, 2);
    net.convergeGossip();
    expect(a.getRoute('E')?.nextHopId).toBe('B');
    net.connect('B', 'E', 100, 'ipv6');
    net.convergeGossip();
    expect(a.getRoute('E')?.nextHopId).toBe('D');
    a.upsertDirectNeighbor('B', 1, 'lan', 1000, 0);
    expect(a.getRoute('E')?.nextHopId).toBe('B');
    a.upsertDirectNeighbor('B', 1, 'lan', 1000, 3);
    expect(a.getRoute('E')?.nextHopId).toBe('D');
    net.connect('A', 'E', 180, 'lan');
    net.convergeGossip();
    expect(a.getRoute('E')?.relayCount).toBe(0);
  });

  it('3. drops transient looping packets cleanly at TTL == 0 (TTL <= 4) plus dedup & Split-Horizon', () => {
    const r1 = new LinkStateRouter('R1', { nowMs: 1000 });
    const r2 = new LinkStateRouter('R2', { nowMs: 1000 });
    const r3 = new LinkStateRouter('R3', { nowMs: 1000 });
    const r4 = new LinkStateRouter('R4', { nowMs: 1000 });
    const makeLsa = (originId: MeshNodeId, peers: MeshNodeId[]): LinkStateAdvertisement => ({
      originId, originTag: r1.registerNodeTag(originId), seq: 1, deviceClass: 'desktop', activeRelayFlows: 0,
      isDualStack: true, isBackgroundTab: false, urgent: false, lsaTtl: 6, timestampMs: 1000,
      neighbors: peers.map((p) => ({
        neighborId: p, neighborTag: r1.registerNodeTag(p), rttMs: 5, transport: 'lan', lossTier: 0,
      })),
    });

    r1.upsertDirectNeighbor('R2', 5, 'lan', 1000);
    r1.ingestLsa(makeLsa('R2', ['R1', 'Z']), 1000); r1.ingestLsa(makeLsa('Z', ['R2']), 1000);
    r2.upsertDirectNeighbor('R3', 5, 'lan', 1000);
    r2.ingestLsa(makeLsa('R3', ['R2', 'Z']), 1000); r2.ingestLsa(makeLsa('Z', ['R3']), 1000);
    r3.upsertDirectNeighbor('R4', 5, 'lan', 1000);
    r3.ingestLsa(makeLsa('R4', ['R3', 'Z']), 1000); r3.ingestLsa(makeLsa('Z', ['R4']), 1000);
    r4.upsertDirectNeighbor('R1', 5, 'lan', 1000);
    r4.ingestLsa(makeLsa('R1', ['R4', 'Z']), 1000); r4.ingestLsa(makeLsa('Z', ['R1']), 1000);

    const ring = new Map<MeshNodeId, LinkStateRouter>([['R1', r1], ['R2', r2], ['R3', r3], ['R4', r4]]);
    let cur = 'R1', ingress = 'X', steps = 0, dropReason = '';
    let hdr: ForwardPacketHeader = { ttl: 4, originId: 'X', targetId: 'Z', packetId: 777, channel: 0, hops: 1 };
    while (steps < 10) {
      const dec = ring.get(cur)!.decideForward(hdr, ingress, 1000);
      if (dec.action === 'drop') { dropReason = dec.reason; break; }
      expect(dec.action).toBe('forward');
      if (dec.action === 'forward') { steps++; ingress = cur; cur = dec.nextHopId; hdr = dec.outHeader; }
    }
    expect(steps).toBe(3);
    expect(cur).toBe('R4');
    expect(hdr.ttl).toBe(1);
    expect(dropReason).toBe('ttl-expired');
    expect(r4.getForwardStats().droppedTtlExpired).toBe(1);

    expect(r1.decideForward({ ttl: 5, originId: 'X', targetId: 'Z', packetId: 778 }, 'X')).toEqual({ action: 'drop', reason: 'invalid-ttl' });
    expect(r1.decideForward({ ttl: 0, originId: 'X', targetId: 'Z', packetId: 779 }, 'X')).toEqual({ action: 'drop', reason: 'ttl-expired' });
    expect(r1.decideForward({ ttl: 3, originId: 'X', targetId: 'Z', packetId: 777 }, 'X')).toEqual({ action: 'drop', reason: 'duplicate' });
    expect(r1.decideForward({ ttl: 3, originId: 'X', targetId: 'Z', packetId: 780 }, 'R2')).toEqual({ action: 'drop', reason: 'split-horizon-loop' });
  });

  it('4. performs fast failover (< 2s) when active relay dies, switching to backup relay or TURN', () => {
    const net = new SimulatedMeshNetwork();
    const nodeA = net.addNode('A', { deviceClass: 'browser-pc' });
    net.addNode('R-primary', { deviceClass: 'desktop', isDualStack: true });
    net.addNode('R-backup', { deviceClass: 'desktop', isDualStack: true });
    const nodeC = net.addNode('C', { deviceClass: 'browser-pc' });

    net.connect('A', 'R-primary', 10, 'ipv6', 1000);
    net.connect('R-primary', 'C', 10, 'ipv6', 1000);
    net.connect('A', 'R-backup', 25, 'ipv4-direct', 1000);
    net.connect('R-backup', 'C', 25, 'ipv4-direct', 1000);
    net.connect('A', 'C', 62, 'turn', 1000);
    net.convergeGossip(1000);

    expect(nodeA.getRoute('C')?.nextHopId).toBe('R-primary');
    expect(nodeA.getRoute('C')?.usesTurn).toBe(false);

    nodeA.recordNeighborHeartbeat('R-backup', 2400);
    nodeA.recordNeighborHeartbeat('C', 2400);
    nodeC.recordNeighborHeartbeat('R-backup', 2400);
    nodeC.recordNeighborHeartbeat('A', 2400);

    const sweepA = nodeA.sweepTimeouts(2500);
    const sweepC = nodeC.sweepTimeouts(2500);
    expect(sweepA.timedOutNeighbors).toEqual(['R-primary']);
    expect(sweepC.timedOutNeighbors).toEqual(['R-primary']);
    expect(sweepA.updatedLocalLsa?.urgent).toBe(true);
    expect(nodeA.getRoute('C')?.nextHopId).toBe('R-backup');

    net.routers.delete('R-primary');
    net.convergeGossip(2550);
    expect(net.sendPacket('A', 'C', 401, 4, 2550)).toEqual({
      delivered: true, hops: ['A', 'R-backup', 'C'], retransmitUsed: false,
    });

    expect(nodeA.onNeighborTimeout('R-backup', 3000)?.urgent).toBe(true);
    expect(nodeA.getRoute('C')?.nextHopId).toBe('C');
    expect(nodeA.getRoute('C')?.usesTurn).toBe(true);
    expect(nodeA.getTopologySnapshot().peerLabels['C']).toBe('TURN 62ms');
    expect(nodeA.sweepTimeouts(10000).expiredLsaOrigins).toContain('R-primary');
  });

  it('5. dynamically scales to 64 core nodes (no 16/32 cap) with sub-millisecond routing and binary LSA round-trip', () => {
    expect(MAX_MESH_NODES).toBe(Number.POSITIVE_INFINITY);

    const N = 64;
    const nodeIds = Array.from({ length: N }, (_, i) => `core-${String(i).padStart(2, '0')}`);
    const roles: readonly MeshNodeRole[] = ['host', 'admin', 'player'];
    const routers = nodeIds.map(
      (id, i) => new LinkStateRouter(id, {
        role: i === 0 ? 'host' : i <= 3 ? 'admin' : roles[2],
        deviceClass: i % 7 === 0 ? 'mobile' : i % 2 === 0 ? 'desktop' : 'browser-pc',
        isDualStack: i % 3 === 0,
        nowMs: 1000,
      })
    );

    // Connect a rich 64-node mesh (sparse ring + chords + hub bridges, plus > 20 neighbors on core-00)
    const transports: readonly LinkTransportKind[] = ['lan', 'ipv6', 'ipv4-direct'];
    for (let i = 0; i < N; i++) {
      for (const offset of [1, 2, 5, 11, 23]) {
        const j = (i + offset) % N;
        if (i === j) continue;
        const rtt = 6 + ((i * 7 + j * 13) % 35);
        const tr = transports[(i + j) % transports.length];
        routers[i].upsertDirectNeighbor(nodeIds[j], rtt, tr, 1000);
        routers[j].upsertDirectNeighbor(nodeIds[i], rtt, tr, 1000);
      }
    }
    // Give core-01 24 direct neighbors to prove binary LSA handles > 15 neighbors cleanly
    for (let k = 2; k <= 25; k++) {
      routers[1].upsertDirectNeighbor(nodeIds[k], 10 + (k % 12), 'ipv6', 1000);
      routers[k].upsertDirectNeighbor(nodeIds[1], 10 + (k % 12), 'ipv6', 1000);
    }

    const target = routers[0];
    expect(target.getBufferCapacity()).toBe(16); // starts compact before ingesting 63 remote LSAs
    for (const r of routers) target.registerNodeTag(r.selfId, r.selfTag);

    for (let i = 1; i < N; i++) {
      const orig = routers[i].getLocalLsa();
      const packed = packLsaBinary(orig);
      expect(packed.byteLength).toBe(12 + orig.neighbors.length * 4);
      const unpacked = unpackLsaBinary(packed, target.getTagDirectory(), 1000)!;
      expect(unpacked.originId).toBe(orig.originId);
      expect(unpacked.role).toBe(orig.role);
      expect(unpacked.seq).toBe(orig.seq);
      expect(unpacked.neighbors).toEqual(orig.neighbors);

      const res = target.ingestLsaBinary(packed, 1000);
      expect(res.accepted).toBe(true);
      expect(target.ingestLsaBinary(packed, 1005).reason).toBe('stale-or-duplicate');
    }

    expect(target.getBufferCapacity()).toBeGreaterThanOrEqual(64);
    expect(target.getTrustedCoreNodeIds()).toHaveLength(64);
    expect(target.getRoutingTable().size).toBe(N - 1);
    expect(target.getTopologySnapshot().unreachableIds).toEqual([]);

    // Benchmark 64-node routing (500 recomputations) -> sub-millisecond average
    for (let i = 0; i < 50; i++) target.recomputeRoutes(1000);
    const iters = 500;
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) target.recomputeRoutes(1000);
    const avgMs = (performance.now() - t0) / iters;
    expect(avgMs).toBeLessThan(1.0);
  });

  it('6. strictly forbids low-RTT spectator nodes from ever acting as Core Mesh multi-hop relays', () => {
    expect(canRelayCoreTraffic('host')).toBe(true);
    expect(canRelayCoreTraffic('admin')).toBe(true);
    expect(canRelayCoreTraffic('player')).toBe(true);
    expect(canRelayCoreTraffic(undefined)).toBe(true); // backward-compatible default = 'player'
    expect(canRelayCoreTraffic('spectator')).toBe(false);

    // Scenario A: Spectator is the ONLY low-RTT bridge (1ms + 1ms) between Player A and Player B -> MUST NOT route!
    const net = new SimulatedMeshNetwork();
    const playerA = net.addNode('player-A', { role: 'player', deviceClass: 'browser-pc' });
    const specFast = net.addNode('spec-fast', { role: 'spectator', deviceClass: 'desktop', isDualStack: true });
    net.addNode('player-B', { role: 'player', deviceClass: 'browser-pc' });

    net.connect('player-A', 'spec-fast', 1, 'lan', 1000);
    net.connect('spec-fast', 'player-B', 1, 'lan', 1000);
    net.convergeGossip(1000);

    expect(playerA.getRoute('player-B')).toBeUndefined();
    expect(playerA.getTopologySnapshot().unreachableIds).toContain('player-B');
    expect(playerA.getSpectatorNodeIds()).toEqual(['spec-fast']);
    expect(playerA.getTrustedCoreNodeIds()).toEqual(['player-A', 'player-B']);

    // Forwarding-plane guard: spectator drops any transit packet between players, but still accepts packets for itself
    const transitDrop = specFast.decideForward(
      { ttl: 4, originId: 'player-A', targetId: 'player-B', packetId: 901, channel: 0, hops: 1 },
      'player-A',
      1000
    );
    expect(transitDrop).toEqual({ action: 'drop', reason: 'spectator-relay-forbidden' });
    expect(specFast.getForwardStats().droppedRoleForbidden).toBe(1);
    expect(
      specFast.decideForward({ ttl: 4, originId: 'player-A', targetId: 'spec-fast', packetId: 902, channel: 0, hops: 1 }, 'player-A', 1000).action
    ).toBe('deliver');

    // Scenario B: Adding a high-latency TURN direct link (90ms) still beats 2ms spectator bridge!
    net.connect('player-A', 'player-B', 90, 'turn', 1100);
    net.convergeGossip(1100);
    expect(playerA.getRoute('player-B')?.path).toEqual(['player-A', 'player-B']);
    expect(playerA.getRoute('player-B')?.usesTurn).toBe(true);

    // Scenario C: Adding a trusted `admin` (40ms + 40ms) immediately relays core traffic cleanly while ignoring 1ms spectator
    const adminNode = net.addNode('admin-ref', { role: 'admin', deviceClass: 'desktop', isDualStack: true });
    net.connect('player-A', 'admin-ref', 40, 'ipv6', 1200);
    net.connect('admin-ref', 'player-B', 40, 'ipv6', 1200);
    net.convergeGossip(1200);

    expect(playerA.getRoute('player-B')?.path).toEqual(['player-A', 'admin-ref', 'player-B']);
    expect(net.sendPacket('player-A', 'player-B', 903, 4, 1200)).toEqual({
      delivered: true, hops: ['player-A', 'admin-ref', 'player-B'], retransmitUsed: false,
    });
    expect(adminNode.getForwardStats().forwarded).toBe(1);
    expect(specFast.getForwardStats().forwarded).toBe(0);

    // Scenario D: Promoting spec-fast -> 'admin' grants relay eligibility; demoting back -> 'spectator' immediately revokes it
    const promoteLsa = specFast.setLocalRole('admin', 1300);
    expect(promoteLsa.urgent).toBe(true);
    net.convergeGossip(1300);
    expect(playerA.getRoute('player-B')?.path).toEqual(['player-A', 'spec-fast', 'player-B']);

    specFast.setLocalRole('spectator', 1400);
    net.convergeGossip(1400);
    expect(playerA.getRoute('player-B')?.path).toEqual(['player-A', 'admin-ref', 'player-B']);
  });
});
