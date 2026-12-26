import { canRelayCoreTraffic, type MeshNodeId, type MeshNodeRole, type TopologyGraphSnapshot } from './OverlayTopologyModel';

export const LAST_RELAY_RESCUE_BUDGET_MS = 2000;
export const DEFAULT_RESCUE_DEADLINE_MS = 1800;

export const LOBBY_NO_TURN_SYMMETRIC_WARNING = '当前无 TURN 备用中继，若可中继成员全部离开可能断链';
export const TOTAL_ISOLATION_DIAGNOSTIC_MESSAGE = '无法直连且当前无可用中继与 TURN 备用中继';
export const TOTAL_ISOLATION_SUGGESTIONS = ['开启 IPv6', '配置自定义 TURN', '切换网络'] as const;
const HOST_MIGRATION_MESSAGE = '房主暂时离线，其余成员仍保持互通，已触发自动移交房主以继续比赛';

export type LocalNatProfile = 'lan' | 'ipv6' | 'open-nat' | 'symmetric-nat4';
export type TurnProbeStatus = 'unknown' | 'probing' | 'available' | 'unavailable';
export type TurnIndicatorColor = 'green' | 'amber' | 'gray';
export type AdvisorySeverity = 'none' | 'info' | 'warning' | 'error';
export type ResilienceStage = 'lobby' | 'connected' | 'rescuing' | 'recovered' | 'isolated';
export type RecoveryActionStep =
  | 'recompute-routes'
  | 'ice-renegotiate'
  | 'switch-core-relay'
  | 'turn-keepalive'
  | 'trigger-host-migration';
export type RecoveryMethod = 'alternate-core-relay' | 'direct-ice' | 'turn-keepalive' | 'host-migrated' | null;
export type IsolationAttribution = 'none' | 'self-connectivity-isolated' | 'host-only-offline-migrate' | 'remote-peer-offline';

export interface TurnProbeResult {
  status: TurnProbeStatus;
  available: boolean;
  rttMs?: number | null;
  probedAtMs: number;
  serverLabel?: string;
  errorCode?: string;
}

export interface LobbyReadinessAssessment {
  stage: 'lobby';
  natProfile: LocalNatProfile;
  turnAvailable: boolean;
  turnIndicator: TurnIndicatorColor;
  /** Always true: TURN unavailability must NEVER block joining a room. */
  canJoinRoom: true;
  blocking: false;
  severity: AdvisorySeverity;
  message: string | null;
}

export interface LastRelayDepartureEvent {
  departedRelayId: MeshNodeId;
  departedRelayRole?: MeshNodeRole;
  affectedPeerIds: readonly MeshNodeId[];
  nowMs: number;
  alternateCoreRelayIds?: readonly MeshNodeId[];
  canAttemptDirectIce?: boolean;
  remainingHealthyPeerIds?: readonly MeshNodeId[];
}

export interface RescuePlan {
  stage: ResilienceStage;
  departedRelayId: MeshNodeId;
  affectedPeerIds: readonly MeshNodeId[];
  startedAtMs: number;
  deadlineMs: number;
  budgetMs: number;
  plannedSteps: readonly RecoveryActionStep[];
  nextAction: RecoveryActionStep | null;
  shouldTriggerHostMigration: boolean;
  turnFallbackReady: boolean;
}

export interface RescueProgressUpdate {
  nowMs: number;
  recomputedRouteFound?: boolean;
  alternateRelayId?: MeshNodeId | null;
  directIceSucceeded?: boolean;
  directAndRelayExhausted?: boolean;
  turnKeepaliveEstablished?: boolean;
  turnFailed?: boolean;
  otherPeersHealthy?: boolean;
  departedWasHost?: boolean;
  remainingHealthyPeerIds?: readonly MeshNodeId[];
}

export interface HostDropContext {
  selfId: MeshNodeId;
  hostId: MeshNodeId | null;
  onlineCorePeerIds: readonly MeshNodeId[];
  otherPeersHealthy?: boolean;
  nowMs: number;
}

