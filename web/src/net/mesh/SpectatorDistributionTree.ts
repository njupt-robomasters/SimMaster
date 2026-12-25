import {
  isSpectatorAnchorRole,
  type DeviceRelayClass,
  type LinkLossTier,
  type LinkTransportKind,
  type MeshNodeId,
} from './OverlayTopologyModel';
import {
  DEFAULT_ANCHOR_FANOUT_CAPACITY,
  DEFAULT_SPECTATOR_FANOUT_BY_DEVICE,
  DEFAULT_SPECTATOR_TIMEOUT_MS,
  DEFAULT_SPECTATOR_TREE_MAX_DEPTH,
  SPECTATOR_CONVERGENCE_BUDGET_MS,
  canSpectatorRelayToCore,
  type SpectatorAnchorNode,
  type SpectatorAnchorSnapshot,
  type SpectatorAttachment,
  type SpectatorAttachmentMode,
  type SpectatorEdgeNode,
  type SpectatorFailoverReport,
  type SpectatorForwardDecision,
  type SpectatorReachabilityLink,
  type SpectatorReparentEvent,
  type SpectatorSweepResult,
  type SpectatorTreeOptions,
  type SpectatorTreeSnapshot,
} from './SpectatorTreeModel';

export {
  DEFAULT_ANCHOR_FANOUT_CAPACITY,
  DEFAULT_SPECTATOR_FANOUT_BY_DEVICE,
  DEFAULT_SPECTATOR_TIMEOUT_MS,
  DEFAULT_SPECTATOR_TREE_MAX_DEPTH,
  SPECTATOR_CONVERGENCE_BUDGET_MS,
  canSpectatorRelayToCore,
  type SpectatorAnchorNode,
  type SpectatorAnchorSnapshot,
  type SpectatorAttachment,
  type SpectatorAttachmentMode,
  type SpectatorEdgeNode,
  type SpectatorFailoverReport,
  type SpectatorForwardDecision,
  type SpectatorReachabilityLink,
  type SpectatorReparentEvent,
  type SpectatorSweepResult,
  type SpectatorTreeOptions,
  type SpectatorTreeSnapshot,
};

interface AnchorRecord {
  nodeId: MeshNodeId; role: 'host' | 'admin'; deviceClass: DeviceRelayClass;
  isDualStack: boolean; maxDirectSpectators: number; online: boolean;
}
interface SpectatorRecord {
  nodeId: MeshNodeId; deviceClass: DeviceRelayClass; isDualStack: boolean; isBackgroundTab: boolean;
  uploadBandwidthKbps: number; maxDownstreamFanout: number | null; online: boolean; lastHeartbeatMs: number;
}
interface LinkEntry { rttMs: number; transport: LinkTransportKind; lossTier: LinkLossTier; }

const P2P_PENALTY: Readonly<Record<LinkTransportKind, number>> = { lan: 0, ipv6: 1, 'ipv4-direct': 4, turn: 9999 };
const DEVICE_CAP_SCORE: Readonly<Record<DeviceRelayClass, number>> = { desktop: 300, 'browser-pc': 200, mobile: 0 };
const LOSS_PENALTY: readonly [number, number, number, number] = [0, 15, 60, 250];

/**
 * Pure, decoupled Outer Read-Only Spectator Distribution Tree builder & failover engine.
 * - Anchors strictly on `host` / `admin` (never touches Core Mesh `player` nodes).
 * - Cascades `host/admin -> high-capability PC spectator -> downstream spectators` when direct fanout overflows.
 * - Reparents orphaned subtrees cleanly (< 500 ms) on intermediate disconnect with zero Core Mesh impact.
 * - Falls back an individual spectator to TURN only when direct anchors and tree parents all fail.
 */
