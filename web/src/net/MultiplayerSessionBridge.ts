import type { DataChannelIndex, MatchSnapshot } from '@/contracts';
import type { ArmorHitEvent0x0206, ProjectileInstance } from '@/sim/combat/BallisticsEngine';
import type { RemoteRobotMotionTarget } from '@/sim/physics/KinematicFallbackWorld';
import type { WebLocalSession, WebMatchSnapshot } from '@/sim/WebLocalSession';
import {
  AmmoType,
  HitTargetType,
  type DecodedNetEnvelope,
  type FireShotMsg,
  type HitReportMsg,
  type MatchTickMsg,
  type RestingShotMsg,
  type RestingShotsMsg,
  type WorldFrameMsg,
} from './ProtoCodec';
import type { NormalizedRemoteRobotPose, RemoteSyncSource } from './RemoteRobotSyncAdapter';
import type { MultiplayerSnapshot, UnifiedMultiplayerManager } from './UnifiedMultiplayerManager';

const MAX_DEDUP_ENTRIES = 2048;

export interface MultiplayerSessionBridgeOptions {
  /** Pose broadcast rate in Hz (default: 30 Hz). */
  poseHz?: number;
  /** Authoritative MatchTick broadcast rate in Hz (default: 10 Hz). */
  matchTickHz?: number;
  /** Resting shots sync rate in Hz (default: 2 Hz). */
  restingShotsHz?: number;
  /** Enable fallback interval timer when stepFrame is not ticking (default: true). */
  enableFallbackTimer?: boolean;
  nowFn?: () => number;
  onMatchSnapshotUpdated?: (snap: WebMatchSnapshot) => void;
}

/**
 * Projects a local `MatchSnapshot` into a canonical Proto3 `MatchTickMsg` with a strictly
 * monotonic outbound sequence number.
 */
export function buildMatchTickFromSnapshot(
  snap: MatchSnapshot,
  monotonicSequence: number,
  nowMs = Date.now(),
): MatchTickMsg {
  const robotBuffs: NonNullable<MatchTickMsg['robotBuffs']> = [];
  const robots: NonNullable<MatchTickMsg['robots']> = snap.robots.map((r) => {
    for (const b of r.buffs) {
      robotBuffs.push({
        robotId: r.robotId,
        buffKind: b.kind,
        value: b.value,
        remainingSeconds: b.remainingSeconds,
        sourceCode: b.sourceCode,
        totalDurationSeconds: b.totalSeconds,
        sustainedActive: b.isSustainedActive,
      });
    }
    const u32 = (v: number | undefined): number =>
      Number.isFinite(v) ? Math.max(0, Math.round(v as number)) : 0;
    const i32 = (v: number | undefined): number =>
      Number.isFinite(v) ? Math.round(v as number) : 0;
    return {
      robotId: u32(r.robotId),
      hp: i32(r.hp),
      maxHp: i32(r.maxHp),
      heatLimit: i32(r.heatLimit),
      ammoRemaining: i32(r.ammoRemaining),
      level: u32(r.level),
      rfidMask1: u32(r.rfidMask1),
      rfidMask2: u32(r.rfidMask2),
      currentHeat: r.currentHeat,
      cooling: i32(r.coolingRate),
      reserve: i32(r.ammoReserve),
      experience: i32(r.experience),
      online: r.isOnline,
      disabled: r.isDisabled,
      respawn: r.respawnRemainingSeconds,
      invulnerable: r.invulnerableSeconds,
      damage: i32(r.damageDealt),
      kills: u32(r.kills),
      supply: r.inSupplyZone,
      delivery: r.deliverySeconds,
      chassisPowerWatts: u32(r.chassisPowerWatts),
      weaknessRemaining: r.weaknessRemainingSeconds,
      pendingAmmoDelay: r.pendingAmmoDelaySeconds,
      pendingHealDelay: r.pendingHealDelaySeconds,
      respawnTotal: r.respawnTotalSeconds,
      pendingAmmo: i32(r.pendingAmmoAmount),
      pendingHealAmount: i32(r.pendingHealAmount),
      redCardEjected: r.isRedCardEjected,
      yellowCards: u32(r.yellowCards),
      screenBlockSeconds: r.screenBlockSeconds,
      chassisCutSeconds: r.chassisCutSeconds,
      fireLockRemainingSeconds: r.fireLockRemainingSeconds,
      isHeatLocked: r.isHeatLocked,
      captureSeconds: r.captureSeconds,
      captureHoldSeconds: r.captureHoldSeconds,
      overpowerRemainingSeconds: r.overpowerRemainingSeconds,
    };
  });

  return {
    sequence: monotonicSequence,
    resetSequence: snap.resetSequence,
    stage: snap.stage,
    phaseRemainingSeconds: snap.phaseRemainingSeconds,
    elapsed: snap.elapsedSeconds,
    redGold: snap.redGold,
    blueGold: snap.blueGold,
    redBaseHp: snap.redBaseHp,
    blueBaseHp: snap.blueBaseHp,
    redOutpostHp: snap.redOutpostHp,
    blueOutpostHp: snap.blueOutpostHp,
    redScore: snap.redScore,
    blueScore: snap.blueScore,
    winnerTeam: snap.winnerTeam,
    winReasonCode: snap.winReasonCode,
    currentRound: snap.currentRound,
    totalRounds: snap.totalRounds,
    redRebuilds: snap.redOutpostRebuilds,
    blueRebuilds: snap.blueOutpostRebuilds,
    red: { control: snap.redControl },
    blue: { control: snap.blueControl },
    robots,
    robotBuffs,
    rune: {
      angle: snap.rune.angleRad,
      direction: snap.rune.direction,
      stopped: snap.rune.isStopped,
      practiceLarge: snap.rune.isLarge,
      red: {
        stage: snap.rune.redStage,
        lit: snap.rune.redLitMask,
        remaining: snap.rune.redRemainingSec,
        large: snap.rune.isLarge,
      },
      blue: {
        stage: snap.rune.blueStage,
        lit: snap.rune.blueLitMask,
        remaining: snap.rune.blueRemainingSec,
        large: snap.rune.isLarge,
      },
    },
    serverUnixMs: nowMs,
  };
}

