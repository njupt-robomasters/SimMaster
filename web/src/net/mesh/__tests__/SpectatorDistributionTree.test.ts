import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ANCHOR_FANOUT_CAPACITY,
  SPECTATOR_CONVERGENCE_BUDGET_MS,
  SpectatorDistributionTree,
  canSpectatorRelayToCore,
} from '../index';

describe('SpectatorDistributionTree — Outer Read-Only Fanout, Cascade & Failover', () => {
  it('1. attaches regular spectators directly to host/admin anchors and never touches regular players', () => {
    const tree = new SpectatorDistributionTree({ nowMs: 1000 });
    expect(tree.upsertAnchor({ nodeId: 'host-1', role: 'host', maxDirectSpectators: 8 }, 1000)).toBe(true);
    expect(tree.upsertAnchor({ nodeId: 'admin-1', role: 'admin', maxDirectSpectators: 8 }, 1000)).toBe(true);
    // Players and spectators MUST be rejected as spectator tree anchors
    expect(tree.upsertAnchor({ nodeId: 'player-red1', role: 'player' }, 1000)).toBe(false);
    expect(tree.upsertAnchor({ nodeId: 'spec-rogue', role: 'spectator' }, 1000)).toBe(false);

    for (let i = 1; i <= 6; i++) {
      const id = `spec-${i}`;
      tree.setBidirectionalReachability('host-1', id, i <= 3 ? 4 + i : 25 + i, i <= 3 ? 'lan' : 'ipv6');
      tree.setBidirectionalReachability('admin-1', id, i <= 3 ? 30 + i : 8 + i, 'ipv6');
      tree.upsertSpectator({ nodeId: id, deviceClass: 'browser-pc' }, 1000);
    }

    const snap = tree.getSnapshot();
    expect(snap.coreMeshPlayerConnections).toBe(0);
    expect(snap.directCount).toBe(6);
    expect(snap.cascadedCount).toBe(0);
    expect(snap.turnFallbackCount).toBe(0);
    expect(snap.unreachableCount).toBe(0);
    expect(snap.maxDepthObserved).toBe(1);
    expect(tree.getAttachment('spec-1')?.parentId).toBe('host-1');
    expect(tree.getAttachment('spec-4')?.parentId).toBe('admin-1');
  });

  it('2. overflows anchor fanout capacity (> 8) into high-capability PC spectator cascade while respecting depth caps', () => {
    const tree = new SpectatorDistributionTree({
      defaultAnchorFanoutCapacity: DEFAULT_ANCHOR_FANOUT_CAPACITY,
      maxTreeDepth: 3,
      nowMs: 1000,
    });
    tree.upsertAnchor({ nodeId: 'host-1', role: 'host', maxDirectSpectators: 8 }, 1000);

    // 8 high-capability PC spectators + 6 mobile spectators (all reachable from host & PCs)
    const pcIds = Array.from({ length: 8 }, (_, i) => `spec-pc-${i + 1}`);
    const mobileIds = Array.from({ length: 6 }, (_, i) => `spec-mob-${i + 1}`);

    for (const id of [...mobileIds, ...pcIds]) {
      tree.setBidirectionalReachability('host-1', id, 12, 'ipv6');
    }
    for (const pc of pcIds) {
      for (const mob of mobileIds) {
        tree.setBidirectionalReachability(pc, mob, 14, 'ipv4-direct');
      }
    }
    // Intentionally insert mobiles FIRST to prove capability ranking still seats PC spectators at Depth 1
    for (const mob of mobileIds) tree.upsertSpectator({ nodeId: mob, deviceClass: 'mobile' }, 1000);
    for (const pc of pcIds) tree.upsertSpectator({ nodeId: pc, deviceClass: 'desktop', isDualStack: true }, 1000);

    const snap = tree.getSnapshot();
    expect(snap.directCount).toBe(8);
    expect(snap.cascadedCount).toBe(6);
    expect(snap.turnFallbackCount).toBe(0);
    expect(snap.unreachableCount).toBe(0);
    expect(snap.maxDepthObserved).toBe(2);

    // All 8 direct host children are PC spectators; all 6 mobiles cascade under PC spectators (never under mobiles)
    for (const pc of pcIds) {
      const att = tree.getAttachment(pc)!;
      expect(att.mode).toBe('direct-anchor');
      expect(att.parentId).toBe('host-1');
      expect(att.depth).toBe(1);
    }
    for (const mob of mobileIds) {
      const att = tree.getAttachment(mob)!;
      expect(att.mode).toBe('tree-cascade');
      expect(pcIds).toContain(att.parentId);
      expect(att.rootAnchorId).toBe('host-1');
      expect(att.depth).toBe(2);
      expect(att.usesTurn).toBe(false);
    }
  });

  it('3. reparents downstream spectators cleanly (< 500ms) on intermediate PC disconnect with zero Core Mesh impact', () => {
    const tree = new SpectatorDistributionTree({ defaultAnchorFanoutCapacity: 2, spectatorTimeoutMs: 350, nowMs: 1000 });
    tree.upsertAnchor({ nodeId: 'host-1', role: 'host', maxDirectSpectators: 2 }, 1000);

    // Two PC spectators fill host's direct cap of 2; 4 downstream spectators cascade under them
    const pcs = ['pc-A', 'pc-B'];
    const leaves = ['leaf-1', 'leaf-2', 'leaf-3', 'leaf-4'];
    for (const pc of pcs) tree.setBidirectionalReachability('host-1', pc, 10, 'ipv6');
    for (const leaf of leaves) {
      tree.setBidirectionalReachability('pc-A', leaf, 12, 'ipv6');
      tree.setBidirectionalReachability('pc-B', leaf, 16, 'ipv6');
    }
    for (const pc of pcs) tree.upsertSpectator({ nodeId: pc, deviceClass: 'desktop', isDualStack: true, lastHeartbeatMs: 1000 }, 1000);
    for (const leaf of leaves) tree.upsertSpectator({ nodeId: leaf, deviceClass: 'browser-pc', lastHeartbeatMs: 1000 }, 1000);

    const childrenOfA = tree.getFanoutTargets('pc-A');
    const childrenOfB = tree.getFanoutTargets('pc-B');
    expect(childrenOfA.length).toBeGreaterThan(0);

    // Explicit disconnect of pc-A -> immediate reparenting onto pc-B, keeping pc-B's existing children stable
    const report = tree.onNodeDisconnect('pc-A', 1200);
    expect(report.coreMeshImpacted).toBe(false);
    expect(report.withinConvergenceBudget).toBe(true);
    expect(report.convergenceMs).toBeLessThan(SPECTATOR_CONVERGENCE_BUDGET_MS);
    expect(report.affectedDownstreamIds).toEqual(childrenOfA);
    expect(report.stillUnreachableIds).toEqual([]);

    for (const childId of childrenOfA) {
      const att = tree.getAttachment(childId)!;
      expect(att.parentId).toBe('pc-B');
      expect(att.mode).toBe('tree-cascade');
      expect(att.usesTurn).toBe(false);
    }
    for (const stableChild of childrenOfB) {
      expect(tree.getAttachment(stableChild)?.parentId).toBe('pc-B');
    }

    // Heartbeat-timeout failover (< 500ms) when pc-B goes silent while leaves can reach a backup PC
    tree.setBidirectionalReachability('host-1', 'pc-C', 11, 'ipv6');
    for (const leaf of leaves) tree.setBidirectionalReachability('pc-C', leaf, 13, 'ipv6');
    tree.upsertSpectator({ nodeId: 'pc-C', deviceClass: 'desktop', isDualStack: true, lastHeartbeatMs: 1500 }, 1500);
    for (const leaf of leaves) tree.recordSpectatorHeartbeat(leaf, 1500);
    // pc-B last heartbeat was at 1000 -> at t = 1360 (360ms >= 350ms, < 500ms), sweepTimeouts reparents cleanly!
    const sweep = tree.sweepTimeouts(1360);
    expect(sweep.coreMeshImpacted).toBe(false);
    expect(sweep.timedOutSpectatorIds).toEqual(['pc-B']);
    expect(sweep.failoverReports[0].withinConvergenceBudget).toBe(true);
    expect(sweep.failoverReports[0].convergenceMs).toBeLessThan(500);
    for (const leaf of leaves) {
      expect(tree.getAttachment(leaf)?.parentId).toBe('pc-C');
    }
  });

  it('4. selectively falls back ONLY unreachable spectators to TURN without forcing P2P spectators onto TURN', () => {
    const tree = new SpectatorDistributionTree({ defaultAnchorFanoutCapacity: 4, nowMs: 1000 });
    tree.upsertAnchor({ nodeId: 'host-1', role: 'host', maxDirectSpectators: 4 }, 1000);

    // 4 P2P spectators + 1 cascaded spectator + 1 isolated symmetric-NAT4 spectator with ONLY a TURN link
    for (let i = 1; i <= 4; i++) {
      tree.setBidirectionalReachability('host-1', `pc-${i}`, 10 + i, 'ipv6');
      tree.upsertSpectator({ nodeId: `pc-${i}`, deviceClass: 'desktop' }, 1000);
    }
    tree.setBidirectionalReachability('pc-1', 'leaf-p2p', 14, 'ipv4-direct');
    tree.upsertSpectator({ nodeId: 'leaf-p2p', deviceClass: 'mobile' }, 1000);

    // spec-turn-only cannot punch to host-1 or any PC spectator; only TURN works for this single spectator
    tree.setReachability('host-1', 'spec-turn-only', 68, 'turn');
    tree.upsertSpectator({ nodeId: 'spec-turn-only', deviceClass: 'browser-pc' }, 1000);

    const snap = tree.getSnapshot();
    expect(snap.directCount).toBe(4);
    expect(snap.cascadedCount).toBe(1);
    expect(snap.turnFallbackCount).toBe(1);
    expect(snap.unreachableCount).toBe(0);

    expect(tree.getAttachment('leaf-p2p')?.usesTurn).toBe(false);
    expect(tree.getAttachment('leaf-p2p')?.mode).toBe('tree-cascade');
    expect(tree.getAttachment('spec-turn-only')?.usesTurn).toBe(true);
    expect(tree.getAttachment('spec-turn-only')?.mode).toBe('turn-fallback');
    expect(tree.getAttachment('spec-turn-only')?.transport).toBe('turn');
  });

  it('5. enforces strict one-way read-only guard: spectators can NEVER push upstream or inject into Core Mesh', () => {
    expect(canSpectatorRelayToCore('spectator')).toBe(false);
    expect(canSpectatorRelayToCore('host')).toBe(true);
    expect(canSpectatorRelayToCore('admin')).toBe(true);
    expect(canSpectatorRelayToCore('player')).toBe(true);

    const tree = new SpectatorDistributionTree({ defaultAnchorFanoutCapacity: 1, nowMs: 1000 });
    tree.upsertAnchor({ nodeId: 'host-1', role: 'host', maxDirectSpectators: 1 }, 1000);
    tree.setBidirectionalReachability('host-1', 'pc-1', 10, 'lan');
    tree.setBidirectionalReachability('pc-1', 'leaf-1', 12, 'ipv6');
    tree.upsertSpectator({ nodeId: 'pc-1', deviceClass: 'desktop' }, 1000);
    tree.upsertSpectator({ nodeId: 'leaf-1', deviceClass: 'mobile' }, 1000);

    // Valid strictly downstream paths
    expect(tree.validateDownstreamDelivery('host-1', 'pc-1', 'spectator-tree')).toEqual({
      allowed: true, direction: 'downstream', fanoutChildren: ['leaf-1'],
    });
    expect(tree.validateDownstreamDelivery('pc-1', 'leaf-1', 'spectator-tree')).toEqual({
      allowed: true, direction: 'downstream', fanoutChildren: [],
    });

    // Upstream spectator -> parent / anchor strictly blocked
    expect(tree.validateDownstreamDelivery('leaf-1', 'pc-1', 'spectator-tree')).toEqual({
      allowed: false, reason: 'upstream-blocked',
    });
    expect(tree.validateDownstreamDelivery('pc-1', 'host-1', 'spectator-tree')).toEqual({
      allowed: false, reason: 'upstream-blocked',
    });

    // Core Mesh injection from any spectator strictly blocked
    expect(tree.validateDownstreamDelivery('pc-1', 'player-red1', 'core-mesh')).toEqual({
      allowed: false, reason: 'core-injection-blocked',
    });
    expect(tree.validateDownstreamDelivery('leaf-1', 'host-1', 'core-mesh')).toEqual({
      allowed: false, reason: 'core-injection-blocked',
    });
    expect(tree.validateDownstreamDelivery('pc-1', 'player-red1', 'spectator-tree')).toEqual({
      allowed: false, reason: 'core-injection-blocked',
    });
  });
});
