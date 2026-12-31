import { describe, expect, it } from 'vitest';
import { VOTE_HOLD_MS } from '../migration/AuthorityLease';
import {
  DEFAULT_LOBBY_RULES,
  type DataChannelIndex,
  type HostMigrationEvent,
  type LobbyRules,
  type RoomMemberView,
} from '@/contracts';
import { IdentityService, type LocalIdentityRecord, type StorageLike } from '@/identity/IdentityService';
import { FieldDevice, FieldOperation, type MatchTickMsg, type PropPoseStateMsg, type RobotParametersStateMsg } from '../ProtoCodec';
import {
  HostMigrationController,
  electNextHost,
  encodeMigrationFrame,
  tryDecodeMigrationFrame,
  type AuthoritativeRoomCheckpoint,
  type ControlRemainderSnapshot,
} from '../HostMigrationController';
import { LocalEngineClient } from '../LocalEngineClient';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { joinElectionWitness } from './roomRecoveryFixture';

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

interface MeshNodeState {
  peerId: string;
  identityService: IdentityService;
  identity: LocalIdentityRecord;
  hasLocalEngine: boolean;
  controller: HostMigrationController;
  events: HostMigrationEvent[];
  iceRestarts: string[][];
  matchTick: MatchTickMsg | null;
  controlRemainder: ControlRemainderSnapshot;
  lobbyRules: LobbyRules;
  robotParameters: RobotParametersStateMsg | null;
  propState: PropPoseStateMsg[];
  members: RoomMemberView[];
}

/**
 * Deterministic multi-peer WebRTC mesh simulator with configurable directed/undirected link RTTs,
 * link partitions (partial/broken mesh), packet delivery, and virtual clock control.
 */
class SimulatedMeshNetwork {
  nowMs = 1_760_000_000_000;
  readonly nodes = new Map<string, MeshNodeState>();
  /** Asymmetric or symmetric adjacency table: links.get(from)?.get(to) = rttMs */
  private readonly links = new Map<string, Map<string, number>>();
  private readonly blackholed = new Set<string>();
  holdClaims = false;
  readonly outgoing: Array<{ ch: DataChannelIndex; bytes: Uint8Array }> = [];
  private readonly pendingAsync: Array<Promise<void>> = [];

  blackholePeer(peerId: string): void {
    this.blackholed.add(peerId);
  }

  setLink(a: string, b: string, rttMs: number): void {
    if (!this.links.has(a)) this.links.set(a, new Map());
    if (!this.links.has(b)) this.links.set(b, new Map());
    this.links.get(a)!.set(b, rttMs);
    this.links.get(b)!.set(a, rttMs);
  }

  removeLink(a: string, b: string): void {
    this.links.get(a)?.delete(b);
    this.links.get(b)?.delete(a);
  }

  getDirectReachable(peerId: string): Record<string, number> {
    const out: Record<string, number> = {};
    const adj = this.links.get(peerId);
    if (!adj) return out;
    for (const [otherId, rtt] of adj.entries()) {
      if (this.nodes.has(otherId)) {
        out[otherId] = rtt;
      }
    }
    return out;
  }

  async addNode(params: {
    peerId: string;
    displayName: string;
    hasLocalEngine?: boolean;
    existingIdentityService?: IdentityService;
    existingIdentity?: LocalIdentityRecord;
    lobbyRules?: Partial<LobbyRules>;
  }): Promise<MeshNodeState> {
    const identityService =
      params.existingIdentityService ?? new IdentityService({ storage: new MemoryStorage() });
    const identity =
      params.existingIdentity ?? (await identityService.createIdentity(params.displayName));

    const state: MeshNodeState = {
      peerId: params.peerId,
      identityService,
      identity,
      hasLocalEngine: params.hasLocalEngine ?? false,
      controller: null as unknown as HostMigrationController,
      events: [],
      iceRestarts: [],
      matchTick: null,
      controlRemainder: { red: 0, blue: 0 },
      lobbyRules: { ...DEFAULT_LOBBY_RULES, ...params.lobbyRules },
      robotParameters: null,
      propState: [],
      members: [],
    };

    state.controller = new HostMigrationController({
      identityService,
      enableTimers: false,
      nowFn: () => this.nowMs,
      callbacks: {
        sendControlFrame: (_channel: DataChannelIndex, bytes: Uint8Array, targetPeerId?: string) => {
          this.outgoing.push({ ch: _channel, bytes });
          this.routeFrame(params.peerId, bytes, targetPeerId);
        },
        getLocalIdentity: () => state.identity,
        getDirectReachablePeers: () => this.getDirectReachable(params.peerId),
        getLocalHasEngine: () => state.hasLocalEngine,
        captureCheckpointState: () => ({
          matchTick: state.matchTick,
          controlRemainder: { ...state.controlRemainder },
          roomMeta: null,
          lobbyRules: { ...state.lobbyRules },
          robotParameters: state.robotParameters ? { ...state.robotParameters } : null,
          propState: state.propState.map((p) => ({ ...p })),
          robotStates: [],
          members: state.members.map((m) => ({ ...m })),
        }),
        applyCheckpointState: (cp: AuthoritativeRoomCheckpoint) => {
          state.matchTick = cp.matchTick ? (JSON.parse(JSON.stringify(cp.matchTick)) as MatchTickMsg) : null;
          state.controlRemainder = { ...cp.controlRemainder };
          state.lobbyRules = { ...cp.lobbyRules };
          state.robotParameters = cp.robotParameters ? { ...cp.robotParameters } : null;
          state.propState = cp.propState.map((p) => ({ ...p }));
          state.members = cp.members.map((m) => ({ ...m }));
        },
        onMigrationEvent: (ev) => {
          state.events.push(ev);
        },
        onRequestIceRestart: (unreachable) => {
          state.iceRestarts.push([...unreachable]);
        },
      },
    });

    this.nodes.set(params.peerId, state);
    return state;
  }

  broadcastAllGossip(): void {
    for (const node of this.nodes.values()) {
      node.controller.broadcastReachabilityGossip();
    }
  }

  async flush(): Promise<void> {
    while (this.pendingAsync.length > 0) {
      const batch = this.pendingAsync.splice(0, this.pendingAsync.length);
      await Promise.all(batch);
    }
  }

  disconnectPeer(peerId: string): void {
    const node = this.nodes.get(peerId);
    if (!node) return;
    node.controller.stop();
    this.nodes.delete(peerId);
    this.nowMs += VOTE_HOLD_MS + 50; // The last outstanding exclusive grant must expire before a replacement writes.

    const neighbors = Array.from(this.links.get(peerId)?.keys() ?? []);
    this.links.delete(peerId);
    for (const otherId of neighbors) {
      this.links.get(otherId)?.delete(peerId);
      const other = this.nodes.get(otherId);
      if (other) {
        other.controller.handlePeerLeave(peerId);
      }
    }
  }