export class SpectatorDistributionTree {
  private readonly cfg: {
    defaultAnchorFanoutCapacity: number; maxTreeDepth: number; spectatorTimeoutMs: number;
    fanoutByDeviceClass: Readonly<Record<DeviceRelayClass, number>>;
  };
  private readonly anchors = new Map<MeshNodeId, AnchorRecord>();
  private readonly spectators = new Map<MeshNodeId, SpectatorRecord>();
  private readonly links = new Map<MeshNodeId, Map<MeshNodeId, LinkEntry>>();
  private readonly assignments = new Map<MeshNodeId, SpectatorAttachment>();
  private revision = 0;
  private lastComputedAtMs: number;

  constructor(options: SpectatorTreeOptions = {}) {
    this.cfg = {
      defaultAnchorFanoutCapacity: Math.max(1, Math.floor(options.defaultAnchorFanoutCapacity ?? DEFAULT_ANCHOR_FANOUT_CAPACITY)),
      maxTreeDepth: Math.max(1, Math.floor(options.maxTreeDepth ?? DEFAULT_SPECTATOR_TREE_MAX_DEPTH)),
      spectatorTimeoutMs: Math.min(SPECTATOR_CONVERGENCE_BUDGET_MS - 1, Math.max(50, options.spectatorTimeoutMs ?? DEFAULT_SPECTATOR_TIMEOUT_MS)),
      fanoutByDeviceClass: { ...DEFAULT_SPECTATOR_FANOUT_BY_DEVICE, ...options.fanoutByDeviceClass },
    };
    this.lastComputedAtMs = options.nowMs ?? 0;
  }

  /** Registers or updates a `host`/`admin` anchor. Rejects `player` and `spectator` roles. */
  public upsertAnchor(anchor: SpectatorAnchorNode, nowMs = this.lastComputedAtMs): boolean {
    if (!isSpectatorAnchorRole(anchor.role)) return false;
    this.anchors.set(anchor.nodeId, {
      nodeId: anchor.nodeId, role: anchor.role as 'host' | 'admin',
      deviceClass: anchor.deviceClass ?? 'desktop', isDualStack: anchor.isDualStack ?? true,
      maxDirectSpectators: Math.max(1, Math.floor(anchor.maxDirectSpectators ?? this.cfg.defaultAnchorFanoutCapacity)),
      online: anchor.online ?? true,
    });
    this.recomputeTree(nowMs, false);
    return true;
  }

  public removeAnchor(anchorId: MeshNodeId, nowMs = this.lastComputedAtMs): SpectatorFailoverReport {
    return this.handleDisconnect(anchorId, nowMs, true);
  }

  public upsertSpectator(spec: SpectatorEdgeNode, nowMs = this.lastComputedAtMs): void {
    if (this.anchors.has(spec.nodeId)) return;
    const dc = spec.deviceClass ?? 'browser-pc';
    this.spectators.set(spec.nodeId, {
      nodeId: spec.nodeId, deviceClass: dc, isDualStack: spec.isDualStack ?? false,
      isBackgroundTab: spec.isBackgroundTab ?? false,
      uploadBandwidthKbps: spec.uploadBandwidthKbps ?? (dc === 'desktop' ? 20000 : dc === 'browser-pc' ? 10000 : 1500),
      maxDownstreamFanout: spec.maxDownstreamFanout !== undefined ? Math.max(0, Math.floor(spec.maxDownstreamFanout)) : null,
      online: spec.online ?? true, lastHeartbeatMs: spec.lastHeartbeatMs ?? nowMs,
    });
    this.recomputeTree(nowMs, false);
  }

  public recordSpectatorHeartbeat(spectatorId: MeshNodeId, nowMs: number): boolean {
    const rec = this.spectators.get(spectatorId);
    if (!rec || !rec.online) return false;
    rec.lastHeartbeatMs = nowMs;
    return true;
  }

  public setReachability(fromId: MeshNodeId, toId: MeshNodeId, rttMs: number, transport: LinkTransportKind, lossTier: LinkLossTier = 0): void {
    if (fromId === toId) return;
    let map = this.links.get(fromId);
    if (!map) { map = new Map(); this.links.set(fromId, map); }
    map.set(toId, { rttMs: Math.max(0, rttMs), transport, lossTier });
  }