function addBoundedKey(set: Set<string>, key: string): boolean {
  if (set.has(key)) return false;
  if (set.size >= MAX_DEDUP_ENTRIES) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
  return true;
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
  private readonly poseIntervalMs: number;
  private readonly matchTickIntervalMs: number;
  private readonly restingIntervalMs: number;
  private readonly enableFallbackTimer: boolean;
  private readonly nowFn: () => number;
  private readonly onMatchSnapshotUpdated?: (snap: WebMatchSnapshot) => void;

  private started = false;
  private activeRoomId: string | null = null;
  private activeIsHost = false;
  private clientTickSeq = 0;
  private outboundMatchTickSeq = 0;
  private lastPoseSendMs = 0;
  private lastMatchTickSendMs = 0;
  private lastRestingSendMs = 0;

  private readonly onlineRemoteRobotIds = new Set<number>();
  private readonly localShotIds = new Set<number>();
  private readonly seenFireShotKeys = new Set<string>();
  private readonly seenHitKeys = new Set<string>();
  private readonly seenRestingKeys = new Set<string>();
  private readonly sentRestingIds = new Set<number>();

  private unsubMpState: (() => void) | null = null;
  private roomUnsubs: Array<() => void> = [];
  private fallbackTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    multiplayer: UnifiedMultiplayerManager,
    session: WebLocalSession,
    options: MultiplayerSessionBridgeOptions = {},
  ) {
    this.mp = multiplayer;
    this.session = session;
    this.poseIntervalMs = Math.max(10, Math.round(1000 / Math.max(1, options.poseHz ?? 30)));
    this.matchTickIntervalMs = Math.max(25, Math.round(1000 / Math.max(1, options.matchTickHz ?? 10)));
    this.restingIntervalMs = Math.max(100, Math.round(1000 / Math.max(0.5, options.restingShotsHz ?? 2)));
    this.enableFallbackTimer = options.enableFallbackTimer ?? true;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onMatchSnapshotUpdated = options.onMatchSnapshotUpdated;
  }

  isBound(): boolean {
    return this.activeRoomId !== null;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.unsubMpState = this.mp.subscribe((snap) => this.reconcileRoomLifecycle(snap));
    this.reconcileRoomLifecycle(this.mp.getSnapshot());
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.unsubMpState?.();
    this.unsubMpState = null;
    this.unbindRoom();
  }

  /**
   * Synchronously pumps outbound Ch0 poses, Ch1 `MatchTick` (host) & `RestingShots`
   * according to their configured cadences. Automatically driven on every `session.stepFrame()`
   * and callable directly in deterministic headless tests.
   */
  pumpNow(nowMs = this.nowFn(), force = false): void {
    if (!this.activeRoomId) return;
    const snap = this.mp.getSnapshot();
    if (!snap.roomId || snap.status === 'idle') return;

    if (force || nowMs - this.lastPoseSendMs >= this.poseIntervalMs) {
      this.lastPoseSendMs = nowMs;
      this.pumpPoseFrame(snap);
    }

    if (snap.isHost && (force || nowMs - this.lastMatchTickSendMs >= this.matchTickIntervalMs)) {
      this.lastMatchTickSendMs = nowMs;
      this.pumpAuthoritativeMatchTick(nowMs);
    }

    if (force || nowMs - this.lastRestingSendMs >= this.restingIntervalMs) {
      this.lastRestingSendMs = nowMs;
      this.pumpRestingShots(nowMs);
    }
  }

  private reconcileRoomLifecycle(snap: MultiplayerSnapshot): void {
    const inRoom = Boolean(snap.roomId && snap.status !== 'idle');
    if (!inRoom) {
      if (this.activeRoomId !== null) this.unbindRoom();
      return;
    }

    if (this.activeRoomId !== snap.roomId) {
      this.unbindRoom();
      this.bindRoom(snap.roomId!, snap.isHost);
      return;
    }

    if (this.activeIsHost !== snap.isHost) {
      this.handleHostRoleChanged(snap.isHost);
    }
  }

  private bindRoom(roomId: string, isHost: boolean): void {
    this.activeRoomId = roomId;
    this.activeIsHost = isHost;
    this.clientTickSeq = 0;
    this.outboundMatchTickSeq = Math.max(1, this.session.getLatestMatchSnapshot().sequence);
    this.lastPoseSendMs = 0;
    this.lastMatchTickSendMs = 0;
    this.lastRestingSendMs = 0;
    this.clearTrackingSets();

    if (isHost) {
      this.session.applyAuthoritativeMatchTick(null);
    }

    this.session.setRemoteMotionProvider(() => this.sampleRemoteMotionTargets());

    this.roomUnsubs = [
      this.session.subscribeStepFrame(() => this.pumpNow(this.nowFn())),
      this.session.subscribeShotFired((shot) => this.handleLocalShotFired(shot)),
      this.session.subscribeArmorHit((hit) => this.handleLocalArmorHit(hit)),
      this.mp.onWorldFrame((frame, robots, source, peerId) =>
        this.handleInboundWorldFrame(frame, robots, source, peerId),
      ),
      this.mp.onMatchTick((tick, peerId) => this.handleInboundMatchTick(tick, peerId)),
      this.mp.onEnvelope((peerId, channel, env) => this.handleInboundEnvelope(peerId, channel, env)),
    ];

    if (this.enableFallbackTimer) {
      this.fallbackTimer = setInterval(() => {
        this.pumpNow(this.nowFn());
      }, Math.min(this.poseIntervalMs, 50));
    }
  }

  private unbindRoom(): void {
    if (this.fallbackTimer !== null) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    for (const unsub of this.roomUnsubs) unsub();
    this.roomUnsubs = [];

    this.session.setRemoteMotionProvider(null);
    this.session.applyAuthoritativeMatchTick(null);

    const localRobotId = this.session.getLocalRobotId();
    for (const robotId of this.onlineRemoteRobotIds) {
      if (robotId !== localRobotId) {
        this.session.setRemotePlayerOnline(robotId, false);
      }
    }

    this.clearTrackingSets();
    this.activeRoomId = null;
    this.activeIsHost = false;
  }

  private handleHostRoleChanged(nextIsHost: boolean): void {
    this.activeIsHost = nextIsHost;
    if (nextIsHost) {
      // Promoted to Acting Host: release client MatchTick overlay and resume monotonic ticks above latest seq.
      const latestSeq = this.session.getLatestMatchSnapshot().sequence;
      this.outboundMatchTickSeq = Math.max(this.outboundMatchTickSeq, latestSeq);
      this.session.applyAuthoritativeMatchTick(null);
      this.pumpNow(this.nowFn(), true);
    }
  }

  private clearTrackingSets(): void {
    this.onlineRemoteRobotIds.clear();
    this.localShotIds.clear();
    this.seenFireShotKeys.clear();
    this.seenHitKeys.clear();
    this.seenRestingKeys.clear();
    this.sentRestingIds.clear();
  }

  private sampleRemoteMotionTargets(): readonly RemoteRobotMotionTarget[] {
    const localRobotId = this.session.isSpectatorMode() ? 0 : this.session.getLocalRobotId();
    const targets = this.mp.remoteSync.toRemoteRobotMotionTargets(
      this.nowFn(),
      localRobotId > 0 ? localRobotId : undefined,
    );
    for (const t of targets) {
      if (t.robotId > 0 && t.robotId !== localRobotId && !this.onlineRemoteRobotIds.has(t.robotId)) {
        const latest = this.mp.remoteSync.getLatestRobotPose(t.robotId, this.nowFn());
        this.onlineRemoteRobotIds.add(t.robotId);
        this.session.setRemotePlayerOnline(t.robotId, true, latest?.profileId);
      }
    }
    return targets;
  }

  private pumpPoseFrame(snap: MultiplayerSnapshot): void {
    const localRobotId = this.session.isSpectatorMode() ? 0 : this.session.getLocalRobotId();
    const localState = localRobotId > 0 ? this.session.getPhysicsBridge().getRobotState(localRobotId) : null;

    if (localState && localRobotId > 0) {
      this.mp.sendLocalRobotPose({
        robotId: localRobotId,
        clientTick: ++this.clientTickSeq,
        profileId: localState.profileId,
        position: localState.position,
        orientation: localState.orientation,
        linearVelocity: localState.linearVelocity,
        angularVelocityZ: localState.angularVelocity.z,
        gimbalWorldYawRad: localState.gimbalWorldYawRad,
        gimbalPitchRad: localState.gimbalPitchRad,
        joints: localState.joints,
        includeJoints: true,
      });
    } else if (snap.isHost) {
      // Host in spectator mode still broadcasts WorldFrame containing all remote player tracks!
      this.mp.broadcastWorldFrame(true);
    }
  }

  private pumpAuthoritativeMatchTick(nowMs: number): void {
    const matchSnap = this.session.getLatestMatchSnapshot();
    this.outboundMatchTickSeq = Math.max(this.outboundMatchTickSeq + 1, matchSnap.sequence + 1);
    const tick = buildMatchTickFromSnapshot(matchSnap, this.outboundMatchTickSeq, nowMs);
    this.mp.publishAuthoritativeMatchTick(tick);
  }

  private pumpRestingShots(nowMs: number): void {
    const active = this.session.getBallisticsEngine().activeProjectiles;
    const contacts: RestingShotMsg[] = [];
    for (const p of active) {
      if (!p.isResting) continue;
      if (!this.localShotIds.has(p.id) || this.sentRestingIds.has(p.id)) continue;
      this.sentRestingIds.add(p.id);
      const key = `${p.shooterId}:${p.id}`;
      addBoundedKey(this.seenRestingKeys, key);
      contacts.push({
        shooterId: p.shooterId,
        shotId: p.id,
        position: { x: p.position.x, y: p.position.y, z: p.position.z },
        firedAtMs: nowMs,
      });
    }
    if (contacts.length > 0) {
      const msg: RestingShotsMsg = {
        contacts,
        resetSequence: this.session.getLatestMatchSnapshot().resetSequence,
      };
      this.mp.sendEnvelope({ restingShots: msg });
    }
  }

  private handleLocalShotFired(shot: ProjectileInstance): void {
    if (!this.activeRoomId) return;
    if (this.localShotIds.size >= MAX_DEDUP_ENTRIES) {
      const oldest = this.localShotIds.values().next().value;
      if (oldest !== undefined) this.localShotIds.delete(oldest);
    }
    this.localShotIds.add(shot.id);

    const selfPeerId = this.mp.getSelfPeerId();
    addBoundedKey(this.seenFireShotKeys, `${selfPeerId}:${shot.shooterId}:${shot.id}`);

    const msg: FireShotMsg = {
      shotId: shot.id,
      shooterId: shot.shooterId,
      delayMs: 0,
      muzzlePos: { x: shot.position.x, y: shot.position.y, z: shot.position.z },
      muzzleVel: { x: shot.velocity.x, y: shot.velocity.y, z: shot.velocity.z },
      ammoType: shot.ammoType === '42mm' ? AmmoType.AMMO_42MM : AmmoType.AMMO_17MM,
      serverTimeMs: this.nowFn(),
    };
    this.mp.sendEnvelope({ fireShot: msg });
  }

  private handleLocalArmorHit(hit: ArmorHitEvent0x0206): void {
    if (!this.activeRoomId) return;
    // Only report hits for locally originated shots (or authoritative host hits) once per (attackerId, shotId).
    if (!this.localShotIds.has(hit.shotId) && !this.activeIsHost) return;
    const hitKey = `${hit.shooterId}:${hit.shotId}`;
    if (!addBoundedKey(this.seenHitKeys, hitKey)) return;

    const msg: HitReportMsg = {
      shotId: hit.shotId,
      attackerId: hit.shooterId,
      targetType:
        hit.surfaceKind === 'power-rune-blade'
          ? HitTargetType.HIT_TARGET_RUNE
          : HitTargetType.HIT_TARGET_ARMOR,
      victimId: hit.targetId,
      armorId: hit.armorId,
      impactSpeed: hit.impactNormalSpeedMps,
      hitPosXMm: hit.hitPosXMm,
      hitPosYMm: hit.hitPosYMm,
      hitWorldPos: {
        x: hit.worldPosition.x,
        y: hit.worldPosition.y,
        z: hit.worldPosition.z,
      },
      flightTimeS: hit.flightTimeSeconds,
      ammoType: hit.ammoType === '42mm' ? AmmoType.AMMO_42MM : AmmoType.AMMO_17MM,
    };
    this.mp.sendEnvelope({ hitReport: msg });
  }

  private handleInboundWorldFrame(
    _frame: WorldFrameMsg,
    robots: NormalizedRemoteRobotPose[],
    _source: RemoteSyncSource,
    _peerId: string,
  ): void {
    if (!this.activeRoomId || this.activeIsHost) return;
    const localRobotId = this.session.isSpectatorMode() ? 0 : this.session.getLocalRobotId();
    for (const r of robots) {
      if (r.robotId <= 0 || r.robotId === localRobotId) continue;
      if (!this.onlineRemoteRobotIds.has(r.robotId)) {
        this.onlineRemoteRobotIds.add(r.robotId);
        this.session.setRemotePlayerOnline(r.robotId, true, r.profileId);
      }
    }
  }

  private handleInboundMatchTick(tick: MatchTickMsg, _peerId: string): void {
    if (!this.activeRoomId || this.activeIsHost) return;
    if (typeof tick.sequence === 'number' && tick.sequence > this.outboundMatchTickSeq) {
      this.outboundMatchTickSeq = tick.sequence;
    }
    this.session.applyAuthoritativeMatchTick(tick);
    this.onMatchSnapshotUpdated?.(this.session.getLatestMatchSnapshot());
  }

  private handleInboundEnvelope(
    senderPeerId: string,
    _channel: DataChannelIndex,
    envelope: DecodedNetEnvelope,
  ): void {
    if (!this.activeRoomId) return;
    const selfPeerId = this.mp.getSelfPeerId();
    // Strict echo exclusion by senderPeerId!
    if (!senderPeerId || senderPeerId === selfPeerId || senderPeerId === 'local') return;

    if (envelope.fireShot) {
      this.handleInboundFireShot(senderPeerId, envelope.fireShot);
    } else if (envelope.hitReport) {
      this.handleInboundHitReport(senderPeerId, envelope.hitReport);
    } else if (envelope.restingShots) {
      this.handleInboundRestingShots(senderPeerId, envelope.restingShots);
    } else if (envelope.clientFrame && this.activeIsHost) {
      // Ensure newly arriving client robots are immediately brought online on Host too.
      this.sampleRemoteMotionTargets();
    }
  }

  private handleInboundFireShot(senderPeerId: string, shot: FireShotMsg): void {
    const shooterId = shot.shooterId ?? 0;
    const shotId = shot.shotId ?? 0;
    if (shooterId <= 0 || !shot.muzzlePos || !shot.muzzleVel) return;

    const dedupKey = `${senderPeerId}:${shooterId}:${shotId}`;
    if (!addBoundedKey(this.seenFireShotKeys, dedupKey)) return;

    const pos = {
      x: shot.muzzlePos.x ?? 0,
      y: shot.muzzlePos.y ?? 0,
      z: shot.muzzlePos.z ?? 0,
    };
    const vel = {
      x: shot.muzzleVel.x ?? 0,
      y: shot.muzzleVel.y ?? 0,
      z: shot.muzzleVel.z ?? 0,
    };
    if (
      !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z) ||
      !Number.isFinite(vel.x) || !Number.isFinite(vel.y) || !Number.isFinite(vel.z)
    ) {
      return;
    }

    const ammoType = shot.ammoType === AmmoType.AMMO_42MM ? '42mm' : '17mm';
    this.session.spawnRemoteProjectile({ shooterId, position: pos, velocity: vel, ammoType });

    // Host relays remote peer's FireShot to all OTHER peers, strictly excluding senderPeerId (zero echo).
    if (this.activeIsHost) {
      for (const peerId of this.mp.getConnectedPeerIds()) {
        if (peerId !== senderPeerId) {
          this.mp.sendEnvelope({ fireShot: shot }, peerId);
        }
      }
    }
  }

  private handleInboundHitReport(senderPeerId: string, hit: HitReportMsg): void {
    const attackerId = hit.attackerId ?? 0;
    const shotId = hit.shotId ?? 0;
    if (attackerId <= 0 || shotId <= 0) return;

    // Strict idempotent deduplication by (attackerId, shotId)!
    const dedupKey = `${attackerId}:${shotId}`;
    if (!addBoundedKey(this.seenHitKeys, dedupKey)) return;

    this.session.applyRemoteArmorHit({
      attackerId,
      victimId: hit.victimId ?? 0,
      armorId: hit.armorId ?? 0,
      targetType: hit.targetType ?? HitTargetType.HIT_TARGET_ARMOR,
      impactSpeedMps: hit.impactSpeed ?? 20,
      hitPosXMm: hit.hitPosXMm ?? 0,
      hitPosYMm: hit.hitPosYMm ?? 0,
      ammoType: hit.ammoType === AmmoType.AMMO_42MM ? '42mm' : '17mm',
    });
    this.onMatchSnapshotUpdated?.(this.session.getLatestMatchSnapshot());

    if (this.activeIsHost) {
      for (const peerId of this.mp.getConnectedPeerIds()) {
        if (peerId !== senderPeerId) {
          this.mp.sendEnvelope({ hitReport: hit }, peerId);
        }
      }
      this.pumpAuthoritativeMatchTick(this.nowFn());
    }
  }

  private handleInboundRestingShots(senderPeerId: string, msg: RestingShotsMsg): void {
    const contacts = msg.contacts;
    if (!Array.isArray(contacts) || contacts.length === 0) return;

    const freshContacts: RestingShotMsg[] = [];
    for (const c of contacts) {
      const shooterId = c?.shooterId ?? 0;
      const shotId = c?.shotId ?? 0;
      const pos = c?.position;
      if (shooterId <= 0 || shotId <= 0 || !pos) continue;
      const x = pos.x ?? 0;
      const y = pos.y ?? 0;
      const z = pos.z ?? 0;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;

      const key = `${shooterId}:${shotId}`;
      if (!addBoundedKey(this.seenRestingKeys, key)) continue;

      this.session.addRemoteRestingShot({
        shooterId,
        position: { x, y, z },
        ammoType: shooterId % 100 === 1 ? '42mm' : '17mm',
      });
      freshContacts.push(c);
    }

    if (this.activeIsHost && freshContacts.length > 0) {
      const relayMsg: RestingShotsMsg = {
        contacts: freshContacts,
        resetSequence: msg.resetSequence,
        mapId: msg.mapId,
      };
      for (const peerId of this.mp.getConnectedPeerIds()) {
        if (peerId !== senderPeerId) {
          this.mp.sendEnvelope({ restingShots: relayMsg }, peerId);
        }
      }
    }
  }
}
