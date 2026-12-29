import { describe, expect, it } from 'vitest';
import type { DataChannelIndex } from '@/contracts';
import type { LinkTransportKind, MeshNodeRole } from '../OverlayTopologyModel';
import { OverlayRelayPlane, encodeRelayUnicastFrame, tryDecodeOverlayFrame } from '../OverlayRelayPlane';

function triangle(direct: LinkTransportKind = 'turn', relayRole: MeshNodeRole = 'player', legMs = 7, verified = true) {
  const blocked = new Set<string>();
  const pending: Array<() => void> = [];
  const hops: string[] = [];
  const received: string[] = [];
  const peers = new Map<string, OverlayRelayPlane>();
  const add = (id: string, role: MeshNodeRole) => {
    const peer = new OverlayRelayPlane({
      selfPeerId: id, role, deviceClass: 'desktop', enableTimers: false, nowFn: () => 100,
      callbacks: {
        isIngressRelayAllowed: (relay, other) => verified || relay !== 'c' || relay === other,
        sendDirectBytes: (ch, bytes, to) => {
          if (blocked.has(id + '>' + to)) return;
          if (tryDecodeOverlayFrame(bytes, 100)?.kind === 'unicast') hops.push(id + '>' + to);
          pending.push(() => peers.get(to)!.handleInboundBytes(id, ch, bytes));
        },
        deliverInnerBytes: (from, ch, bytes) => received.push([from, id, ch, ...bytes].join(':')),
      },
    });
    peers.set(id, peer);
    return peer;
  };
  const flush = () => {
    while (pending.length) pending.shift()!();
  };
  const link = (a: OverlayRelayPlane, b: OverlayRelayPlane, ms: number, tr: LinkTransportKind) => {
    a.onDirectPeerJoin(b.selfPeerId, ms, tr);
    b.onDirectPeerJoin(a.selfPeerId, ms, tr);
    flush();
  };
  const a = add('a', 'host'), b = add('b', 'player'), c = add('c', relayRole);
  link(a, b, 30, direct);
  link(a, c, legMs, 'lan');
  link(c, b, legMs, 'lan');
  return { a, b, c, link, flush, hops, received, blocked };
}

const payload = Uint8Array.of(7, 42);
const relayed = (packetId: number, channel: DataChannelIndex = 1) =>
  encodeRelayUnicastFrame({ channel, packetId, originId: 'a', targetId: 'b', hops: 2, ttl: 3, payload });