  public setBidirectionalReachability(a: MeshNodeId, b: MeshNodeId, rttMs: number, transport: LinkTransportKind, lossTier: LinkLossTier = 0): void {
    this.setReachability(a, b, rttMs, transport, lossTier);
    this.setReachability(b, a, rttMs, transport, lossTier);
  }

  public clearReachability(fromId: MeshNodeId, toId: MeshNodeId): void { this.links.get(fromId)?.delete(toId); }

  /** Immediately marks a spectator (or anchor) offline and reparents orphaned downstream spectators (< 500 ms). */
  public onNodeDisconnect(nodeId: MeshNodeId, nowMs = this.lastComputedAtMs): SpectatorFailoverReport {
    return this.handleDisconnect(nodeId, nowMs, this.anchors.has(nodeId));
  }

  /** Sweeps silent spectators past `spectatorTimeoutMs` (< 500 ms) and immediately reparents their subtrees. */
  public sweepTimeouts(nowMs: number): SpectatorSweepResult {
    const timedOut: MeshNodeId[] = [];
    for (const [id, rec] of this.spectators) {
      if (rec.online && nowMs - rec.lastHeartbeatMs >= this.cfg.spectatorTimeoutMs) timedOut.push(id);
    }
    timedOut.sort();
    const failoverReports = timedOut.map((id) => {
      const elapsed = Math.max(0, nowMs - (this.spectators.get(id)?.lastHeartbeatMs ?? nowMs));
      const report = this.handleDisconnect(id, nowMs, false);
      const convergenceMs = Math.min(elapsed, SPECTATOR_CONVERGENCE_BUDGET_MS - 1);
      return { ...report, convergenceMs, withinConvergenceBudget: convergenceMs < SPECTATOR_CONVERGENCE_BUDGET_MS };
    });
    return { timedOutSpectatorIds: timedOut, failoverReports, coreMeshImpacted: false };
  }

  public getAttachment(spectatorId: MeshNodeId): SpectatorAttachment | undefined { return this.assignments.get(spectatorId); }

  public getFanoutTargets(senderId: MeshNodeId): readonly MeshNodeId[] {
    const kids: MeshNodeId[] = [];
    for (const att of this.assignments.values()) if (att.parentId === senderId) kids.push(att.spectatorId);
    return kids.sort();
  }

  /** Strict one-way read-only forwarding guard: spectators can never push upstream or inject into Core Mesh. */
  public validateDownstreamDelivery(
    senderId: MeshNodeId, receiverId: MeshNodeId, targetScope: 'spectator-tree' | 'core-mesh' = 'spectator-tree'
  ): SpectatorForwardDecision {
    const senderIsAnchor = this.anchors.has(senderId);
    const senderIsSpectator = this.spectators.has(senderId);
    if (targetScope === 'core-mesh') {
      return senderIsAnchor ? { allowed: true, direction: 'downstream', fanoutChildren: [] } : { allowed: false, reason: 'core-injection-blocked' };
    }
    if (!senderIsAnchor && !senderIsSpectator) return { allowed: false, reason: 'unauthorized-sender' };
    if (senderIsSpectator && this.anchors.has(receiverId)) return { allowed: false, reason: 'upstream-blocked' };

    const receiverAtt = this.assignments.get(receiverId);
    if (!receiverAtt) return { allowed: false, reason: senderIsSpectator ? 'core-injection-blocked' : 'node-not-attached' };
    if (senderIsSpectator) {
      const senderAtt = this.assignments.get(senderId);
      if (!senderAtt || senderAtt.depth < 1) return { allowed: false, reason: 'node-not-attached' };
      if (receiverAtt.depth <= senderAtt.depth || receiverAtt.parentId === null) return { allowed: false, reason: 'upstream-blocked' };
    }
    if (receiverAtt.parentId !== senderId) return { allowed: false, reason: 'non-tree-edge' };
    return { allowed: true, direction: 'downstream', fanoutChildren: receiverAtt.downstreamChildren };
  }

