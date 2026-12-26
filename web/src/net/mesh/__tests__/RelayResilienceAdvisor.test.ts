import { describe, expect, it } from 'vitest';
import {
  LAST_RELAY_RESCUE_BUDGET_MS,
  LOBBY_NO_TURN_SYMMETRIC_WARNING,
  LinkStateRouter,
  RelayResilienceAdvisor,
  TOTAL_ISOLATION_DIAGNOSTIC_MESSAGE,
  TOTAL_ISOLATION_SUGGESTIONS,
  evaluateLobbyTurnAdvisory,
  type LocalNatProfile,
} from '../index';

describe('RelayResilienceAdvisor — Three-Stage Last-Relay-Leave & TURN-Unavailable State Machine', () => {
  it('Stage 1 (Pre-join Lobby): never blocks joining when TURN is unavailable; emits yellow warning ONLY for symmetric-nat4 without TURN', () => {
    const noTurn = { status: 'unavailable' as const, available: false, probedAtMs: 100 };
    const hasTurn = { status: 'available' as const, available: true, rttMs: 48, probedAtMs: 100 };

    // Non-symmetric NAT profiles stay calm (no warning, never blocking) even when TURN is unavailable
    for (const nat of ['lan', 'ipv6', 'open-nat'] as LocalNatProfile[]) {
      const res = evaluateLobbyTurnAdvisory(nat, noTurn);
      expect(res.canJoinRoom).toBe(true);
      expect(res.blocking).toBe(false);
      expect(res.severity).toBe('none');
      expect(res.message).toBeNull();
      expect(res.turnIndicator).toBe('gray');
    }

    // symmetric-nat4 + TURN available -> green light, no warning
    const symWithTurn = evaluateLobbyTurnAdvisory('symmetric-nat4', hasTurn);
    expect(symWithTurn.canJoinRoom).toBe(true);
    expect(symWithTurn.turnIndicator).toBe('green');
    expect(symWithTurn.severity).toBe('none');
    expect(symWithTurn.message).toBeNull();

    // symmetric-nat4 + TURN unavailable -> gentle yellow advisory, STILL never blocks joining!
    const advisor = new RelayResilienceAdvisor();
    const symNoTurn = advisor.updateLobbyProbe('symmetric-nat4', noTurn);
    expect(symNoTurn.canJoinRoom).toBe(true);
    expect(symNoTurn.blocking).toBe(false);
    expect(symNoTurn.turnIndicator).toBe('amber');
    expect(symNoTurn.severity).toBe('warning');
    expect(symNoTurn.message).toBe(LOBBY_NO_TURN_SYMMETRIC_WARNING);
    expect(symNoTurn.message).toBe('当前无 TURN 备用中继，若可中继成员全部离开可能断链');
  });

  it('Stage 2 (In-match < 2s Rescue): recovers via alternate core relay, direct ICE renegotiation, or seamless TURN keepalive', () => {
    // 2A: Alternate core relay switch within < 2s
    const advRelay = new RelayResilienceAdvisor({
      natProfile: 'symmetric-nat4',
      turnProbe: { status: 'unavailable', available: false, probedAtMs: 100 },
    });
    advRelay.markMatchConnected();
    const planA = advRelay.onLastCoreRelayDeparted({
      departedRelayId: 'relay-1',
      affectedPeerIds: ['p2', 'p3'],
      alternateCoreRelayIds: ['relay-2'],
      canAttemptDirectIce: true,
      nowMs: 5000,
    });
    expect(planA.stage).toBe('rescuing');
    expect(planA.deadlineMs - planA.startedAtMs).toBeLessThan(LAST_RELAY_RESCUE_BUDGET_MS);
    expect(planA.plannedSteps).toEqual(['recompute-routes', 'switch-core-relay', 'ice-renegotiate']);

    const recA = advRelay.reportRescueProgress({ nowMs: 5350, recomputedRouteFound: true, alternateRelayId: 'relay-2' });
    expect(recA.stage).toBe('recovered');
    expect(recA.recoveredVia).toBe('alternate-core-relay');
    expect(recA.matchInterrupted).toBe(false);
    expect(recA.rescueElapsedMs).toBe(350);

    // 2B: Direct ICE renegotiation succeeds within < 2s
    const advIce = new RelayResilienceAdvisor({
      natProfile: 'open-nat',
      turnProbe: { status: 'unavailable', available: false, probedAtMs: 100 },
    });
    advIce.markMatchConnected();
    advIce.onLastCoreRelayDeparted({ departedRelayId: 'relay-1', affectedPeerIds: ['p2'], nowMs: 8000 });
    const recB = advIce.reportRescueProgress({ nowMs: 8750, directIceSucceeded: true });
    expect(recB.stage).toBe('recovered');
    expect(recB.recoveredVia).toBe('direct-ice');
    expect(recB.matchInterrupted).toBe(false);
    expect(recB.rescueElapsedMs).toBe(750);

    // 2C: Direct & core relay exhausted, TURN available -> seamless TURN keepalive within < 2s
    const advTurn = new RelayResilienceAdvisor({
      natProfile: 'symmetric-nat4',
      turnProbe: { status: 'available', available: true, rttMs: 55, probedAtMs: 100 },
    });
    advTurn.markMatchConnected();
    const planC = advTurn.onLastCoreRelayDeparted({ departedRelayId: 'relay-1', affectedPeerIds: ['p2', 'p3'], nowMs: 10000 });
    expect(planC.plannedSteps).toContain('turn-keepalive');
    expect(planC.turnFallbackReady).toBe(true);

    const midC = advTurn.reportRescueProgress({ nowMs: 10900, directAndRelayExhausted: true });
    expect(midC.stage).toBe('rescuing');
    expect(midC.nextAction).toBe('turn-keepalive');

    const recC = advTurn.reportRescueProgress({ nowMs: 11350, turnKeepaliveEstablished: true });
    expect(recC.stage).toBe('recovered');
    expect(recC.recoveredVia).toBe('turn-keepalive');
    expect(recC.matchInterrupted).toBe(false);
    expect(recC.rescueElapsedMs).toBe(1350);
    expect(recC.rescueElapsedMs!).toBeLessThan(LAST_RELAY_RESCUE_BUDGET_MS);
  });

  it('Stage 3 (Total Isolation): outputs accurate self-connectivity diagnostic + suggestions without ever blaming a healthy room', () => {
    const advisor = new RelayResilienceAdvisor({
      natProfile: 'symmetric-nat4',
      turnProbe: { status: 'unavailable', available: false, probedAtMs: 100 },
    });
    advisor.markMatchConnected();
    advisor.onLastCoreRelayDeparted({
      departedRelayId: 'relay-last',
      affectedPeerIds: ['host-1', 'player-2', 'player-3'],
      nowMs: 20000,
    });

    const isolated = advisor.reportRescueProgress({
      nowMs: 21200,
      directAndRelayExhausted: true,
      otherPeersHealthy: true,
    });
    expect(isolated.stage).toBe('isolated');
    expect(isolated.attribution).toBe('self-connectivity-isolated');
    expect(isolated.blamesRoom).toBe(false);
    expect(isolated.shouldTriggerHostMigration).toBe(false);
    expect(isolated.matchInterrupted).toBe(true);
    expect(isolated.diagnosticMessage).toBe(TOTAL_ISOLATION_DIAGNOSTIC_MESSAGE);
    expect(isolated.diagnosticMessage).toBe('无法直连且当前无可用中继与 TURN 备用中继');
    expect(isolated.diagnosticMessage).not.toContain('房间');
    expect(isolated.suggestions).toEqual([...TOTAL_ISOLATION_SUGGESTIONS]);
    expect(isolated.suggestions).toEqual(['开启 IPv6', '配置自定义 TURN', '切换网络']);

    // Also verifies deadline expiration (< 2s) cleanly transitions into Stage 3
    const timeoutAdvisor = new RelayResilienceAdvisor({
      natProfile: 'symmetric-nat4',
      turnProbe: { status: 'available', available: true, probedAtMs: 100 },
    });
    timeoutAdvisor.markMatchConnected();
    timeoutAdvisor.onLastCoreRelayDeparted({ departedRelayId: 'relay-last', affectedPeerIds: ['p2'], nowMs: 30000 });
    const timedOut = timeoutAdvisor.reportRescueProgress({ nowMs: 32000, otherPeersHealthy: true });
    expect(timedOut.stage).toBe('isolated');
    expect(timedOut.attribution).toBe('self-connectivity-isolated');
    expect(timedOut.blamesRoom).toBe(false);
  });

  it('Stage 3 Host-Only Drop vs Self Isolation: flags host-only offline for automatic host migration using LinkStateRouter snapshots', () => {
    const rSelf = new LinkStateRouter('p-self', { role: 'player', nowMs: 1000 });
    const rHost = new LinkStateRouter('p-host', { role: 'host', nowMs: 1000 });
    const rPeer2 = new LinkStateRouter('p-peer2', { role: 'admin', nowMs: 1000 });

    // Initially all 3 are mutually connected
    rSelf.upsertDirectNeighbor('p-host', 12, 'ipv6', 1000);
    rHost.upsertDirectNeighbor('p-self', 12, 'ipv6', 1000);
    rSelf.upsertDirectNeighbor('p-peer2', 14, 'ipv6', 1000);
    rPeer2.upsertDirectNeighbor('p-self', 14, 'ipv6', 1000);
    rHost.upsertDirectNeighbor('p-peer2', 10, 'ipv6', 1000);
    rPeer2.upsertDirectNeighbor('p-host', 10, 'ipv6', 1000);
    rSelf.ingestLsa(rHost.getLocalLsa(), 1000);
    rSelf.ingestLsa(rPeer2.getLocalLsa(), 1000);

    const advisor = new RelayResilienceAdvisor({
      natProfile: 'open-nat',
      turnProbe: { status: 'unavailable', available: false, probedAtMs: 500 },
    });
    const healthy = advisor.evaluateRouterSnapshot(rSelf.getTopologySnapshot(), {
      selfId: 'p-self', hostId: 'p-host', onlineCorePeerIds: ['p-self', 'p-host', 'p-peer2'], nowMs: 1000,
    });
    expect(healthy.stage).toBe('connected');
    expect(healthy.shouldTriggerHostMigration).toBe(false);

    // Host drops while p-self <-> p-peer2 remain healthy
    rSelf.onNeighborTimeout('p-host', 2600);
    rPeer2.onNeighborTimeout('p-host', 2600);
    rSelf.ingestLsa(rPeer2.getLocalLsa(), 2600);

    const hostDropped = advisor.evaluateRouterSnapshot(rSelf.getTopologySnapshot(), {
      selfId: 'p-self', hostId: 'p-host', onlineCorePeerIds: ['p-self', 'p-host', 'p-peer2'], otherPeersHealthy: true, nowMs: 2600,
    });
    expect(hostDropped.attribution).toBe('host-only-offline-migrate');
    expect(hostDropped.shouldTriggerHostMigration).toBe(true);
    expect(hostDropped.blamesRoom).toBe(false);
    expect(hostDropped.matchInterrupted).toBe(false);
    expect(hostDropped.nextAction).toBe('trigger-host-migration');

    // Now p-self loses its last peer p-peer2 too -> enters Stage 2 rescue, then Stage 3 self-isolation (NOT host migration)
    rSelf.onNeighborTimeout('p-peer2', 4000);
    const rescuing = advisor.evaluateRouterSnapshot(rSelf.getTopologySnapshot(), {
      selfId: 'p-self', hostId: 'p-peer2', onlineCorePeerIds: ['p-self', 'p-peer2', 'p-peer3'], otherPeersHealthy: true, nowMs: 4000,
    });
    expect(rescuing.stage).toBe('rescuing');

    const isolated = advisor.evaluateRouterSnapshot(rSelf.getTopologySnapshot(), {
      selfId: 'p-self', hostId: 'p-peer2', onlineCorePeerIds: ['p-self', 'p-peer2', 'p-peer3'], otherPeersHealthy: true, nowMs: 5000,
    });
    expect(isolated.stage).toBe('isolated');
    expect(isolated.attribution).toBe('self-connectivity-isolated');
    expect(isolated.shouldTriggerHostMigration).toBe(false);
    expect(isolated.blamesRoom).toBe(false);
    expect(isolated.diagnosticMessage).toBe(TOTAL_ISOLATION_DIAGNOSTIC_MESSAGE);
  });
});
