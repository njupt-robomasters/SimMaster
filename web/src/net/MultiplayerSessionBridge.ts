import type { DataChannelIndex } from '@/contracts';
import { offlineLogger } from '@/logging';
import type { WebLocalSession, WebMatchSnapshot } from '@/sim/WebLocalSession';
import { startRoomFrameFallback } from './sync/roomFrameFallback';
import type { DecodedNetEnvelope } from './ProtoCodec';
import type { MultiplayerSnapshot, UnifiedMultiplayerManager } from './UnifiedMultiplayerManager';
import { slideRemotePrediction } from './sync/RemoteMotion';
import { RoomCombatSync } from './sync/RoomCombatSync';
import { RoomGameActions } from './sync/RoomGameActions';
import { frameDue, RoomMatchPublisher } from './sync/RoomMatchPublisher';
import { RoomMatchSync } from './sync/RoomMatchSync';
import { RoomRobotSync } from './sync/RoomRobotSync';
import { RoomSightSync } from './sync/RoomSightSync';

export { buildMatchTickFromSnapshot, type BuildMatchTickExtras } from './sync/buildMatchTick';

export interface MultiplayerSessionBridgeOptions {
  /** Enable fallback interval timer when stepFrame is not ticking (default: true). */
  enableFallbackTimer?: boolean;
  nowFn?: () => number;
  /** Optional wall-clock override (defaults to `Date.now()` in production; derived from `nowFn` in virtual-clock tests). */
  wallNowFn?: () => number;
  onLocalUpright?: (robotId: number) => void;
  onMatchSnapshotUpdated?: (snap: WebMatchSnapshot) => void;
}

/**
 * Live 4-Channel Gameplay Bridge connecting `UnifiedMultiplayerManager` ↔ `WebLocalSession`:
 * - Ch0: Host broadcasts `WorldFrame`, Clients transmit `ClientFrame` & apply `remoteMotion`
 *        without overwriting their local controlled robot.
 * - Ch1: Host broadcasts authoritative `MatchTick`; both sides sync deduplicated `RestingShots`.
 * - Ch2: Bidirectional `FireShot` (strictly echo-excluded by `senderPeerId`) and
 *        idempotent `HitReport` (deduplicated by `(attackerId, shotId)`).
 * - Automatically binds/unbinds on room join, leave, and host migration / host transfer.
 */
export class MultiplayerSessionBridge {
  private readonly mp: UnifiedMultiplayerManager;
  private readonly session: WebLocalSession;
  private readonly sight: RoomSightSync;
  private readonly enableFallbackTimer: boolean;
  private readonly nowFn: () => number;
  private readonly hasCustomNowFn: boolean;
  private readonly publisher: RoomMatchPublisher;
  private readonly robots: RoomRobotSync;
  private readonly combat: RoomCombatSync;
  private readonly actions: RoomGameActions;
  private readonly match: RoomMatchSync;

  private started = false;
  private activeRoomCode: string | null = null;
  private activeIsHost = false;
  private lastPoseSendMs = -Infinity;
  private lastRestingSendMs = -Infinity;

  private unsubMpState: (() => void) | null = null;
  private unsubFrame: (() => void) | null = null;
  private roomUnsubs: Array<() => void> = [];
  private stopFallback: (() => void) | null = null;
  private unsubVisibility: (() => void) | null = null;

  constructor(
    multiplayer: UnifiedMultiplayerManager,
    session: WebLocalSession,
    options: MultiplayerSessionBridgeOptions = {},
  ) {
    this.mp = multiplayer;
    this.session = session;
    this.sight = new RoomSightSync(multiplayer, session);
    this.enableFallbackTimer = options.enableFallbackTimer ?? true;
    this.hasCustomNowFn = options.nowFn !== undefined;
    this.nowFn = options.nowFn ?? (() => performance.now());
    const wallNowFn = options.wallNowFn ?? (options.nowFn ? () => Math.round(options.nowFn!()) : () => Date.now());
    this.publisher = new RoomMatchPublisher(multiplayer, session, this.nowFn, options.onMatchSnapshotUpdated, wallNowFn);
    this.robots = new RoomRobotSync(multiplayer, session, this.publisher, this.nowFn, () =>
      this.activeRoomCode ? (this.activeIsHost ? 'host' : 'guest') : null,
    );
    this.combat = new RoomCombatSync(multiplayer, session, this.publisher, this.nowFn, () => this.activeIsHost);
    this.actions = new RoomGameActions(multiplayer, session, this.publisher, id => {
      options.onLocalUpright?.(id);
      this.pumpNow(this.nowFn(), true);
    });
    this.match = new RoomMatchSync(
      multiplayer, session, this.robots, this.combat, this.publisher, this.nowFn,
    );
  }

  private readonly advance = (): void => {
    this.mp.tickSelfHealing();
    this.pumpNow();
  };