describe('TURN neighbor with a cheaper teammate route', () => {
  it('uses the selected teammate in both directions once, keeping the direct link for immediate fallback', () => {
    const { a, b, c, flush, received, hops } = triangle();
    expect(a.getTopologySnapshot().routes.get('b')?.path).toEqual(['a', 'c', 'b']);
    expect(a.sendIndirectUnicast(1, payload, 'b')).toBe(true);
    expect(b.sendIndirectUnicast(2, payload, 'a')).toBe(true);
    expect(a.broadcastToIndirectPeers(1, payload)).toBe(0);
    flush();
    expect(hops).toEqual(['a>c', 'b>c', 'c>b', 'c>a']);
    expect(received).toEqual(['a:b:1:7:42', 'b:a:2:7:42']);
    c.onDirectPeerLeave('b');
    b.onDirectPeerLeave('c');
    flush();
    expect(a.hasDirectPeer('b')).toBe(true);
    expect(a.sendIndirectUnicast(1, payload, 'b')).toBe(false);
    expect(b.sendIndirectUnicast(2, payload, 'a')).toBe(false);
  });

  it('promotes a late bilateral LAN path immediately and uses its actual label despite a slower RTT', () => {
    const { a, b, c, flush } = triangle();
    expect(a.sendIndirectUnicast(1, payload, 'b')).toBe(true);
    flush();
    c.tickMaintenance();
    flush();
    expect(a.getTopologySnapshot().nodes.find(n => n.nodeId === 'c')?.activeRelayFlows).toBe(1);
    a.onDirectPeerRttUpdate('b', 60, 'lan-direct');
    b.onDirectPeerRttUpdate('a', 60, 'lan-direct');
    flush();
    expect(a.getTopologySnapshot().routes.get('b')?.path).toEqual(['a', 'b']);
    expect(a.getTopologySnapshot().peerLabels.b).toBe('直连·LAN 60ms');
    expect(a.getAllReachablePeerRtts().b).toBe(60);
    expect(a.sendIndirectUnicast(1, payload, 'b')).toBe(false);
  });

  it('does not count a stale getStats sample as direct activity', () => {
    const { a } = triangle('lan');
    a.onDirectPeerRttUpdate('b', 160, 'lan-direct');
    a.tickMaintenance(6200, false);
    expect(a.isDegradedDirectPeer('b')).toBe(true);
  });

  it('cuts a one-way direct edge despite inbound traffic, and heals after bilateral acknowledgement', () => {
    const { a, b, c, flush, blocked } = triangle('lan');
    blocked.add('a>b');
    for (let i = 0; i < 4; i++) {
      a.tickMaintenance();
      c.tickMaintenance();
      b.tickMaintenance();
      flush();
    }
    expect(a.isDirectUnavailable('b')).toBe(true);
    expect(a.getTopologySnapshot().routes.get('b')?.path).toEqual(['a', 'c', 'b']);
    expect(a.sendIndirectUnicast(1, payload, 'b')).toBe(true);
    blocked.clear();
    for (let i = 0; i < 3; i++) {
      b.tickMaintenance();
      c.tickMaintenance();
      a.tickMaintenance();
      flush();
    }
    expect(a.isDirectUnavailable('b')).toBe(false);
    expect(a.sendIndirectUnicast(1, payload, 'b')).toBe(false);
  });

  it('keeps the graph and forwarding aligned while only one endpoint reports a direct upgrade', () => {
    const { a, b, flush, received } = triangle('turn');
    a.onDirectPeerRttUpdate('b', 30, 'lan-direct');
    flush();
    expect(a.getTopologySnapshot().routes.get('b')?.path).toEqual(['a', 'c', 'b']);
    expect(a.sendIndirectUnicast(1, payload, 'b')).toBe(true);
    flush();
    expect(received).toEqual(['a:b:1:7:42']);
    b.onDirectPeerRttUpdate('a', 30, 'lan-direct');
    flush();
    expect(a.getTopologySnapshot().routes.get('b')?.path).toEqual(['a', 'b']);
    expect(a.sendIndirectUnicast(1, payload, 'b')).toBe(false);
  });

  it('keeps free direct links and rejects indirect delivery from a healthy non-TURN neighbor', () => {
    const { a, b, received } = triangle('ipv6');
    expect(a.sendIndirectUnicast(1, payload, 'b')).toBe(false);
    b.handleInboundBytes('c', 1, relayed(71));
    expect(received).toEqual([]);
  });

  it('keeps TURN when a low-cost next hop has not been verified', () => {
    const { a, b, hops, received } = triangle('turn', 'player', 7, false);
    expect(a.getTopologySnapshot().routes.get('b')?.path).toEqual(['a', 'b']);
    expect(a.getTopologySnapshot().peerLabels.b).toBe('TURN 30ms');
    expect(a.sendIndirectUnicast(1, payload, 'b')).toBe(false);
    expect(hops).toEqual([]);
    b.handleInboundBytes('c', 1, relayed(92));
    expect(received).toEqual([]);
  });

  it('does not switch for a marginal improvement, a spectator, or an expensive detour', () => {
    for (const [role, delay] of [['player', 109], ['spectator', 7], ['player', 300]] as const) {
      const { a } = triangle('turn', role, delay);
      expect(a.sendIndirectUnicast(0, payload, 'b')).toBe(false);
    }
  });

  it('rejects a detour that still uses TURN, even if cheaper', () => {
    const { a, b, c, link } = triangle();
    link(a, b, 410, 'turn');
    link(c, b, 8, 'turn');
    expect(a.getTopologySnapshot().routes.get('b')?.relayCount).toBe(1);
    expect(a.sendIndirectUnicast(1, payload, 'b')).toBe(false);
  });

  it('only admits the selected reverse hop on the right channel, with deduplication', () => {
    const { b, received } = triangle();
    b.handleInboundBytes('unknown', 1, relayed(81));
    b.handleInboundBytes('c', 0, relayed(82, 1));
    expect(received).toEqual([]);
    b.handleInboundBytes('c', 1, relayed(83));
    b.handleInboundBytes('c', 1, relayed(83));
    expect(received).toEqual(['a:b:1:7:42']);
  });

  it('updates the graph and delivery together when the relay path regresses', () => {
    const { a, b, c, link } = triangle();
    link(c, b, 220, 'lan');
    expect(a.getTopologySnapshot().routes.get('b')?.relayCount).toBe(1);
    expect(a.sendIndirectUnicast(1, payload, 'b')).toBe(false);
  });
});