export interface ResilienceDiagnostic {
  stage: ResilienceStage;
  natProfile: LocalNatProfile;
  turnAvailable: boolean;
  turnIndicator: TurnIndicatorColor;
  canJoinRoom: true;
  severity: AdvisorySeverity;
  attribution: IsolationAttribution;
  /** Never true when other peers remain healthy — avoids blaming the room for local NAT/relay isolation. */
  blamesRoom: boolean;
  shouldTriggerHostMigration: boolean;
  matchInterrupted: boolean;
  recoveredVia: RecoveryMethod;
  nextAction: RecoveryActionStep | null;
  plannedSteps: readonly RecoveryActionStep[];
  rescueStartedAtMs: number | null;
  rescueDeadlineMs: number | null;
  rescueElapsedMs: number | null;
  diagnosticMessage: string | null;
  suggestions: readonly string[];
  departedRelayId: MeshNodeId | null;
  affectedPeerIds: readonly MeshNodeId[];
}

export interface RelayResilienceAdvisorOptions {
  natProfile?: LocalNatProfile;
  turnProbe?: TurnProbeResult;
  rescueBudgetMs?: number;
}

/** Stage 1 pure evaluator: never blocks joining; only emits yellow warning for `symmetric-nat4` without TURN. */
export function evaluateLobbyTurnAdvisory(natProfile: LocalNatProfile, turnProbe: TurnProbeResult): LobbyReadinessAssessment {
  const turnAvailable = Boolean(turnProbe.available && turnProbe.status !== 'unavailable');
  if (turnAvailable) {
    return { stage: 'lobby', natProfile, turnAvailable: true, turnIndicator: 'green', canJoinRoom: true, blocking: false, severity: 'none', message: null };
  }
  const warn = natProfile === 'symmetric-nat4' && turnProbe.status !== 'probing';
  return {
    stage: 'lobby', natProfile, turnAvailable: false, turnIndicator: warn ? 'amber' : 'gray',
    canJoinRoom: true, blocking: false, severity: warn ? 'warning' : 'none', message: warn ? LOBBY_NO_TURN_SYMMETRIC_WARNING : null,
  };
}

/** Stage 3 pure attribution helper distinguishing local self-isolation from host-only drops. */
export function evaluateRoomConnectivityAttribution(input: {
  reachablePeerIds: readonly MeshNodeId[];
  unreachablePeerIds: readonly MeshNodeId[];
  hostId: MeshNodeId | null;
  otherPeersHealthy: boolean;
  turnAvailable: boolean;
}): {
  attribution: IsolationAttribution; blamesRoom: boolean; shouldTriggerHostMigration: boolean;
  diagnosticMessage: string | null; suggestions: readonly string[];
} {
  const { reachablePeerIds, unreachablePeerIds, hostId, otherPeersHealthy } = input;
  if (unreachablePeerIds.length === 0) {
    return { attribution: 'none', blamesRoom: false, shouldTriggerHostMigration: false, diagnosticMessage: null, suggestions: [] };
  }
  if (hostId && unreachablePeerIds.length === 1 && unreachablePeerIds[0] === hostId && reachablePeerIds.length > 0) {
    return { attribution: 'host-only-offline-migrate', blamesRoom: false, shouldTriggerHostMigration: true, diagnosticMessage: HOST_MIGRATION_MESSAGE, suggestions: [] };
  }
  if (reachablePeerIds.length === 0) {
    return {
      attribution: 'self-connectivity-isolated', blamesRoom: false, shouldTriggerHostMigration: false,
      diagnosticMessage: TOTAL_ISOLATION_DIAGNOSTIC_MESSAGE, suggestions: TOTAL_ISOLATION_SUGGESTIONS,
    };
  }
  return {
    attribution: otherPeersHealthy ? 'remote-peer-offline' : 'self-connectivity-isolated',
    blamesRoom: false,
    shouldTriggerHostMigration: Boolean(hostId && unreachablePeerIds.includes(hostId) && reachablePeerIds.length > 0),
    diagnosticMessage: otherPeersHealthy ? null : TOTAL_ISOLATION_DIAGNOSTIC_MESSAGE,
    suggestions: otherPeersHealthy ? [] : TOTAL_ISOLATION_SUGGESTIONS,
  };
}