  private normalizeMonotonicMs(rawMs?: number): number {
    if (rawMs === undefined) return this.nowFn();
    // External callers may still pass `Date.now()` while the bridge runs on monotonic `performance.now()`.
    if (!this.hasCustomNowFn && rawMs > 1e11) {
      const mono = this.nowFn();
      if (mono < 1e11) return mono;
    }
    return rawMs;
  }

  isBound(): boolean {
    return this.activeRoomCode !== null;
  }

  uprightRobot(robotId: number): void {
    this.actions.uprightRobot(robotId);
  }

  sendSentryCommand(robotId: number, command: number): boolean {
    return this.started && this.actions.localSentryCommand(robotId, command);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.session.setAuthorityGuard(() => this.mp.isMutationFrozen());
    this.unsubMpState = this.mp.subscribe((snap) => this.reconcileRoomLifecycle(snap));
    this.unsubFrame = this.session.subscribeStepFrame(this.advance);
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      const onVis = () => {
        if (this.activeRoomCode) {
          offlineLogger.info('NET', 'Page visibility', { hidden: document.hidden, isHost: this.activeIsHost });
          if (!document.hidden) this.advance();
        }
      };
      document.addEventListener('visibilitychange', onVis);
      this.unsubVisibility = () => document.removeEventListener('visibilitychange', onVis);
    }
    this.reconcileRoomLifecycle(this.mp.getSnapshot());
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.session.setAuthorityGuard();
    this.unsubMpState?.();
    this.unsubMpState = null;
    this.unsubFrame?.();
    this.unsubFrame = null;
    this.unsubVisibility?.();
    this.unsubVisibility = null;
    this.stopFallback?.();
    this.stopFallback = null;
    this.unbindRoom();
  }

  /**
   * Synchronously pumps outbound Ch0 poses, Ch1 `MatchTick` (host) & `RestingShots`
   * according to their configured cadences. Automatically driven on every `session.stepFrame()`
   * and callable directly in deterministic headless tests.
   */
  pumpNow(rawNowMs?: number, force = false): void {
    if (!this.activeRoomCode || this.mp.isMutationFrozen()) return;
    const snap = this.mp.getSnapshot();
    if (!snap.roomCode || snap.status === 'idle' || snap.arenaId !== this.session.getArenaId()) return;
    const nowMs = this.normalizeMonotonicMs(rawNowMs);

    // Keep a fractional 30 Hz phase so integer millisecond clocks never alternate
    // 17 and 50 ms pose intervals on a steady 60 FPS client. Skip missed frames.
    const period = 1000 / 30;
    const elapsed = nowMs - this.lastPoseSendMs;
    if (force || elapsed < 0 || Math.round(elapsed) >= Math.floor(period)) {
      this.lastPoseSendMs = force || elapsed < 0 || elapsed >= 2 * period ? nowMs : this.lastPoseSendMs + period;
      this.robots.reconcile(snap);
      this.robots.publishPose(snap);
      this.sight.publish(snap, nowMs);
    }

    this.publisher.pump(snap, nowMs, force);
    if (force || nowMs < this.lastRestingSendMs || frameDue(this.lastRestingSendMs, nowMs, 5)) {
      this.lastRestingSendMs = nowMs;
      this.combat.publishResting(nowMs);
    }
  }

  private reconcileRoomLifecycle(snap: MultiplayerSnapshot): void {
    this.session.setAdjudicationSuspended(this.mp.isMutationFrozen());
    if (snap.roomCode && this.mp.isMutationFrozen()) return;
    this.sight.reconcile(snap, this.nowFn());
    const inRoom = Boolean(snap.roomCode && snap.status !== 'idle');
    if (!inRoom) {
      if (this.activeRoomCode !== null) this.unbindRoom();
      return;
    }

    if (this.activeRoomCode !== snap.roomCode) {
      this.unbindRoom();
      this.bindRoom(snap);
    } else if (this.activeIsHost !== snap.isHost) {
      this.handleHostRoleChanged(snap);
    }

    if (this.activeRoomCode) this.match.syncRoomMeta(snap);
    this.robots.reconcile(snap);
  }

  private bindRoom(snap: MultiplayerSnapshot): void {
    this.activeRoomCode = snap.roomCode;
    this.session.setAdjudicationSuspended(this.mp.isMutationFrozen());
    this.activeIsHost = snap.isHost;
    this.publisher.beginRoom();
    this.lastPoseSendMs = -Infinity;
    this.lastRestingSendMs = -Infinity;
    this.match.clearRoom();

    if (this.enableFallbackTimer && !this.stopFallback) {
      this.stopFallback = startRoomFrameFallback(this.advance, () => this.nowFn() - this.lastPoseSendMs);
    }

    this.match.restoreRoomMatch(snap);

    this.mp.remoteSync.setMotionConstraint((id, start, predicted) => {
      const physics = this.session.getPhysicsBridge();
      const radius = physics.buildRobotObstacle(id)?.radiusM ?? 0;
      return slideRemotePrediction(this.session.getArenaId(), physics.getArenaCollider(), radius, start, predicted);
    });
    this.session.setRemoteMotionProvider(() => this.robots.sampleMotionTargets());
    this.session.setAuthoritativeOnlineSeatsProvider(() => this.robots.onlineSeatsForReset());
    this.session.setArmorHitFilter((hit) => this.combat.acceptLocalHit(hit));

    this.roomUnsubs = [
      this.session.subscribeShotFired((shot, policy) => {
        if (this.activeRoomCode) this.combat.publishShot(shot, policy);
      }),
      this.session.subscribeArmorHit((hit) => {
        if (this.activeRoomCode) this.combat.publishHit(hit);
      }),
      this.session.subscribeOverpowerTripped((robotId) => {
        if (this.activeRoomCode) this.actions.localOverpower(robotId, this.activeIsHost);
      }),
      this.session.subscribeArenaStarted((arenaId) => this.handleSessionArenaStarted(arenaId)),
      this.session.subscribeMatchReset((resetSeq) => {
        if (this.activeRoomCode && this.activeIsHost) this.match.hostMatchReset(resetSeq);
      }),
      this.mp.onWorldFrame((frame, robots) => this.robots.receiveWorldFrame(frame, robots)),
      this.mp.onMatchTick((tick) => {
        if (this.activeRoomCode && !this.activeIsHost) this.match.receiveMatchTick(tick);
      }),
      this.mp.onWelcome((tick) => {
        if (tick && this.activeRoomCode && !this.activeIsHost) this.match.receiveMatchTick(tick, true);
      }),
      this.mp.onEnvelope((peerId, channel, env) => this.handleInboundEnvelope(peerId, channel, env)),
    ];
  }

  private unbindRoom(): void {
    this.stopFallback?.();
    this.stopFallback = null;
    for (const unsub of this.roomUnsubs) unsub();
    this.roomUnsubs = [];

    this.sight.clear();
    this.session.setAdjudicationSuspended(false);
    this.mp.remoteSync.setMotionConstraint(undefined);
    this.session.setRemoteMotionProvider(null);
    this.session.setAuthoritativeOnlineSeatsProvider(null);
    this.session.setArmorHitFilter(null);
    this.session.applyAuthoritativeMatchTick(null);
    this.robots.disconnectRemotes();
    this.match.clearRoom();
    this.activeRoomCode = null;
    this.activeIsHost = false;
  }

  private handleHostRoleChanged(snap: MultiplayerSnapshot): void {
    this.activeIsHost = snap.isHost;
    if (snap.isHost) {
      this.match.restoreRoomMatch(snap);
      if (Array.isArray(snap.propStates)) this.session.hydrateFromPropStates(snap.propStates);
      if (snap.startingFormations) this.session.setStartingFormations(snap.startingFormations);
      this.publisher.observeSequence(this.session.getLatestMatchSnapshot().sequence);
      this.pumpNow(this.nowFn(), true);
    }
  }

  private handleSessionArenaStarted(arenaId: string): void {
    if (!this.activeRoomCode) return;
    this.robots.arenaStarted();
    const snap = this.mp.getSnapshot();
    if (!snap.roomCode || snap.status === 'idle' || snap.arenaId !== arenaId) return;
    const restored = this.match.restoreRoomMatch(snap);
    this.robots.reconcile(snap, { forceResetToOnlineOnly: !restored, suppressHostTick: true });
    const nowMs = this.nowFn();
    if (snap.isHost && !restored) {
      this.robots.resetTracksToSessionPoses(nowMs);
    }
    this.pumpNow(nowMs, true);
  }

  private handleInboundEnvelope(
    senderPeerId: string,
    channel: DataChannelIndex,
    envelope: DecodedNetEnvelope,
  ): void {
    if (!this.activeRoomCode || this.mp.isMutationFrozen()) return;
    const selfPeerId = this.mp.getSelfPeerId();
    if (!senderPeerId || senderPeerId === selfPeerId || senderPeerId === 'local') return;

    if (envelope.sightState && channel === 3) {
      this.sight.receive(senderPeerId, envelope.sightState, this.nowFn());
    } else if (envelope.fireShot) {
      this.combat.receiveShot(senderPeerId, envelope.fireShot);
    } else if (envelope.hitReport) {
      this.combat.receiveHit(senderPeerId, envelope.hitReport);
    } else if (envelope.restingShots) {
      this.combat.receiveResting(senderPeerId, envelope.restingShots);
    } else if (envelope.refereeCmd && channel === 3) {
      this.actions.receiveRefereeCommand(senderPeerId, envelope.refereeCmd);
    } else if (envelope.playerAction && this.activeIsHost) {
      this.actions.receivePlayerAction(senderPeerId, envelope.playerAction);
    } else if (envelope.propOverride?.state) {
      this.actions.receivePropOverride(senderPeerId, envelope.propOverride.state, this.activeIsHost);
    } else if (envelope.clientFrame && this.activeIsHost) {
      // Ensure newly arriving client robots are immediately brought online on Host too.
      this.robots.sampleMotionTargets();
    }
  }
}