  private routeFrame(fromPeerId: string, bytes: Uint8Array, targetPeerId?: string): void {
    if (this.blackholed.has(fromPeerId)) return;
    const msg = tryDecodeMigrationFrame(bytes);
    if (!msg || (this.holdClaims && msg.type === 'host_claim')) return;
    const adj = this.links.get(fromPeerId);
    if (!adj) return;

    const recipients = targetPeerId
      ? adj.has(targetPeerId)
        ? [targetPeerId]
        : []
      : Array.from(adj.keys());

    for (const destId of recipients) {
      if (this.blackholed.has(destId)) continue;
      const destNode = this.nodes.get(destId);
      if (!destNode) continue;
      const p = Promise.resolve().then(() => destNode.controller.handleControlMessage(fromPeerId, msg));
      this.pendingAsync.push(p);
    }
  }
}

function makeMember(
  node: MeshNodeState,
  isOriginalOwner: boolean,
  isActingHost: boolean
): RoomMemberView {
  return {
    peerId: node.peerId,
    publicPlayerId: node.identity.publicPlayerId,
    displayName: node.identity.displayName,
    role: 0,
    robotId: 3,
    profileId: 'wheel_leg',
    isReady: true,
    isOwner: isActingHost,
    isOriginalOwner,
    isActingHost,
    isAdmin: isOriginalOwner || isActingHost,
    isOnline: true,
    isVerifiedIdentity: true,
    connectionPath: isActingHost ? 'local-host' : 'lan-direct',
    rttMs: 10,
    hasLocalEngine: node.hasLocalEngine,
  };
}

async function dividedElectorate() {
  const mesh = new SimulatedMeshNetwork();
  const peers = ['a', 'b', 'c', 'd', 'e'];
  const nodes = await Promise.all(peers.map(peerId =>
    mesh.addNode({ peerId, displayName: peerId, hasLocalEngine: peerId === 'b' })));
  const [a, b, c, , e] = nodes.map(n => n.controller);
  const room = { roomCode: '888888', roomId: 'room_888888' };
  const owner = nodes[0].identity.publicPlayerId;
  nodes[0].members = nodes.map(n => makeMember(n, n.peerId === 'a', n.peerId === 'a'));
  a.startAsOriginalHost({ ...room, selfPeerId: 'a', selfPublicId: owner });
  for (const n of nodes.slice(1)) n.controller.startAsMember({
    ...room, selfPeerId: n.peerId, selfPublicId: n.identity.publicPlayerId, actingHostPeerId: 'a',
    actingHostPublicId: owner, originalHostPublicId: owner, authorityEpoch: 1,
  });
  for (const x of peers) for (const y of peers) if (x !== y) mesh.setLink(x, y, 20);
  a.broadcastCheckpoint();
  await mesh.flush();
  mesh.holdClaims = true;
  for (const x of ['b', 'c', 'd']) for (const y of ['a', 'e']) mesh.removeLink(x, y);
  const elect = async () => {
    mesh.nowMs += VOTE_HOLD_MS + 50;
    expect(b.triggerElection('partition').winner?.peerId).toEqual('b');
    await mesh.flush();
    expect(b.getSnapshot().authorityEpoch).toBe(2);
    expect(b.isMutationFrozen()).toBe(false);
  };
  return { a, b, c, e, nodes, mesh, elect };
}

describe('Authority under reordered handovers and removals', () => {
  it('cannot overwrite a majority vote with an earlier nomination arriving in the same term', async () => {
    const { a, b, c, e, nodes, mesh, elect } = await dividedElectorate();
    expect(a.transferAuthorityToPeer('e', nodes[4].identity.publicPlayerId)).toBe(true);
    await mesh.flush();
    const late = mesh.outgoing.map(m => tryDecodeMigrationFrame(m.bytes)).find(m => m?.type === 'host_handover_snapshot')!;
    await elect();
    mesh.setLink('a', 'c', 25);
    mesh.setLink('e', 'c', 20);
    await c.handleControlMessage('a', late);
    e.checkWatchdog();
    await mesh.flush();
    expect(c.getSnapshot().actingHostPeerId).not.toBe('e');
    expect(e.isMutationFrozen()).toBe(true);
    expect(e.broadcastCheckpoint()).toBeNull();
    expect(b.broadcastCheckpoint()).not.toBeNull();
  });

  it('keeps both removed members in the old majority until their signed resignations arrive', async () => {
    const { a, b, nodes, mesh, elect } = await dividedElectorate();
    for (const peer of ['c', 'd']) {
      a.forgetVerifiedMember(peer);
      nodes[0].members = nodes[0].members.filter(m => m.peerId !== peer);
      const cp = a.broadcastCheckpoint()!;
      expect(cp.electorate?.previous).toHaveLength(5);
      await mesh.flush();
    }
    await elect();
    a.checkWatchdog();
    await mesh.flush();
    expect(a.isMutationFrozen()).toBe(true);
    expect(a.broadcastCheckpoint()).toBeNull();
    expect(b.broadcastCheckpoint()).not.toBeNull();
  });
});