/**
 * Three-Stage Last-Relay-Leave & TURN-Unavailable Diagnostic State Machine:
 * - Stage 1 (Pre-join Lobby): non-blocking silent TURN probe + symmetric-NAT4 yellow advisory.
 * - Stage 2 (In-match < 2s Rescue): route recompute -> alternate core relay / ICE renegotiation -> TURN keepalive.
 * - Stage 3 (Total Isolation / Host-Only Drop): exact self-connectivity attribution with actionable suggestions,
 *   never blaming a healthy room, and flagging host-only drops for automatic host migration.
 */
export class RelayResilienceAdvisor {
  private readonly rescueBudgetMs: number;
  private natProfile: LocalNatProfile;
  private turnProbe: TurnProbeResult;
  private state: ResilienceDiagnostic;

  constructor(options: RelayResilienceAdvisorOptions = {}) {
    this.rescueBudgetMs = Math.min(LAST_RELAY_RESCUE_BUDGET_MS - 1, Math.max(250, Math.floor(options.rescueBudgetMs ?? DEFAULT_RESCUE_DEADLINE_MS)));
    this.natProfile = options.natProfile ?? 'open-nat';
    this.turnProbe = options.turnProbe ?? { status: 'unknown', available: false, probedAtMs: 0 };
    this.state = this.buildLobbyState();
  }

  public getState(): ResilienceDiagnostic {
    return { ...this.state, plannedSteps: [...this.state.plannedSteps], suggestions: [...this.state.suggestions], affectedPeerIds: [...this.state.affectedPeerIds] };
  }

  /** Stage 1: updates silent TURN probe & local NAT classification in lobby without ever blocking room entry. */
  public updateLobbyProbe(natProfile: LocalNatProfile, turnProbe: TurnProbeResult): LobbyReadinessAssessment {
    this.natProfile = natProfile;
    this.turnProbe = turnProbe;
    const assessment = evaluateLobbyTurnAdvisory(natProfile, turnProbe);
    this.state = this.state.stage === 'lobby'
      ? this.buildLobbyState()
      : { ...this.state, natProfile, turnAvailable: assessment.turnAvailable, turnIndicator: assessment.turnIndicator };
    return assessment;
  }

  /** Marks local node as joined & healthy inside a match. */
  public markMatchConnected(): ResilienceDiagnostic {
    this.state = this.baseState('connected');
    return this.getState();
  }

  /** Stage 2: handles last core relay departure with bounded `< 2s` rescue plan (or host-only migration). */
  public onLastCoreRelayDeparted(event: LastRelayDepartureEvent): RescuePlan {
    const turnReady = this.isTurnAvailable();
    const healthyRemaining = event.remainingHealthyPeerIds ?? [];
    const affectedSet = new Set(event.affectedPeerIds);
    const deadlineMs = event.nowMs + this.rescueBudgetMs;

    if (
      event.departedRelayRole === 'host' &&
      healthyRemaining.length > 0 &&
      (affectedSet.size === 0 || (affectedSet.size === 1 && affectedSet.has(event.departedRelayId)))
    ) {
      const steps: RecoveryActionStep[] = ['recompute-routes', 'trigger-host-migration'];
      this.state = {
        ...this.baseState('recovered'),
        severity: 'info', attribution: 'host-only-offline-migrate', shouldTriggerHostMigration: true,
        recoveredVia: 'host-migrated', nextAction: 'trigger-host-migration', plannedSteps: steps,
        rescueStartedAtMs: event.nowMs, rescueDeadlineMs: deadlineMs, rescueElapsedMs: 0,
        diagnosticMessage: HOST_MIGRATION_MESSAGE, departedRelayId: event.departedRelayId, affectedPeerIds: [...event.affectedPeerIds],
      };
      return {
        stage: 'recovered', departedRelayId: event.departedRelayId, affectedPeerIds: [...event.affectedPeerIds],
        startedAtMs: event.nowMs, deadlineMs, budgetMs: this.rescueBudgetMs, plannedSteps: steps,
        nextAction: 'trigger-host-migration', shouldTriggerHostMigration: true, turnFallbackReady: turnReady,
      };
    }

    const hasAlternate = (event.alternateCoreRelayIds?.length ?? 0) > 0;
    const canIce = event.canAttemptDirectIce !== false;
    const steps: RecoveryActionStep[] = ['recompute-routes'];
    if (hasAlternate) steps.push('switch-core-relay');
    if (canIce) steps.push('ice-renegotiate');
    if (turnReady) steps.push('turn-keepalive');

    const nextAction: RecoveryActionStep = hasAlternate
      ? 'switch-core-relay'
      : canIce
        ? 'ice-renegotiate'
        : turnReady
          ? 'turn-keepalive'
          : 'recompute-routes';

    this.state = {
      ...this.baseState('rescuing'),
      severity: 'warning', nextAction, plannedSteps: steps,
      rescueStartedAtMs: event.nowMs, rescueDeadlineMs: deadlineMs, rescueElapsedMs: 0,
      diagnosticMessage: '核心中继离开，正在 2 秒内切换备用路径并尝试直连重协商',
      departedRelayId: event.departedRelayId, affectedPeerIds: [...event.affectedPeerIds],
    };
    return {
      stage: 'rescuing', departedRelayId: event.departedRelayId, affectedPeerIds: [...event.affectedPeerIds],
      startedAtMs: event.nowMs, deadlineMs, budgetMs: this.rescueBudgetMs, plannedSteps: steps,
      nextAction, shouldTriggerHostMigration: false, turnFallbackReady: turnReady,
    };
  }