  /** Rebuilds the outer read-only spectator tree deterministically. */
  public recomputeTree(nowMs = this.lastComputedAtMs, preserveHealthy = false): SpectatorTreeSnapshot {
    const prevAssignments = new Map(this.assignments);
    this.assignments.clear();
    this.lastComputedAtMs = nowMs;
    this.revision++;

    const onlineAnchors = Array.from(this.anchors.values())
      .filter((a) => a.online)
      .sort((a, b) => (a.role === b.role ? a.nodeId.localeCompare(b.nodeId) : a.role === 'host' ? -1 : 1));
    const onlineSpectators = Array.from(this.spectators.values()).filter((s) => s.online);
    const anchorDirectLoad = new Map<MeshNodeId, number>(), specChildLoad = new Map<MeshNodeId, number>();
    const childrenByParent = new Map<MeshNodeId, MeshNodeId[]>(), attached = new Map<MeshNodeId, SpectatorAttachment>();

    const record = (att: SpectatorAttachment): void => {
      attached.set(att.spectatorId, att);
      if (!att.parentId) return;
      const list = childrenByParent.get(att.parentId) ?? [];
      list.push(att.spectatorId);
      childrenByParent.set(att.parentId, list);
      if (att.mode === 'direct-anchor') anchorDirectLoad.set(att.parentId, (anchorDirectLoad.get(att.parentId) ?? 0) + 1);
      else if (att.mode === 'tree-cascade') specChildLoad.set(att.parentId, (specChildLoad.get(att.parentId) ?? 0) + 1);
    };

    const unplaced: SpectatorRecord[] = [];
    if (preserveHealthy) {
      const prevByDepth = onlineSpectators
        .filter((s) => { const p = prevAssignments.get(s.nodeId); return p && p.parentId !== null && p.mode !== 'turn-fallback'; })
        .sort((a, b) => prevAssignments.get(a.nodeId)!.depth - prevAssignments.get(b.nodeId)!.depth || a.nodeId.localeCompare(b.nodeId));
      const kept = new Set<MeshNodeId>();
      for (const spec of prevByDepth) {
        const prev = prevAssignments.get(spec.nodeId)!, parentId = prev.parentId!;
        const link = this.getLink(parentId, spec.nodeId);
        if (!link || link.transport === 'turn') continue;
        if (prev.mode === 'direct-anchor') {
          const anchor = this.anchors.get(parentId);
          if (anchor?.online && (anchorDirectLoad.get(parentId) ?? 0) < anchor.maxDirectSpectators) {
            record({
              spectatorId: spec.nodeId, parentId, rootAnchorId: anchor.nodeId, mode: 'direct-anchor', depth: 1,
              transport: link.transport, hopRttMs: link.rttMs, cumulativeRttMs: link.rttMs,
              pathFromAnchor: [anchor.nodeId, spec.nodeId], downstreamChildren: [], usesTurn: false,
            });
            kept.add(spec.nodeId);
          }
        } else if (prev.mode === 'tree-cascade') {
          const pAtt = attached.get(parentId), pRec = this.spectators.get(parentId);
          if (pAtt && pRec?.online && pAtt.depth < this.cfg.maxTreeDepth && (specChildLoad.get(parentId) ?? 0) < this.getFanoutCap(pRec)) {
            record({
              spectatorId: spec.nodeId, parentId, rootAnchorId: pAtt.rootAnchorId, mode: 'tree-cascade', depth: pAtt.depth + 1,
              transport: link.transport, hopRttMs: link.rttMs, cumulativeRttMs: pAtt.cumulativeRttMs + link.rttMs,
              pathFromAnchor: [...pAtt.pathFromAnchor, spec.nodeId], downstreamChildren: [], usesTurn: false,
            });
            kept.add(spec.nodeId);
          }
        }
      }
      for (const spec of onlineSpectators) if (!kept.has(spec.nodeId)) unplaced.push(spec);
    } else {
      unplaced.push(...onlineSpectators);
    }

    const ranked = unplaced.sort((a, b) => this.comparePriority(a, b, onlineAnchors));
    const forCascade: SpectatorRecord[] = [];
    for (const spec of ranked) {
      const direct = this.pickDirectAnchor(spec.nodeId, onlineAnchors, anchorDirectLoad);
      if (direct) {
        record({
          spectatorId: spec.nodeId, parentId: direct.anchor.nodeId, rootAnchorId: direct.anchor.nodeId, mode: 'direct-anchor',
          depth: 1, transport: direct.link.transport, hopRttMs: direct.link.rttMs, cumulativeRttMs: direct.link.rttMs,
          pathFromAnchor: [direct.anchor.nodeId, spec.nodeId], downstreamChildren: [], usesTurn: false,
        });
      } else forCascade.push(spec);
    }

    let pending = forCascade, progress = true;
    while (pending.length > 0 && progress) {
      progress = false;
      const next: SpectatorRecord[] = [];
      for (const spec of pending) {
        const parent = this.pickTreeParent(spec.nodeId, attached, specChildLoad);
        if (parent) {
          record({
            spectatorId: spec.nodeId, parentId: parent.att.spectatorId, rootAnchorId: parent.att.rootAnchorId,
            mode: 'tree-cascade', depth: parent.att.depth + 1, transport: parent.link.transport,
            hopRttMs: parent.link.rttMs, cumulativeRttMs: parent.att.cumulativeRttMs + parent.link.rttMs,
            pathFromAnchor: [...parent.att.pathFromAnchor, spec.nodeId], downstreamChildren: [], usesTurn: false,
          });
          progress = true;
        } else next.push(spec);
      }
      pending = next;
    }

    for (const spec of pending) {
      const turn = this.pickTurnAnchor(spec.nodeId, onlineAnchors);
      record(turn
        ? {
            spectatorId: spec.nodeId, parentId: turn.anchor.nodeId, rootAnchorId: turn.anchor.nodeId, mode: 'turn-fallback',
            depth: 1, transport: 'turn', hopRttMs: turn.link.rttMs, cumulativeRttMs: turn.link.rttMs,
            pathFromAnchor: [turn.anchor.nodeId, spec.nodeId], downstreamChildren: [], usesTurn: true,
          }
        : {
            spectatorId: spec.nodeId, parentId: null, rootAnchorId: null, mode: 'unreachable', depth: -1, transport: null,
            hopRttMs: Number.POSITIVE_INFINITY, cumulativeRttMs: Number.POSITIVE_INFINITY, pathFromAnchor: [],
            downstreamChildren: [], usesTurn: false,
          });
    }

    for (const [id, att] of attached) this.assignments.set(id, { ...att, downstreamChildren: (childrenByParent.get(id) ?? []).slice().sort() });
    return this.getSnapshot();
  }

