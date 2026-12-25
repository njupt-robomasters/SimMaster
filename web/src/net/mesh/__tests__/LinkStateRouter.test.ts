import { describe, expect, it } from 'vitest';
import { performance } from 'node:perf_hooks';
import {
  LinkStateRouter,
  MAX_FORWARD_TTL,
  packLsaBinary,
  unpackLsaBinary,
  type DeviceRelayClass,
  type ForwardPacketHeader,
  type LinkStateAdvertisement,
  type LinkTransportKind,
  type MeshNodeId,
} from '../index';

class SimulatedMeshNetwork {
  public readonly routers = new Map<MeshNodeId, LinkStateRouter>();

  public addNode(
    id: MeshNodeId,
    opts: { deviceClass?: DeviceRelayClass; isDualStack?: boolean; displayName?: string } = {}
  ): LinkStateRouter {
    const router = new LinkStateRouter(id, {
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

describe('LinkStateRouter — EasyTier-Style Multi-Hop Overlay Mesh Prototype', () => {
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

    const tx = net.sendPacket('A-nat4', 'C-ipv6', 101, 4, 1000);
    expect(tx).toEqual({ delivered: true, hops: ['A-nat4', 'B-bridge', 'C-ipv6'], retransmitUsed: false });
    expect(net.sendPacket('C-ipv6', 'A-nat4', 102, 4, 1000).delivered).toBe(true);

    const snapA = nodeA.getTopologySnapshot();
    expect(snapA.peerLabels['B-bridge']).toBe('直连·IPv4 20ms');
    expect(snapA.peerLabels['C-ipv6']).toBe('经[红4] 1跳 35ms');
    expect(snapA.unreachableIds).toEqual([]);
    expect(snapA.edges.length).toBe(4);
    expect(snapA.edges.every((e) => e.bidirectional)).toBe(true);

    // Direct LAN & IPv6 labels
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

  it('2. avoids relaying through low-RTT mobile phone when a desktop PC bridge exists', () => {
    const net = new SimulatedMeshNetwork();
    const nodeA = net.addNode('A', { deviceClass: 'browser-pc' });
    const phone = net.addNode('M-phone', { deviceClass: 'mobile', isDualStack: true });
    const pc = net.addNode('D-pc', { deviceClass: 'desktop', isDualStack: true });
    net.addNode('C', { deviceClass: 'browser-pc' });

    // Mobile has much lower raw RTT (8+8=16ms) than desktop PC (28+28=56ms)
    net.connect('A', 'M-phone', 8, 'ipv6', 1000);
    net.connect('M-phone', 'C', 8, 'ipv6', 1000);
    net.connect('A', 'D-pc', 28, 'ipv6', 1000);
    net.connect('D-pc', 'C', 28, 'ipv6', 1000);
    net.convergeGossip(1000);

    expect(nodeA.getRoute('C')?.nextHopId).toBe('D-pc');
    const tx = net.sendPacket('A', 'C', 201, 4, 1000);
    expect(tx.delivered).toBe(true);
    expect(tx.hops).toEqual(['A', 'D-pc', 'C']);
    expect(phone.getForwardStats().forwarded).toBe(0);
    expect(pc.getForwardStats().forwarded).toBe(1);

    // High relay load shifts traffic to an idle second desktop PC
    pc.setLocalRelayLoad(10, 1100);
    net.addNode('D-pc2', { deviceClass: 'desktop', isDualStack: true });
    net.connect('A', 'D-pc2', 30, 'ipv6', 1100);
    net.connect('D-pc2', 'C', 30, 'ipv6', 1100);
    net.convergeGossip(1100);
    expect(nodeA.getRoute('C')?.nextHopId).toBe('D-pc2');

    // Only when all PC bridges disappear does traffic fall back to mobile
    nodeA.onNeighborTimeout('D-pc', 2600);
    nodeA.onNeighborTimeout('D-pc2', 2600);
    expect(nodeA.getRoute('C')?.nextHopId).toBe('M-phone');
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

    // Artificially stale bidirectional LSDB snapshots forming a 4-node cycle: R1 -> R2 -> R3 -> R4 -> R1
    r1.upsertDirectNeighbor('R2', 5, 'lan', 1000);
    r1.ingestLsa(makeLsa('R2', ['R1', 'Z']), 1000); r1.ingestLsa(makeLsa('Z', ['R2']), 1000);
    r2.upsertDirectNeighbor('R3', 5, 'lan', 1000);
    r2.ingestLsa(makeLsa('R3', ['R2', 'Z']), 1000); r2.ingestLsa(makeLsa('Z', ['R3']), 1000);
    r3.upsertDirectNeighbor('R4', 5, 'lan', 1000);
    r3.ingestLsa(makeLsa('R4', ['R3', 'Z']), 1000); r3.ingestLsa(makeLsa('Z', ['R4']), 1000);
    r4.upsertDirectNeighbor('R1', 5, 'lan', 1000);
    r4.ingestLsa(makeLsa('R1', ['R4', 'Z']), 1000); r4.ingestLsa(makeLsa('Z', ['R1']), 1000);

    const ring = new Map<MeshNodeId, LinkStateRouter>([['R1', r1], ['R2', r2], ['R3', r3], ['R4', r4]]);
    let cur = 'R1';
    let ingress = 'X';
    let hdr: ForwardPacketHeader = { ttl: 4, originId: 'X', targetId: 'Z', packetId: 777, channel: 0, hops: 1 };
    let steps = 0;
    let dropReason = '';
    while (steps < 10) {
      const dec = ring.get(cur)!.decideForward(hdr, ingress, 1000);
      if (dec.action === 'drop') { dropReason = dec.reason; break; }
      expect(dec.action).toBe('forward');
      if (dec.action === 'forward') { steps++; ingress = cur; cur = dec.nextHopId; hdr = dec.outHeader; }
    }
    expect(steps).toBe(3); // R1(4->3) -> R2(3->2) -> R3(2->1) -> R4 sees ttl=1 -> nextTtl=0 -> drop!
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

    // R-primary goes silent at t=1000; surviving links heartbeat at t=2400
    nodeA.recordNeighborHeartbeat('R-backup', 2400);
    nodeA.recordNeighborHeartbeat('C', 2400);
    nodeC.recordNeighborHeartbeat('R-backup', 2400);
    nodeC.recordNeighborHeartbeat('A', 2400);

    // At t=2500 (1500ms < 2000ms), sweepTimeouts immediately prunes R-primary & switches to R-backup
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

    // Killing R-backup via onNeighborTimeout immediately falls back to TURN 62ms
    expect(nodeA.onNeighborTimeout('R-backup', 3000)?.urgent).toBe(true);
    expect(nodeA.getRoute('C')?.nextHopId).toBe('C');
    expect(nodeA.getRoute('C')?.usesTurn).toBe(true);
    expect(nodeA.getTopologySnapshot().peerLabels['C']).toBe('TURN 62ms');

    // Remote stale LSA expires cleanly after lsaExpireMs (6500ms)
    expect(nodeA.sweepTimeouts(10000).expiredLsaOrigins).toContain('R-primary');
  });

  it('5. runs 16-node dense mesh Dijkstra < 1ms and round-trips compact binary LSAs', () => {
    const N = 16;
    const nodeIds = Array.from({ length: N }, (_, i) => `player-${String(i).padStart(2, '0')}`);
    const routers = nodeIds.map(
      (id, i) => new LinkStateRouter(id, {
        deviceClass: i % 5 === 0 ? 'mobile' : i % 2 === 0 ? 'desktop' : 'browser-pc',
        isDualStack: i % 3 === 0,
        nowMs: 1000,
      })
    );

    const transports: readonly LinkTransportKind[] = ['lan', 'ipv6', 'ipv4-direct', 'turn'];
    for (let i = 0; i < N; i++) {
      for (let j = i + 1; j < N; j++) {
        const rtt = 5 + ((i * 7 + j * 13) % 45);
        const transport = transports[(i + j) % transports.length];
        routers[i].upsertDirectNeighbor(nodeIds[j], rtt, transport, 1000);
        routers[j].upsertDirectNeighbor(nodeIds[i], rtt, transport, 1000);
      }
    }

    const target = routers[0];
    expect(new Set(routers.map((r) => r.selfTag)).size).toBe(N);

    for (let i = 1; i < N; i++) {
      const orig = routers[i].getLocalLsa();
      const packed = packLsaBinary(orig);
      expect(packed.byteLength).toBe(72); // 12 + 15*4 <= 128 B at max neighbors
      const unpacked = unpackLsaBinary(packed, target.getTagDirectory(), 1000)!;
      expect(unpacked.originId).toBe(orig.originId);
      expect(unpacked.seq).toBe(orig.seq);
      expect(unpacked.deviceClass).toBe(orig.deviceClass);
      expect(unpacked.activeRelayFlows).toBe(orig.activeRelayFlows);
      expect(unpacked.neighbors).toEqual(orig.neighbors);

      expect(target.ingestLsaBinary(packed, 1000).accepted).toBe(true);
      expect(target.ingestLsaBinary(packed, 1005).reason).toBe('stale-or-duplicate');
    }

    // Typical 9-neighbor LSA stays <= 64 bytes
    const typical = new LinkStateRouter('typical-0', { nowMs: 1000 });
    for (let k = 1; k <= 9; k++) typical.upsertDirectNeighbor(`typical-${k}`, 10 + k, 'ipv6', 1000);
    expect(packLsaBinary(typical.getLocalLsa()).byteLength).toBe(48);

    // 16-node dense mesh Dijkstra benchmark (1,000 recomputations)
    expect(target.getRoutingTable().size).toBe(N - 1);
    for (let i = 0; i < 100; i++) target.recomputeRoutes(1000);
    const iters = 1000;
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) target.recomputeRoutes(1000);
    const avgMs = (performance.now() - t0) / iters;
    expect(avgMs).toBeLessThan(1.0);
    expect(avgMs).toBeLessThan(0.2);
  });
});