  /** Advances Stage 2 rescue toward recovery, TURN keepalive, host migration, or Stage 3 total isolation. */
  public reportRescueProgress(update: RescueProgressUpdate): ResilienceDiagnostic {
    const startedAt = this.state.rescueStartedAtMs ?? update.nowMs;
    const deadlineMs = this.state.rescueDeadlineMs ?? startedAt + this.rescueBudgetMs;
    const elapsedMs = Math.max(0, update.nowMs - startedAt);
    const turnReady = this.isTurnAvailable() && !update.turnFailed;

    if (update.departedWasHost && (update.remainingHealthyPeerIds?.length ?? 0) > 0) {
      this.state = {
        ...this.state, stage: 'recovered', severity: 'info', attribution: 'host-only-offline-migrate',
        blamesRoom: false, shouldTriggerHostMigration: true, matchInterrupted: false, recoveredVia: 'host-migrated',
        nextAction: 'trigger-host-migration', rescueElapsedMs: elapsedMs, diagnosticMessage: HOST_MIGRATION_MESSAGE, suggestions: [],
      };
      return this.getState();
    }
    if (update.recomputedRouteFound || update.alternateRelayId) {
      return this.finishRecovery('alternate-core-relay', elapsedMs, 'none', null);
    }
    if (update.directIceSucceeded) {
      return this.finishRecovery('direct-ice', elapsedMs, 'none', null);
    }
    if (update.turnKeepaliveEstablished) {
      return this.finishRecovery('turn-keepalive', elapsedMs, 'info', '已无缝切换至 TURN 保活，当前对局未中断');
    }
    if (update.directAndRelayExhausted) {
      if (turnReady && update.nowMs < deadlineMs) {
        this.state = {
          ...this.state, stage: 'rescuing', severity: 'warning', nextAction: 'turn-keepalive',
          rescueElapsedMs: elapsedMs, diagnosticMessage: '直连与备用中继均不可用，正在无缝切换 TURN 保活',
        };
        return this.getState();
      }
      return this.enterTotalIsolation(elapsedMs);
    }
    if (update.nowMs >= deadlineMs) return this.enterTotalIsolation(elapsedMs);

    this.state = { ...this.state, rescueElapsedMs: elapsedMs };
    return this.getState();
  }