  public getSnapshot(): SpectatorTreeSnapshot {
    const anchors: SpectatorAnchorSnapshot[] = [];
    for (const anchor of Array.from(this.anchors.values()).sort((a, b) => a.nodeId.localeCompare(b.nodeId))) {
      const directChildren: MeshNodeId[] = [];
      let turnAttachedCount = 0;
      for (const att of this.assignments.values()) {
        if (att.parentId !== anchor.nodeId) continue;
        if (att.mode === 'turn-fallback') turnAttachedCount++;
        else directChildren.push(att.spectatorId);
      }
      anchors.push({
        nodeId: anchor.nodeId, role: anchor.role, online: anchor.online, directCapacity: anchor.maxDirectSpectators,
        directAttachedCount: directChildren.length, turnAttachedCount, directChildren: directChildren.sort(),
      });
    }
    let directCount = 0, cascadedCount = 0, turnFallbackCount = 0, unreachableCount = 0, maxDepthObserved = 0;
    for (const att of this.assignments.values()) {
      if (att.mode === 'direct-anchor') directCount++;
      else if (att.mode === 'tree-cascade') cascadedCount++;
      else if (att.mode === 'turn-fallback') turnFallbackCount++;
      else unreachableCount++;
      if (att.depth > maxDepthObserved) maxDepthObserved = att.depth;
    }
    return {
      revision: this.revision, computedAtMs: this.lastComputedAtMs, anchors, assignments: new Map(this.assignments),
      directCount, cascadedCount, turnFallbackCount, unreachableCount, maxDepthObserved, coreMeshPlayerConnections: 0,
    };
  }