describe('HostMigrationController — Full-Mesh Election, Partial-Mesh Fallback & Cryptographic Original-Host Return', () => {
  it('clears a partial-mesh heartbeat when the first recovery checkpoint already has every member', async () => {
    const mesh = new SimulatedMeshNetwork();
    const owner = await mesh.addNode({ peerId: 'owner', displayName: 'Owner' });
    const guest = await mesh.addNode({ peerId: 'guest', displayName: 'Guest' });
    const room = { roomId: 'room_700123', roomCode: '700123' };
    const ownerId = owner.identity.publicPlayerId;
    owner.members = [makeMember(owner, true, true), makeMember(guest, false, false)];
    owner.controller.startAsOriginalHost({ ...room, selfPeerId: owner.peerId, selfPublicId: ownerId });
    guest.controller.startAsMember({
      ...room, selfPeerId: guest.peerId, selfPublicId: guest.identity.publicPlayerId, actingHostPeerId: owner.peerId,
      actingHostPublicId: ownerId, originalHostPublicId: ownerId, authorityEpoch: 1,
    });
    const send = (checkpoint: AuthoritativeRoomCheckpoint) =>
      guest.controller.handleControlMessage(owner.peerId, { type: 'host_checkpoint', checkpoint });
    const initial = owner.controller.broadcastCheckpoint()!;
    await send(initial);
    guest.controller.handlePeerLeave(owner.peerId);
    expect(guest.controller.isMutationFrozen()).toBe(true);
    await guest.controller.handleControlMessage(owner.peerId, {
      type: 'host_heartbeat', hostPeerId: owner.peerId, hostPublicId: ownerId, originalHostPublicId: ownerId,
      authorityEpoch: 1, seq: initial.seq, status: 'degraded-partial-mesh', unreachableCount: 1, sentAtMs: mesh.nowMs,
    });
    expect(guest.controller.getSnapshot().status).toBe('degraded-partial-mesh');
    await send(initial);
    expect(guest.controller.getSnapshot().status).toBe('degraded-partial-mesh');
    await send(owner.controller.broadcastCheckpoint()!);
    expect(guest.controller.getSnapshot()).toMatchObject({ status: 'normal', unreachablePeerIds: [], authorityEpoch: 1 });
    expect(guest.controller.isMutationFrozen()).toBe(false);
  });

  it('accepts only explicit transfers from the current authority and ignores replay or a standalone claim', async () => {
    const mesh = new SimulatedMeshNetwork();
    const owner = await mesh.addNode({ peerId: 'owner', displayName: 'Owner' });
    const next = await mesh.addNode({ peerId: 'next', displayName: 'Next' });
    const room = { roomId: 'room_578123', roomCode: '578123' };
    owner.members = [makeMember(owner, true, true), makeMember(next, false, false)];
    owner.controller.startAsOriginalHost({ ...room, selfPeerId: owner.peerId, selfPublicId: owner.identity.publicPlayerId });
    const publicId = next.identity.publicPlayerId;
    next.controller.startAsMember({
      ...room, selfPeerId: next.peerId, selfPublicId: publicId, actingHostPeerId: owner.peerId,
      actingHostPublicId: owner.identity.publicPlayerId, originalHostPublicId: owner.identity.publicPlayerId, authorityEpoch: 1,
    });
    const initial = owner.controller.broadcastCheckpoint()!;
    await next.controller.handleControlMessage(owner.peerId, { type: 'host_checkpoint', checkpoint: initial });
    const checkpoint = { ...initial, members: [makeMember(owner, false, false), makeMember(next, true, true)],
      originalHostPublicId: publicId, authorityEpoch: 2, seq: initial.seq + 1 };
    const msg = {
      type: 'host_handover_snapshot', transferKind: 'voluntary-transfer', targetOwnerPeerId: next.peerId, targetOwnerPublicId: publicId,
      fromActingHostPeerId: owner.peerId, authorityEpoch: 2, checkpoint,
    } as const;
    await next.controller.handleControlMessage('other', msg);
    await next.controller.handleControlMessage(owner.peerId, { ...msg, transferKind: undefined as never });
    await next.controller.handleControlMessage(owner.peerId, { ...msg, checkpoint: { ...checkpoint, roomId: 'old' } });
    await next.controller.handleControlMessage(owner.peerId, { ...msg, authorityEpoch: 3 });
    await next.controller.handleControlMessage(owner.peerId, { ...msg, transferKind: 'owner-return' });
    await next.controller.handleControlMessage('other', {
      type: 'host_claim', transferKind: 'voluntary-transfer', authorityEpoch: 2, claimedByPeerId: 'other',
      claimedByPublicId: 'other', originalHostPublicId: 'other', status: 'normal', unreachablePeerIds: [],
      checkpoint, sentAtMs: mesh.nowMs, reason: '',
    });
    expect(next.events).toEqual([]);
    expect(next.controller.isLocalActingHost()).toBe(false);
    await next.controller.handleControlMessage(owner.peerId, msg);
    await next.controller.handleControlMessage(owner.peerId, msg);
    expect(next.controller.isLocalOriginalOwner()).toBe(true);
    expect(next.controller.isLocalActingHost()).toBe(true);
    expect(next.events.map((e) => e.kind)).toEqual(['host-transferred']);
  });

  it('preserves the verified owner through three-party acting host transfer and an owner refresh', async () => {
    const mesh = new SimulatedMeshNetwork();
    const owner = await mesh.addNode({ peerId: 'owner', displayName: 'Owner' });
    const acting = await mesh.addNode({ peerId: 'acting', displayName: 'Acting' });
    const next = await mesh.addNode({ peerId: 'next', displayName: 'Next' });
    const third = await mesh.addNode({ peerId: 'third', displayName: 'Third' });
    const room = { roomId: 'room_777777', roomCode: '777777' };
    const ownerId = owner.identity.publicPlayerId;
    const all = [owner, acting, next, third];
    for (const [index, node] of all.entries()) {
      for (const other of all.slice(index + 1)) {
        mesh.setLink(node.peerId, other.peerId, node === next ? 50 : 5);
      }
    }
    owner.members = all.map((node) => makeMember(node, node === owner, node === owner));
    owner.controller.startAsOriginalHost({ ...room, selfPeerId: owner.peerId, selfPublicId: ownerId });
    for (const node of [acting, next, third]) {
      node.controller.startAsMember({
        ...room, selfPeerId: node.peerId, selfPublicId: node.identity.publicPlayerId,
        actingHostPeerId: owner.peerId, actingHostPublicId: ownerId, originalHostPublicId: ownerId, authorityEpoch: 1,
      });
    }
    owner.controller.broadcastCheckpoint();
    mesh.broadcastAllGossip();
    await mesh.flush();
    mesh.disconnectPeer(owner.peerId);
    await mesh.flush();
    expect(acting.controller.getSnapshot()).toMatchObject({ authorityEpoch: 2, actingHostPeerId: acting.peerId });
    expect(acting.events.some((e) => e.kind === 'host-migrated')).toBe(true);
    const actingCp = acting.controller.getLatestCheckpoint()!;
    const target = acting.members.find((m) => m.peerId === next.peerId)!;
    target.isVerifiedIdentity = false;
    expect(acting.controller.transferAuthorityToPeer(next.peerId, next.identity.publicPlayerId)).toBe(false);
    target.isVerifiedIdentity = true;
    target.isOnline = false;
    expect(acting.controller.transferAuthorityToPeer(next.peerId, next.identity.publicPlayerId)).toBe(false);
    target.isOnline = true;
    expect(acting.controller.transferAuthorityToPeer(next.peerId, third.identity.publicPlayerId)).toBe(false);
    expect(acting.controller.getLatestCheckpoint()).toEqual(actingCp);
    expect(acting.controller.transferAuthorityToPeer(next.peerId, next.identity.publicPlayerId)).toBe(true);
    await mesh.flush();
    for (const node of [acting, next, third]) {
      expect(node.controller.getSnapshot()).toMatchObject({
        originalHostPublicId: ownerId, originalHostPeerId: null, actingHostPeerId: next.peerId,
        authorityEpoch: 3, status: 'migrated',
      });
      expect(node.controller.getLatestCheckpoint()?.originalHostPublicId).toBe(ownerId);
      expect(node.members.find((m) => m.peerId === next.peerId)).toMatchObject({
        isOriginalOwner: false, isActingHost: true, isOwner: true,
      });
      expect(node.events.filter((e) => e.authorityEpoch === 3).map((e) => e.kind)).toEqual(['host-transferred']);
    }
    const refreshed = await mesh.addNode({
      peerId: 'owner-reloaded', displayName: 'Owner', existingIdentity: owner.identity,
      existingIdentityService: owner.identityService,
    });
    refreshed.controller.startAsMember({ ...room, selfPeerId: refreshed.peerId, selfPublicId: ownerId });
    for (const node of [acting, next, third]) mesh.setLink(node.peerId, refreshed.peerId, 8);
    next.controller.handlePeerJoin(refreshed.peerId);
    await mesh.flush();
    for (const node of [refreshed, acting, next, third]) {
      expect(node.controller.getSnapshot()).toMatchObject({
        originalHostPublicId: ownerId, originalHostPeerId: refreshed.peerId, actingHostPeerId: refreshed.peerId,
        authorityEpoch: 4, status: 'normal',
      });
      expect(node.events.filter((e) => e.kind === 'owner-return-completed')).toHaveLength(1);
    }
  });

  it('Test 1: Full-mesh 4-peer room — host disconnects -> elects lowest max-RTT full-mesh peer deterministically & preserves MatchTick + controlRemainder + LobbyRules + RobotParameters', async () => {
    const mesh = new SimulatedMeshNetwork();
    const hostA = await mesh.addNode({ peerId: 'peer-A', displayName: 'HostA' });
    const peerB = await mesh.addNode({ peerId: 'peer-B', displayName: 'PeerB' });
    const peerC = await mesh.addNode({ peerId: 'peer-C', displayName: 'PeerC' });
    const peerD = await mesh.addNode({ peerId: 'peer-D', displayName: 'PeerD' });

    // Full mesh between all 4 peers; among {B, C, D}, B has lowest max RTT:
    // B <-> C = 12ms, B <-> D = 18ms (B maxRtt = 18ms)
    // C <-> D = 45ms (C maxRtt = 45ms, D maxRtt = 45ms)
    mesh.setLink('peer-A', 'peer-B', 10);
    mesh.setLink('peer-A', 'peer-C', 10);
    mesh.setLink('peer-A', 'peer-D', 10);
    mesh.setLink('peer-B', 'peer-C', 12);
    mesh.setLink('peer-B', 'peer-D', 18);
    mesh.setLink('peer-C', 'peer-D', 45);

    const members = [
      makeMember(hostA, true, true),
      makeMember(peerB, false, false),
      makeMember(peerC, false, false),
      makeMember(peerD, false, false),
    ];

    hostA.members = members;
    hostA.lobbyRules = {
      ...DEFAULT_LOBBY_RULES,
      allowExtraCameras: false,
      showEnemyInfo: true,
      followHostRobotParams: true,
    };
    hostA.robotParameters = {
      directControlMoveSpeedMps: 4.5,
      projectileMuzzleSpeedMps: 26.5,
      superCapEnabled: true,
      autoAimMode: 2,
      autoAimFovDeg: 28,
    };
    hostA.controlRemainder = { red: 0.725, blue: 0.375 };
    hostA.matchTick = {
      stage: 4,
      phaseRemainingSeconds: 182.5,
      redGold: 510,
      blueGold: 420,
      redBaseHp: 4800,
      blueBaseHp: 3900,
      redOutpostHp: 1200,
      blueOutpostHp: 600,
      redScore: 18,
      blueScore: 14,
      sequence: 420,
      red: { control: 112, damage: 2400, controlRemainder: 0.725 },
      blue: { control: 95, damage: 1950, controlRemainder: 0.375 },
    };

    hostA.controller.startAsOriginalHost({
      roomId: 'room_100001',
      roomCode: '100001',
      selfPeerId: 'peer-A',
      selfPublicId: hostA.identity.publicPlayerId,
    });
    for (const p of [peerB, peerC, peerD]) {
      p.controller.startAsMember({
        roomId: 'room_100001',
        roomCode: '100001',
        selfPeerId: p.peerId,
        selfPublicId: p.identity.publicPlayerId,
        originalHostPublicId: hostA.identity.publicPlayerId,
        actingHostPeerId: 'peer-A',
        actingHostPublicId: hostA.identity.publicPlayerId,
        authorityEpoch: 1,
      });
    }

    // Host broadcasts heartbeat + warm standby checkpoint; all peers gossip reachability
    hostA.controller.broadcastHostHeartbeat();
    hostA.controller.broadcastCheckpoint();
    mesh.broadcastAllGossip();
    await mesh.flush();

    // Suddenly disconnect original host A!
    mesh.disconnectPeer('peer-A');
    await mesh.flush();

    // ALL 3 remaining peers must deterministically converge on peer-B at authorityEpoch = 2!
    expect(peerB.controller.isLocalActingHost()).toBe(true);
    expect(peerC.controller.isLocalActingHost()).toBe(false);
    expect(peerD.controller.isLocalActingHost()).toBe(false);

    for (const node of [peerB, peerC, peerD]) {
      const snap = node.controller.getSnapshot();
      expect(snap.actingHostPeerId).toBe('peer-B');
      expect(snap.actingHostPublicId).toBe(peerB.identity.publicPlayerId);
      expect(snap.originalHostPublicId).toBe(hostA.identity.publicPlayerId);
      expect(snap.authorityEpoch).toBe(2);
      expect(snap.status).toBe('migrated');
      expect(snap.unreachablePeerIds).toEqual([]);

      // MatchTick, controlRemainder, LobbyRules, RobotParameters all preserved losslessly!
      expect(node.matchTick?.sequence).toBe(420);
      expect(node.matchTick?.redBaseHp).toBe(4800);
      expect(node.matchTick?.blueBaseHp).toBe(3900);
      expect(node.matchTick?.redGold).toBe(510);
      expect(node.controlRemainder.red).toBeCloseTo(0.725, 6);
      expect(node.controlRemainder.blue).toBeCloseTo(0.375, 6);
      expect(node.matchTick?.red?.controlRemainder).toBeCloseTo(0.725, 6);
      expect(node.matchTick?.blue?.controlRemainder).toBeCloseTo(0.375, 6);
      expect(node.lobbyRules.allowExtraCameras).toBe(false);
      expect(node.lobbyRules.showEnemyInfo).toBe(true);
      expect(node.robotParameters?.directControlMoveSpeedMps).toBe(4.5);
      expect(node.robotParameters?.projectileMuzzleSpeedMps).toBe(26.5);
      expect(node.robotParameters?.autoAimFovDeg).toBe(28);
    }
  });

  it('Test 2: Partial-mesh 4-peer room (Peer D cannot reach Peer B; only Peer C reaches everyone) -> MUST elect Peer C over Peer B even when Peer B had lower RTT to A', async () => {
    const mesh = new SimulatedMeshNetwork();
    const hostA = await mesh.addNode({ peerId: 'peer-A', displayName: 'HostA' });
    const peerB = await mesh.addNode({ peerId: 'peer-B', displayName: 'PeerB' });
    const peerC = await mesh.addNode({ peerId: 'peer-C', displayName: 'PeerC' });
    const peerD = await mesh.addNode({ peerId: 'peer-D', displayName: 'PeerD' });

    // Host A reaches all peers; Peer B has much lower RTT to A (4ms vs C's 40ms)!
    mesh.setLink('peer-A', 'peer-B', 4);
    mesh.setLink('peer-A', 'peer-C', 40);
    mesh.setLink('peer-A', 'peer-D', 12);

    // Remaining peer topology: C reaches BOTH B and D, but B <-> D is BLOCKED!
    mesh.setLink('peer-C', 'peer-B', 22);
    mesh.setLink('peer-C', 'peer-D', 28);
    // Intentionally NO link between peer-B and peer-D!

    hostA.members = [
      makeMember(hostA, true, true),
      makeMember(peerB, false, false),
      makeMember(peerC, false, false),
      makeMember(peerD, false, false),
    ];

    hostA.controller.startAsOriginalHost({
      roomId: 'room_200002',
      roomCode: '200002',
      selfPeerId: 'peer-A',
      selfPublicId: hostA.identity.publicPlayerId,
    });
    for (const p of [peerB, peerC, peerD]) {
      p.controller.startAsMember({
        roomId: 'room_200002',
        roomCode: '200002',
        selfPeerId: p.peerId,
        selfPublicId: p.identity.publicPlayerId,
        originalHostPublicId: hostA.identity.publicPlayerId,
        actingHostPeerId: 'peer-A',
        actingHostPublicId: hostA.identity.publicPlayerId,
        authorityEpoch: 1,
      });
    }

    hostA.controller.broadcastHostHeartbeat();
    hostA.controller.broadcastCheckpoint();
    mesh.broadcastAllGossip();
    await mesh.flush();

    // Host A drops out -> Peer C MUST win (100% coverage of {B, C, D}) over Peer B!
    mesh.disconnectPeer('peer-A');
    await mesh.flush();

    expect(peerC.controller.isLocalActingHost()).toBe(true);
    expect(peerB.controller.isLocalActingHost()).toBe(false);
    expect(peerD.controller.isLocalActingHost()).toBe(false);

    for (const node of [peerB, peerC, peerD]) {
      const snap = node.controller.getSnapshot();
      expect(snap.actingHostPeerId).toBe('peer-C');
      expect(snap.authorityEpoch).toBe(2);
      expect(snap.status).toBe('migrated');
      expect(snap.unreachablePeerIds).toEqual([]);
    }
  });

  it('Test 3: Broken-mesh room where NO peer can reach everyone -> elects max-coverage peer, reports exact unreachablePeerIds, sets degraded-partial-mesh & triggers ICE restart', async () => {
    // Pure election verification first:
    // V = {B, C, D, E} where B reaches {C, D} (coverage 3, misses E), C reaches {B} (2), D reaches {B} (2), E isolated (1)
    const pureRes = electNextHost({
      candidates: [
        { peerId: 'peer-B', publicPlayerId: 'sm1_bbbb00000002', hasLocalEngine: false, reachablePeers: { 'peer-C': 15, 'peer-D': 20 } },
        { peerId: 'peer-C', publicPlayerId: 'sm1_cccc00000003', hasLocalEngine: false, reachablePeers: { 'peer-B': 15 } },
        { peerId: 'peer-D', publicPlayerId: 'sm1_dddd00000004', hasLocalEngine: false, reachablePeers: { 'peer-B': 20 } },
        { peerId: 'peer-E', publicPlayerId: 'sm1_eeee00000005', hasLocalEngine: false, reachablePeers: {} },
      ],
    });
    expect(pureRes.winner?.peerId).toBe('peer-B');
    expect(pureRes.winner?.coveredCount).toBe(3);
    expect(pureRes.winner?.isFullMesh).toBe(false);
    expect(pureRes.status).toBe('degraded-partial-mesh');
    expect(pureRes.unreachablePeerIds).toEqual(['peer-E']);

    // Full multi-peer controller verification with heartbeat timeout (>= 3500ms)!
    const mesh = new SimulatedMeshNetwork();
    const hostA = await mesh.addNode({ peerId: 'peer-A', displayName: 'HostA' });
    const peerB = await mesh.addNode({ peerId: 'peer-B', displayName: 'PeerB' });
    const peerC = await mesh.addNode({ peerId: 'peer-C', displayName: 'PeerC' });
    const peerD = await mesh.addNode({ peerId: 'peer-D', displayName: 'PeerD' });
    const peerE = await mesh.addNode({ peerId: 'peer-E', displayName: 'PeerE' });

    // Host A connected to all 4 members initially
    mesh.setLink('peer-A', 'peer-B', 10);
    mesh.setLink('peer-A', 'peer-C', 10);
    mesh.setLink('peer-A', 'peer-D', 10);
    mesh.setLink('peer-A', 'peer-E', 10);
    // Among remaining peers: B <-> C and B <-> D exist, while E cannot reach ANY non-host peer!
    mesh.setLink('peer-B', 'peer-C', 15);
    mesh.setLink('peer-B', 'peer-D', 20);

    hostA.members = [
      makeMember(hostA, true, true),
      makeMember(peerB, false, false),
      makeMember(peerC, false, false),
      makeMember(peerD, false, false),
      makeMember(peerE, false, false),
    ];

    hostA.controller.startAsOriginalHost({
      roomId: 'room_300003',
      roomCode: '300003',
      selfPeerId: 'peer-A',
      selfPublicId: hostA.identity.publicPlayerId,
    });
    for (const p of [peerB, peerC, peerD, peerE]) {
      p.controller.startAsMember({
        roomId: 'room_300003',
        roomCode: '300003',
        selfPeerId: p.peerId,
        selfPublicId: p.identity.publicPlayerId,
        originalHostPublicId: hostA.identity.publicPlayerId,
        actingHostPeerId: 'peer-A',
        actingHostPublicId: hostA.identity.publicPlayerId,
        authorityEpoch: 1,
      });
    }

    hostA.controller.broadcastHostHeartbeat();
    hostA.controller.broadcastCheckpoint();
    mesh.broadcastAllGossip();
    await mesh.flush();

    // Simulate silent host crash / network blackhole (heartbeat timeout >= DEFAULT_HOST_TIMEOUT_MS without peer-left)
    mesh.blackholePeer('peer-A');
    mesh.nowMs += 8100;
    peerB.controller.checkWatchdog();
    peerC.controller.checkWatchdog();
    peerD.controller.checkWatchdog();
    await mesh.flush();

    expect(peerB.controller.isLocalActingHost()).toBe(true);
    const snapB = peerB.controller.getSnapshot();
    expect(snapB.status).toBe('degraded-partial-mesh');
    expect(snapB.actingHostPeerId).toBe('peer-B');
    expect(snapB.unreachablePeerIds).toEqual(['peer-E']);
    expect(peerB.iceRestarts).toEqual([['peer-E']]);

    const degradedEv = peerB.events.find((e) => e.kind === 'degraded-partial-mesh');
    expect(degradedEv).toBeDefined();
    expect(degradedEv?.unreachablePeerIds).toEqual(['peer-E']);
    expect(degradedEv?.message).toContain('peer-E');
    expect(degradedEv?.message).toContain('PeerB');

    // Reachable peers C & D also observe degraded-partial-mesh with exact unreachablePeerIds
    expect(peerC.controller.getSnapshot().actingHostPeerId).toBe('peer-B');
    expect(peerC.controller.getSnapshot().status).toBe('degraded-partial-mesh');
    expect(peerC.controller.getSnapshot().unreachablePeerIds).toEqual(['peer-E']);
    expect(peerD.controller.getSnapshot().actingHostPeerId).toBe('peer-B');
  });

  it('Test 4: Original host reconnects with a NEW peerId -> passes cryptographic IdentityService challenge -> acting host transfers latest mutated match snapshot -> original host resumes at authorityEpoch + 1', async () => {
    const mesh = new SimulatedMeshNetwork();
    const origIdService = new IdentityService({ storage: new MemoryStorage() });
    const origIdentity = await origIdService.createIdentity('OriginalHostCommander');

    const hostA1 = await mesh.addNode({
      peerId: 'peer-A-session1',
      displayName: origIdentity.displayName,
      existingIdentityService: origIdService,
      existingIdentity: origIdentity,
    });
    const peerB = await mesh.addNode({ peerId: 'peer-B', displayName: 'ActingHostB' });
    const peerC = await mesh.addNode({ peerId: 'peer-C', displayName: 'TeammateC' });

    mesh.setLink('peer-A-session1', 'peer-B', 10);
    mesh.setLink('peer-A-session1', 'peer-C', 15);
    mesh.setLink('peer-B', 'peer-C', 14);

    hostA1.members = [
      makeMember(hostA1, true, true),
      makeMember(peerB, false, false),
      makeMember(peerC, false, false),
    ];
    hostA1.matchTick = {
      stage: 4,
      redScore: 5,
      blueScore: 4,
      redBaseHp: 5000,
      blueBaseHp: 5000,
      sequence: 100,
    };

    hostA1.controller.startAsOriginalHost({
      roomId: 'room_400004',
      roomCode: '400004',
      selfPeerId: 'peer-A-session1',
      selfPublicId: origIdentity.publicPlayerId,
    });
    for (const p of [peerB, peerC]) {
      p.controller.startAsMember({
        roomId: 'room_400004',
        roomCode: '400004',
        selfPeerId: p.peerId,
        selfPublicId: p.identity.publicPlayerId,
        originalHostPublicId: origIdentity.publicPlayerId,
        actingHostPeerId: 'peer-A-session1',
        actingHostPublicId: origIdentity.publicPlayerId,
        authorityEpoch: 1,
      });
    }

    hostA1.controller.broadcastHostHeartbeat();
    hostA1.controller.broadcastCheckpoint();
    mesh.broadcastAllGossip();
    await mesh.flush();

    // Make B win deterministically (lower maxRtt / smaller ID tie-break: set B hasLocalEngine & require engine or lower RTT)
    // Wait: in a 2-peer remaining mesh {B, C}, both have identical RTT to each other (14ms), so smaller publicPlayerId wins.
    const expectedActing =
      peerB.identity.publicPlayerId < peerC.identity.publicPlayerId ? peerB : peerC;
    const otherPeer = expectedActing === peerB ? peerC : peerB;

    // 1. Original host disconnects -> failover to acting host at epoch 2
    mesh.disconnectPeer('peer-A-session1');
    await mesh.flush();

    expect(expectedActing.controller.isLocalActingHost()).toBe(true);
    expect(expectedActing.controller.getSnapshot().authorityEpoch).toBe(2);
    expect(expectedActing.controller.getSnapshot().status).toBe('migrated');

    // 2. Match continues & mutates significantly under acting host!
    expectedActing.matchTick = {
      stage: 4,
      phaseRemainingSeconds: 95.25,
      redScore: 27,
      blueScore: 19,
      redBaseHp: 3100,
      blueBaseHp: 1450,
      redOutpostHp: 0,
      blueOutpostHp: 750,
      sequence: 888,
      red: { control: 180, controlRemainder: 0.912 },
      blue: { control: 142, controlRemainder: 0.448 },
    };
    expectedActing.controlRemainder = { red: 0.912, blue: 0.448 };
    expectedActing.lobbyRules = {
      ...DEFAULT_LOBBY_RULES,
      allowDirectControl: true,
      allowDebugMode: true,
      showEnemyInfo: true,
    };
    expectedActing.robotParameters = {
      directControlMoveSpeedMps: 4.8,
      jumpHeightM: 0.65,
      superCapEnabled: false,
    };
    expectedActing.propState = [
      {
        team: 1,
        device: FieldDevice.BASE,
        operation: FieldOperation.EDIT,
        revision: 7,
        baseHp: 1450,
        baseOpening: 1.0,
      },
    ];
    expectedActing.controller.broadcastCheckpoint();
    await mesh.flush();

    // 3. Original host reconnects after browser refresh with a BRAND NEW peerId ('peer-A-session2')
    //    carrying the SAME cryptographic keypair (`origIdService` / `origIdentity`)!
    const hostA2 = await mesh.addNode({
      peerId: 'peer-A-session2',
      displayName: origIdentity.displayName,
      existingIdentityService: origIdService,
      existingIdentity: origIdentity,
    });
    mesh.setLink('peer-A-session2', expectedActing.peerId, 9);
    mesh.setLink('peer-A-session2', otherPeer.peerId, 11);

    hostA2.controller.startAsMember({
      roomId: 'room_400004',
      roomCode: '400004',
      selfPeerId: 'peer-A-session2',
      selfPublicId: origIdentity.publicPlayerId,
    });

    // Acting host notices the reconnected peer -> sends heartbeat -> automatic cryptographic owner return!
    expectedActing.controller.handlePeerJoin('peer-A-session2');
    await mesh.flush();

    // 4. Verify complete cryptographic handover at authorityEpoch = 3 (2 + 1)!
    expect(hostA2.controller.isLocalActingHost()).toBe(true);
    expect(expectedActing.controller.isLocalActingHost()).toBe(false);
    expect(otherPeer.controller.isLocalActingHost()).toBe(false);

    for (const node of [hostA2, expectedActing, otherPeer]) {
      const snap = node.controller.getSnapshot();
      expect(snap.actingHostPeerId).toBe('peer-A-session2');
      expect(snap.actingHostPublicId).toBe(origIdentity.publicPlayerId);
      expect(snap.originalHostPublicId).toBe(origIdentity.publicPlayerId);
      expect(snap.originalHostPeerId).toBe('peer-A-session2');
      expect(snap.authorityEpoch).toBe(3);
      expect(snap.status).toBe('normal');
      expect(snap.unreachablePeerIds).toEqual([]);
    }

    // Verify ALL mutated match state arrived intact on the returned original host!
    expect(hostA2.matchTick?.sequence).toBe(888);
    expect(hostA2.matchTick?.redScore).toBe(27);
    expect(hostA2.matchTick?.blueScore).toBe(19);
    expect(hostA2.matchTick?.redBaseHp).toBe(3100);
    expect(hostA2.matchTick?.blueBaseHp).toBe(1450);
    expect(hostA2.controlRemainder.red).toBeCloseTo(0.912, 6);
    expect(hostA2.controlRemainder.blue).toBeCloseTo(0.448, 6);
    expect(hostA2.propState).toHaveLength(1);
    expect(hostA2.propState[0].baseOpening).toBe(1.0);
    expect(hostA2.lobbyRules.allowDebugMode).toBe(true);
    expect(hostA2.robotParameters?.directControlMoveSpeedMps).toBe(4.8);
    expect(hostA2.robotParameters?.superCapEnabled).toBe(false);

    // Old departed peerId must be replaced by new peerId in members with owner flags set
    expect(hostA2.members.some((m) => m.peerId === 'peer-A-session1')).toBe(false);
    const ownerMember = hostA2.members.find((m) => m.peerId === 'peer-A-session2');
    expect(ownerMember?.isOriginalOwner).toBe(true);
    expect(ownerMember?.isActingHost).toBe(true);
    expect(ownerMember?.isOwner).toBe(true);
  });

  it('Test 5: Impostor peer claiming originalHostPublicId with forged signature or mismatched keypair -> REJECTED cleanly, acting host retains authority', async () => {
    const mesh = new SimulatedMeshNetwork();
    const impostorIdService = new IdentityService({ storage: new MemoryStorage() });
    const impostorIdentity = await impostorIdService.createIdentity('ImpostorMallory');
    const orig = await mesh.addNode({ peerId: 'peer-gone', displayName: 'RealOwner' });
    const acting = await mesh.addNode({ peerId: 'peer-acting', displayName: 'ActingHost' });
    const witness = await mesh.addNode({ peerId: 'peer-witness', displayName: 'Witness' });
    const room = { roomId: 'room_dos', roomCode: '600008' };
    mesh.setLink(acting.peerId, witness.peerId, 10);
    orig.members = [makeMember(orig, true, true), makeMember(acting, false, false), { ...makeMember(witness, false, false), role: 1 }];
    orig.controller.startAsOriginalHost({ ...room, selfPeerId: orig.peerId, selfPublicId: orig.identity.publicPlayerId });
    for (const member of [acting, witness]) {
      mesh.setLink(orig.peerId, member.peerId, 10);
      member.controller.startAsMember({
        ...room, selfPeerId: member.peerId, selfPublicId: member.identity.publicPlayerId,
        originalHostPublicId: orig.identity.publicPlayerId, actingHostPeerId: orig.peerId,
        actingHostPublicId: orig.identity.publicPlayerId, authorityEpoch: 1,
      });
    }
    orig.controller.broadcastCheckpoint();
    mesh.broadcastAllGossip();
    await mesh.flush();
    mesh.disconnectPeer(orig.peerId);
    await mesh.flush();
    const origIdentity = orig.identity;
    const actingCtrl = acting.controller;
    const actingEvents = acting.events;
    const outboundToImpostor = mesh.outgoing;
    expect(actingCtrl.isLocalActingHost()).toBe(true);
    expect(actingCtrl.getSnapshot().authorityEpoch).toBe(2);

    // Attack A: Impostor signs challenge with impostor's real private key, but spoofs proof.publicPlayerId = RealOwner
    outboundToImpostor.length = 0;
    await actingCtrl.handleControlMessage('peer-impostor', {
      type: 'owner_return_hello',
      peerId: 'peer-impostor',
      publicPlayerId: origIdentity.publicPlayerId,
      displayName: 'FakeOwner',
      requestedAtMs: Date.now(),
    });

    const challengeMsgA = outboundToImpostor
      .map((f) => tryDecodeMigrationFrame(f.bytes))
      .find((m) => m?.type === 'owner_return_challenge');
    expect(challengeMsgA).toBeDefined();
    expect(challengeMsgA?.type).toBe('owner_return_challenge');
    if (challengeMsgA?.type !== 'owner_return_challenge') throw new Error('expected challenge');

    // Verify challenge includes a fresh 32-byte (64-hex-char) random nonce!
    const nonceSuffix = challengeMsgA.challenge.nonce.split(':').pop() ?? '';
    expect(nonceSuffix).toMatch(/^[0-9a-f]{64}$/);

    const impostorSigned = await impostorIdService.signChallenge(
      impostorIdentity,
      challengeMsgA.challenge
    );
    const spoofedProof = {
      ...impostorSigned,
      proof: {
        ...impostorSigned.proof,
        publicPlayerId: origIdentity.publicPlayerId, // Spoofed claim!
      },
    };

    outboundToImpostor.length = 0;
    await actingCtrl.handleControlMessage('peer-impostor', {
      type: 'owner_return_proof',
      response: spoofedProof,
      authorityEpoch: challengeMsgA.authorityEpoch,
    });

    expect(actingCtrl.isLocalActingHost()).toBe(true);
    expect(actingCtrl.getSnapshot().authorityEpoch).toBe(2);
    expect(actingCtrl.getSnapshot().actingHostPeerId).toBe('peer-acting');
    const rejMsgA = outboundToImpostor
      .map((f) => tryDecodeMigrationFrame(f.bytes))
      .find((m) => m?.type === 'owner_return_rejected');
    expect(rejMsgA?.type).toBe('owner_return_rejected');

    // Attack B: Impostor uses RealOwner's public key & publicPlayerId, but provides a FORGED signature!
    outboundToImpostor.length = 0;
    await actingCtrl.handleControlMessage('peer-impostor', {
      type: 'owner_return_hello',
      peerId: 'peer-impostor',
      publicPlayerId: origIdentity.publicPlayerId,
      displayName: 'RealOwner',
      requestedAtMs: Date.now(),
    });

    const challengeMsgB = outboundToImpostor
      .map((f) => tryDecodeMigrationFrame(f.bytes))
      .find((m) => m?.type === 'owner_return_challenge');
    expect(challengeMsgB?.type).toBe('owner_return_challenge');
    if (challengeMsgB?.type !== 'owner_return_challenge') throw new Error('expected challenge B');

    outboundToImpostor.length = 0;
    await actingCtrl.handleControlMessage('peer-impostor', {
      type: 'owner_return_proof',
      response: {
        proof: {
          publicPlayerId: origIdentity.publicPlayerId,
          displayName: origIdentity.displayName,
          algorithm: origIdentity.algorithm,
          publicKeyB64: origIdentity.publicKeyB64,
        },
        nonce: challengeMsgB.challenge.nonce,
        signatureB64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      },
      authorityEpoch: challengeMsgB.authorityEpoch,
    });

    // Acting host MUST retain authority with unchanged epoch & emit rejection!
    expect(actingCtrl.isLocalActingHost()).toBe(true);
    expect(actingCtrl.getSnapshot().authorityEpoch).toBe(2);
    expect(actingCtrl.getSnapshot().status).toBe('migrated');
    expect(actingEvents.filter((e) => e.kind === 'owner-return-rejected')).toHaveLength(2);
    const rejMsgB = outboundToImpostor
      .map((f) => tryDecodeMigrationFrame(f.bytes))
      .find((m) => m?.type === 'owner_return_rejected');
    expect(rejMsgB?.type).toBe('owner_return_rejected');
    if (rejMsgB?.type === 'owner_return_rejected') {
      expect(rejMsgB.reason).toBe('INVALID_SIGNATURE');
    }

    actingCtrl.stop();
  });

  it('prefers local MCU/engine capability tie-breaker when room disables direct control, and round-trips SMM1 migration frames', () => {
    const res = electNextHost({
      requireLocalEngine: true,
      candidates: [
        { peerId: 'peer-web', publicPlayerId: 'sm1_000000000001', hasLocalEngine: false, reachablePeers: { 'peer-mcu': 10, 'peer-other': 10 } },
        { peerId: 'peer-mcu', publicPlayerId: 'sm1_ffffffffffff', hasLocalEngine: true, reachablePeers: { 'peer-web': 10, 'peer-other': 25 } },
        { peerId: 'peer-other', publicPlayerId: 'sm1_aaaaaaaaaaaa', hasLocalEngine: false, reachablePeers: { 'peer-web': 10, 'peer-mcu': 25 } },
      ],
    });
    expect(res.winner?.peerId).toBe('peer-mcu');
    expect(res.status).toBe('migrated');

    // Combat player is strictly prioritized over spectator even when spectator has lower RTT
    const rolePriorityRes = electNextHost({
      candidates: [
        { peerId: 'peer-spec', publicPlayerId: '1000-0000-0001', hasLocalEngine: true, role: 1, reachablePeers: { 'peer-player': 5, 'peer-other': 5 } },
        { peerId: 'peer-player', publicPlayerId: '1000-0000-0002', hasLocalEngine: false, role: 0, reachablePeers: { 'peer-spec': 5, 'peer-other': 22 } },
        { peerId: 'peer-other', publicPlayerId: '1000-0000-0003', hasLocalEngine: false, role: 1, reachablePeers: { 'peer-spec': 5, 'peer-player': 22 } },
      ],
    });
    expect(rolePriorityRes.winner?.peerId).toBe('peer-player');
    expect(rolePriorityRes.winner?.isSpectator).toBe(false);

    const encoded = encodeMigrationFrame({
      type: 'mesh_reachability',
      peerId: 'p1',
      publicPlayerId: 'sm1_1234567890ab',
      hasLocalEngine: true,
      reachablePeers: { p2: 12.5 },
      lastWorldSeq: 77,
      authorityEpoch: 2,
      sentAtMs: 123456,
    });
    const decoded = tryDecodeMigrationFrame(encoded);
    expect(decoded?.type).toBe('mesh_reachability');
    if (decoded?.type === 'mesh_reachability') {
      expect(decoded.reachablePeers.p2).toBe(12.5);
      expect(decoded.lastWorldSeq).toBe(77);
    }
  });

  it('integrates end-to-end host migration + original-host return inside UnifiedMultiplayerManager over multi-peer WebRTC', async () => {
    type Receiver = (data: unknown, peerId: string) => void;
    interface BusEndpoint {
      selfId: string;
      roomId: string;
      receivers: Map<string, Receiver>;
      joinListeners: Array<(peerId: string) => void>;
      leaveListeners: Array<(peerId: string) => void>;
    }
    const roomsByTopic = new Map<string, BusEndpoint[]>();

    const makeLoader = (selfId: string) => async (kind: 'mqtt' | 'nostr') => {
      if (kind !== 'mqtt') return null;
      return {
        kind,
        selfId,
        joinRoom: (_cfg: unknown, roomId: string) => {
          const ep: BusEndpoint = {
            selfId,
            roomId,
            receivers: new Map(),
            joinListeners: [],
            leaveListeners: [],
          };
          const list = roomsByTopic.get(roomId) ?? [];
          list.push(ep);
          roomsByTopic.set(roomId, list);

          return {
            makeAction: (ns: string) => {
              const send = async (data: unknown, target?: string | string[] | null) => {
                queueMicrotask(() => {
                  const peers = roomsByTopic.get(roomId) ?? [];
                  for (const other of peers) {
                    if (other.selfId === selfId) continue;
                    if (typeof target === 'string' && other.selfId !== target) continue;
                    other.receivers.get(ns)?.(data, selfId);
                  }
                });
                return [];
              };
              const receive = (cb: Receiver) => {
                ep.receivers.set(ns, cb);
              };
              return [send, receive, () => {}];
            },
            onPeerJoin: (cb: (peerId: string) => void) => {
              ep.joinListeners.push(cb);
              queueMicrotask(() => {
                const peers = roomsByTopic.get(roomId) ?? [];
                for (const other of peers) {
                  if (other.selfId === selfId) continue;
                  cb(other.selfId);
                  for (const otherCb of other.joinListeners) {
                    otherCb(selfId);
                  }
                }
              });
            },
            onPeerLeave: (cb: (peerId: string) => void) => {
              ep.leaveListeners.push(cb);
            },
            getPeers: () => ({}),
            leave: async () => {
              const peers = roomsByTopic.get(roomId) ?? [];
              const remaining = peers.filter((p) => p.selfId !== selfId);
              roomsByTopic.set(roomId, remaining);
              for (const other of remaining) {
                for (const cb of other.leaveListeners) {
                  cb(selfId);
                }
              }
            },
          } as unknown as import('trystero').Room;
        },
      };
    };

    const hostIdService = new IdentityService({ storage: new MemoryStorage() });
    const hostId = await hostIdService.createIdentity('OwnerAlpha');
    const peerBIdService = new IdentityService({ storage: new MemoryStorage() });
    await peerBIdService.createIdentity('BackupBravo');

    const hostMgr1 = new UnifiedMultiplayerManager({
      identityService: hostIdService,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('webrtc-owner-1'),
      hostMigrationConfig: { enableTimers: false },
    });
    const peerBMgr = new UnifiedMultiplayerManager({
      identityService: peerBIdService,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('webrtc-bravo'),
      hostMigrationConfig: { enableTimers: false },
    });

    await hostMgr1.hostRoom({
      roomName: 'Seamless Migration Scrim',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      roomCode: '778899',
      broadcastInLobby: false,
      robotParameters: { directControlMoveSpeedMps: 4.1, projectileMuzzleSpeedMps: 25.0 },
    });
    await peerBMgr.joinRoomByCode('SMROOM-778899');
    await new Promise((r) => setTimeout(r, 80));

    const witness = await joinElectionWitness(peerBMgr, '778899', { webrtcStrategyLoader: makeLoader('peer-witness') });
    // Host publishes authoritative match tick with controlRemainder & checkpoint
    hostMgr1.publishAuthoritativeMatchTick({
      stage: 4,
      redScore: 11,
      blueScore: 9,
      sequence: 50,
      red: { control: 60, controlRemainder: 0.625 },
      blue: { control: 45, controlRemainder: 0.25 },
    });
    hostMgr1.getHostMigrationController().broadcastCheckpoint();
    await new Promise((r) => setTimeout(r, 40));

    // Original host leaves -> Bravo automatically becomes acting host at epoch 2!
    await hostMgr1.dispose();
    await new Promise((r) => setTimeout(r, 60));

    expect(peerBMgr.getSnapshot().isHost).toBe(true);
    expect(peerBMgr.getHostMigrationSnapshot().authorityEpoch).toBe(2);
    expect(peerBMgr.getHostMigrationSnapshot().status).toBe('migrated');
    expect(peerBMgr.getHostMigrationSnapshot().originalHostPublicId).toBe(hostId.publicPlayerId);

    // Acting host Bravo mutates match score & robot parameters while owner is away
    peerBMgr.publishAuthoritativeMatchTick({
      stage: 4,
      redScore: 19,
      blueScore: 15,
      sequence: 99,
      red: { control: 92, controlRemainder: 0.875 },
      blue: { control: 71, controlRemainder: 0.125 },
    });
    peerBMgr.updateRobotParameters({ directControlMoveSpeedMps: 4.9 });

    // Original host rejoins with a brand-new WebRTC peerId ('webrtc-owner-2') and SAME cryptographic identity!
    const hostMgr2 = new UnifiedMultiplayerManager({
      identityService: hostIdService,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('webrtc-owner-2'),
      hostMigrationConfig: { enableTimers: false },
    });
    await hostMgr2.joinRoomByCode('SMROOM-778899');
    await new Promise((r) => setTimeout(r, 120));

    // Original host automatically reclaimed authority at epoch 3 with Bravo's latest state!
    expect(hostMgr2.getSnapshot().isHost).toBe(true);
    expect(peerBMgr.getSnapshot().isHost).toBe(false);
    expect(hostMgr2.getHostMigrationSnapshot().authorityEpoch).toBe(3);
    expect(hostMgr2.getHostMigrationSnapshot().status).toBe('normal');
    expect(hostMgr2.getHostMigrationSnapshot().actingHostPeerId).toBe('webrtc-owner-2');
    expect(peerBMgr.getHostMigrationSnapshot().actingHostPeerId).toBe('webrtc-owner-2');
    expect(hostMgr2.getSnapshot().robotParameters?.directControlMoveSpeedMps).toBe(4.9);
    expect(hostMgr2.getHostMigrationController().getLatestCheckpoint()?.matchTick?.redScore).toBe(19);
    expect(
      hostMgr2.getHostMigrationController().getLatestCheckpoint()?.controlRemainder.red
    ).toBeCloseTo(0.875, 6);

    await hostMgr2.dispose();
    await peerBMgr.dispose();
    await witness.dispose();
  });
});