  /** Evaluates a `LinkStateRouter` topology snapshot directly to detect host-only drops, relay loss, or isolation. */
  public evaluateRouterSnapshot(snapshot: TopologyGraphSnapshot, ctx: HostDropContext): ResilienceDiagnostic {
    const reachable: MeshNodeId[] = [], unreachable: MeshNodeId[] = [];
    for (const peerId of ctx.onlineCorePeerIds) {
      if (peerId === ctx.selfId) continue;
      if (snapshot.routes.has(peerId)) reachable.push(peerId);
      else unreachable.push(peerId);
    }
    if (unreachable.length === 0) {
      return this.state.stage === 'rescuing'
        ? this.reportRescueProgress({ nowMs: ctx.nowMs, recomputedRouteFound: true })
        : this.markMatchConnected();
    }
    const attr = evaluateRoomConnectivityAttribution({
      reachablePeerIds: reachable, unreachablePeerIds: unreachable,
      hostId: ctx.hostId, otherPeersHealthy: ctx.otherPeersHealthy ?? true, turnAvailable: this.isTurnAvailable(),
    });
    if (attr.shouldTriggerHostMigration && attr.attribution === 'host-only-offline-migrate') {
      this.onLastCoreRelayDeparted({
        departedRelayId: ctx.hostId!, departedRelayRole: 'host',
        affectedPeerIds: unreachable, remainingHealthyPeerIds: reachable, nowMs: ctx.nowMs,
      });
      return this.getState();
    }
    if (reachable.length === 0) {
      const altRelays = snapshot.nodes
        .filter((n) => !n.isSelf && canRelayCoreTraffic(n.role) && snapshot.routes.has(n.nodeId))
        .map((n) => n.nodeId);
      if (this.state.stage === 'connected' || this.state.stage === 'recovered') {
        this.onLastCoreRelayDeparted({
          departedRelayId: unreachable[0], affectedPeerIds: unreachable, alternateCoreRelayIds: altRelays, nowMs: ctx.nowMs,
        });
        return this.getState();
      }
      if (this.state.stage === 'rescuing') {
        return this.reportRescueProgress({
          nowMs: ctx.nowMs, directAndRelayExhausted: !this.isTurnAvailable(), otherPeersHealthy: ctx.otherPeersHealthy ?? true,
        });
      }
      return this.enterTotalIsolation(0);
    }
    this.state = {
      ...this.baseState('connected'),
      attribution: attr.attribution, shouldTriggerHostMigration: attr.shouldTriggerHostMigration,
      diagnosticMessage: attr.diagnosticMessage, suggestions: attr.suggestions, affectedPeerIds: unreachable,
    };
    return this.getState();
  }

  private finishRecovery(via: RecoveryMethod, elapsedMs: number, severity: AdvisorySeverity, msg: string | null): ResilienceDiagnostic {
    this.state = {
      ...this.state, stage: 'recovered', severity, attribution: 'none', blamesRoom: false,
      shouldTriggerHostMigration: false, matchInterrupted: false, recoveredVia: via,
      nextAction: null, rescueElapsedMs: elapsedMs, diagnosticMessage: msg, suggestions: [],
    };
    return this.getState();
  }

  private enterTotalIsolation(elapsedMs: number): ResilienceDiagnostic {
    this.state = {
      ...this.state, stage: 'isolated', severity: 'error', attribution: 'self-connectivity-isolated',
      blamesRoom: false, shouldTriggerHostMigration: false, matchInterrupted: true, recoveredVia: null,
      nextAction: null, rescueElapsedMs: elapsedMs, diagnosticMessage: TOTAL_ISOLATION_DIAGNOSTIC_MESSAGE,
      suggestions: TOTAL_ISOLATION_SUGGESTIONS,
    };
    return this.getState();
  }

  private isTurnAvailable(): boolean { return Boolean(this.turnProbe.available && this.turnProbe.status !== 'unavailable'); }

  private baseState(stage: ResilienceStage): ResilienceDiagnostic {
    const lobby = evaluateLobbyTurnAdvisory(this.natProfile, this.turnProbe);
    return {
      stage, natProfile: this.natProfile, turnAvailable: lobby.turnAvailable, turnIndicator: lobby.turnIndicator,
      canJoinRoom: true, severity: 'none', attribution: 'none', blamesRoom: false, shouldTriggerHostMigration: false,
      matchInterrupted: false, recoveredVia: null, nextAction: null, plannedSteps: [],
      rescueStartedAtMs: null, rescueDeadlineMs: null, rescueElapsedMs: null,
      diagnosticMessage: null, suggestions: [], departedRelayId: null, affectedPeerIds: [],
    };
  }

  private buildLobbyState(): ResilienceDiagnostic {
    const lobby = evaluateLobbyTurnAdvisory(this.natProfile, this.turnProbe);
    return { ...this.baseState('lobby'), severity: lobby.severity, diagnosticMessage: lobby.message };
  }
}