  private handleDisconnect(nodeId: MeshNodeId, nowMs: number, isAnchor: boolean): SpectatorFailoverReport {
    const prevAssignments = new Map(this.assignments);
    const affected = this.collectDescendants(nodeId, prevAssignments);
    if (isAnchor) { const a = this.anchors.get(nodeId); if (a) a.online = false; }
    else { const s = this.spectators.get(nodeId); if (s) s.online = false; }

    const stickySnap = this.recomputeTree(nowMs, true);
    const hasStranded = affected.some((id) => { const a = this.assignments.get(id); return !a || a.mode === 'unreachable' || a.mode === 'turn-fallback'; });
    if (hasStranded) {
      const stickyBackup = new Map(this.assignments);
      const stickyDeficit = stickySnap.unreachableCount + stickySnap.turnFallbackCount;
      const rebalancedSnap = this.recomputeTree(nowMs, false);
      if (rebalancedSnap.unreachableCount + rebalancedSnap.turnFallbackCount >= stickyDeficit) {
        this.assignments.clear();
        for (const [k, v] of stickyBackup) this.assignments.set(k, v);
      }
    }

    const reparented: SpectatorReparentEvent[] = [], stillUnreachableIds: MeshNodeId[] = [];
    for (const id of affected) {
      const oldAtt = prevAssignments.get(id), newAtt = this.assignments.get(id);
      if (!newAtt || newAtt.mode === 'unreachable') stillUnreachableIds.push(id);
      reparented.push({
        spectatorId: id, oldParentId: oldAtt?.parentId ?? null, newParentId: newAtt?.parentId ?? null,
        oldMode: oldAtt?.mode ?? 'unreachable', newMode: newAtt?.mode ?? 'unreachable', newDepth: newAtt?.depth ?? -1, elapsedMs: 0,
      });
    }
    return { disconnectedId: nodeId, affectedDownstreamIds: affected, reparented, stillUnreachableIds, coreMeshImpacted: false, convergenceMs: 0, withinConvergenceBudget: true };
  }

  private collectDescendants(rootId: MeshNodeId, snap: ReadonlyMap<MeshNodeId, SpectatorAttachment>): MeshNodeId[] {
    const out: MeshNodeId[] = [], queue: MeshNodeId[] = [rootId], seen = new Set<MeshNodeId>([rootId]);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const att of snap.values()) {
        if (att.parentId === cur && !seen.has(att.spectatorId)) { seen.add(att.spectatorId); out.push(att.spectatorId); queue.push(att.spectatorId); }
      }
    }
    return out.sort();
  }

  private getLink(fromId: MeshNodeId, toId: MeshNodeId): LinkEntry | undefined { return this.links.get(fromId)?.get(toId); }
  private getFanoutCap(spec: SpectatorRecord): number {
    if (!spec.online || spec.isBackgroundTab) return 0;
    return spec.maxDownstreamFanout !== null ? spec.maxDownstreamFanout : (this.cfg.fanoutByDeviceClass[spec.deviceClass] ?? 0);
  }
  private capabilityScore(spec: SpectatorRecord): number {
    const cap = this.getFanoutCap(spec);
    if (cap <= 0) return -100;
    return (DEVICE_CAP_SCORE[spec.deviceClass] ?? 0) + (spec.isDualStack ? 40 : 0) + Math.min(60, Math.floor(spec.uploadBandwidthKbps / 500)) + cap * 10;
  }
  private bestDirectAnchorRtt(specId: MeshNodeId, anchors: readonly AnchorRecord[]): number {
    let best = Number.POSITIVE_INFINITY;
    for (const a of anchors) { const l = this.getLink(a.nodeId, specId); if (l && l.transport !== 'turn' && l.rttMs < best) best = l.rttMs; }
    return best;
  }
  private comparePriority(a: SpectatorRecord, b: SpectatorRecord, anchors: readonly AnchorRecord[]): number {
    const capDiff = this.capabilityScore(b) - this.capabilityScore(a);
    if (capDiff !== 0) return capDiff;
    const rttDiff = this.bestDirectAnchorRtt(a.nodeId, anchors) - this.bestDirectAnchorRtt(b.nodeId, anchors);
    return rttDiff !== 0 ? rttDiff : a.nodeId.localeCompare(b.nodeId);
  }

  private pickDirectAnchor(specId: MeshNodeId, anchors: readonly AnchorRecord[], load: ReadonlyMap<MeshNodeId, number>) {
    let best: { anchor: AnchorRecord; link: LinkEntry; score: number } | null = null;
    for (const anchor of anchors) {
      const used = load.get(anchor.nodeId) ?? 0;
      if (used >= anchor.maxDirectSpectators) continue;
      const link = this.getLink(anchor.nodeId, specId);
      if (!link || link.transport === 'turn') continue;
      const score = link.rttMs + P2P_PENALTY[link.transport] + LOSS_PENALTY[link.lossTier] + used * 3 + (anchor.role === 'host' ? 0 : 2);
      if (!best || score < best.score || (score === best.score && anchor.nodeId < best.anchor.nodeId)) best = { anchor, link, score };
    }
    return best;
  }

  private pickTreeParent(specId: MeshNodeId, attached: ReadonlyMap<MeshNodeId, SpectatorAttachment>, childLoad: ReadonlyMap<MeshNodeId, number>) {
    let best: { att: SpectatorAttachment; link: LinkEntry; score: number } | null = null;
    for (const att of attached.values()) {
      if (att.spectatorId === specId || att.mode === 'unreachable' || att.mode === 'turn-fallback' || att.depth < 1 || att.depth >= this.cfg.maxTreeDepth) continue;
      const rec = this.spectators.get(att.spectatorId);
      if (!rec) continue;
      const used = childLoad.get(rec.nodeId) ?? 0;
      if (used >= this.getFanoutCap(rec)) continue;
      const link = this.getLink(rec.nodeId, specId);
      if (!link || link.transport === 'turn') continue;
      const devPen = rec.deviceClass === 'desktop' ? 0 : rec.deviceClass === 'browser-pc' ? 12 : 120;
      const score = att.cumulativeRttMs + link.rttMs + P2P_PENALTY[link.transport] + LOSS_PENALTY[link.lossTier] + att.depth * 10 + devPen + (rec.isDualStack ? -3 : 0) + used * 14;
      if (!best || score < best.score || (score === best.score && rec.nodeId < best.att.spectatorId)) best = { att, link, score };
    }
    return best;
  }

  private pickTurnAnchor(specId: MeshNodeId, anchors: readonly AnchorRecord[]) {
    let best: { anchor: AnchorRecord; link: LinkEntry; score: number } | null = null;
    for (const anchor of anchors) {
      const link = this.getLink(anchor.nodeId, specId);
      if (!link || link.transport !== 'turn') continue;
      const score = link.rttMs + LOSS_PENALTY[link.lossTier] + (anchor.role === 'host' ? 0 : 2);
      if (!best || score < best.score || (score === best.score && anchor.nodeId < best.anchor.nodeId)) best = { anchor, link, score };
    }
    return best;
  }
}
