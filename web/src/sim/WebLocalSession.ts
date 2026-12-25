import {
  DEFAULT_RENDER_QUALITY,
  DEFAULT_WEB_CAPABILITIES,
  type ArenaId,
  type CameraMode,
  type ControlLeaseState,
  type DirectControlInput,
  type EngineCapabilities,
  type ISimulationSession,
  type MatchRobotSnapshot,
  type MatchSnapshot,
  type PlayerActionKind,
  type RenderFrameState,
  type RenderPropState,
  type RenderQualityConfig,
  type RenderRobotState,
  type RobotLedState,
  type SessionMode,
  type SimPerformanceStats,
  type VenueId,
} from '@/contracts';
import type { PhysicsRobotState, RobotManifest, RobotParameters } from './types';
import { DEFAULT_ROBOT_PARAMETERS } from './types';
import { clamp, DEG_TO_RAD, normalizeVec3, TWO_PI, vec3, wrapAngleRad } from './math3d';
import { RobotManifestRegistry } from './RobotManifestRegistry';
import type { LoadedRobotZipPackage } from './RobotZipLoader';
import {
  getArenaDimensions,
  getRosterForArena,
  HERO_42MM_RAW_DAMAGE,
  INFANTRY_17MM_RAW_DAMAGE,
  RefereeBuffKind,
  RuneStage,
} from './referee/RuleSet2027';
import { MATCH_STAGE, RefereeEngine2027 } from './referee/RefereeEngine2027';
import {
  BallisticsEngine,
  buildBaseTarget,
  buildOutpostTarget,
  buildPowerRuneTarget,
  computeAutoAimSolution,
  type ArmorHitEvent0x0206,
  type ArmorPlateDef,
  type AutoAimSolution,
  type CombatTarget,
} from './combat/BallisticsEngine';
import { LocalClockIsolator } from './physics/LocalClockIsolator';
import {
  sampleArenaFloorZ,
  type RemoteRobotMotionTarget,
} from './physics/KinematicFallbackWorld';
import { PhysicsBridge } from './physics/PhysicsBridge';
import { CameraStateMachine } from './CameraStateMachine';

/** Runtime-safe RobotLedState values matching `@/contracts/IRenderBackend` */
const LED_STATE = {
  Normal: 0 as RobotLedState,
  Buff: 1 as RobotLedState,
  Invulnerable: 2 as RobotLedState,
  CriticalOffline: 3 as RobotLedState,
  Off: 4 as RobotLedState,
  Warning: 5 as RobotLedState,
  Healing: 6 as RobotLedState,
  Respawning: 7 as RobotLedState,
  Penalty: 8 as RobotLedState,
} as const;

export interface WebLocalSessionOptions {
  assetBaseUrl?: string;
  enableWasmWorker?: boolean;
  autoRunLoop?: boolean;
  robotParameters?: Partial<RobotParameters>;
  renderQuality?: Partial<RenderQualityConfig>;
  rng?: () => number;
}

export interface StepFrameOptions {
  /** Override measured local step duration (ms) for deterministic slow-host testing */
  measuredStepMs?: number;
  /** Optional remote robot state/velocity targets stepped at authoritative 1.0x world clock */
  remoteMotion?: readonly RemoteRobotMotionTarget[];
}

const EMPTY_INPUT: DirectControlInput = {
  moveForward: 0,
  moveRight: 0,
  gimbalYawDeltaRad: 0,
  gimbalPitchDeltaRad: 0,
  firePrimary: false,
  fireSecondary: false,
  spinTop: false,
  jump: false,
  crouchOrFold: false,
  boostCap: false,
  cameraMode: 1,
  freeFlyUp: 0,
  freeFlyFast: false,
};

const OUTPOST_ANGULAR_SPEED_RAD_S = 0.8 * Math.PI;

/**
 * Browser-local complete simulation engine implementing `ISimulationSession`:
 * combines Web Worker `mujoco-js` + KinematicFallbackWorld (`PhysicsBridge`),
 * 1:1 2027 Official Referee (`RefereeEngine2027`), 1 ms Ballistics & AutoAim (`BallisticsEngine`),
 * Slow-Host Local-Only Clock Isolator (`LocalClockIsolator`), and 5-mode + Industrial Camera (`CameraStateMachine`).
 */
export class WebLocalSession implements ISimulationSession {
  readonly mode: SessionMode = 'web-local';

  private readonly registry: RobotManifestRegistry;
  private readonly physics: PhysicsBridge;
  private readonly ballistics: BallisticsEngine;
  private readonly clockIsolator: LocalClockIsolator;
  private readonly camera: CameraStateMachine;
  private readonly customPackages = new Map<string, LoadedRobotZipPackage>();
  private readonly rng: () => number;

  private referee: RefereeEngine2027;
  private arenaId: ArenaId = 'lab_flat';
  private venueId: VenueId = 'default_studio';
  private localRobotId = 3;
  private localProfileId = 'wheel_leg';
  private parameters: RobotParameters;
  private renderQuality: RenderQualityConfig;

  private pendingInput: DirectControlInput = { ...EMPTY_INPUT };
  private powerRuneKeyHeld = false;
  private fireCooldownSec = 0;
  private redOutpostAngleRad = 0;
  private blueOutpostAngleRad = 0;
  private redBaseOpening = 0;
  private blueBaseOpening = 0;
  private lastAutoAim: AutoAimSolution | null = null;
  private lastArmorHits: ArmorHitEvent0x0206[] = [];

  private latestRenderFrame: RenderFrameState;
  private latestMatchSnapshot: MatchSnapshot;
  private rafHandle: number | null = null;
  private lastRafTimeMs = 0;
  private disposed = false;

  public onArmorHit?: (hit: ArmorHitEvent0x0206) => void;

  constructor(options: WebLocalSessionOptions = {}) {
    this.rng = options.rng ?? Math.random;
    this.registry = new RobotManifestRegistry(options.assetBaseUrl);
    this.physics = new PhysicsBridge({
      assetBaseUrl: options.assetBaseUrl,
      enableWasmWorker: options.enableWasmWorker ?? true,
    });
    this.ballistics = new BallisticsEngine();
    this.clockIsolator = new LocalClockIsolator();
    this.camera = new CameraStateMachine();
    this.referee = new RefereeEngine2027(this.arenaId, this.rng);
    this.parameters = { ...DEFAULT_ROBOT_PARAMETERS, ...options.robotParameters };
    this.renderQuality = { ...DEFAULT_RENDER_QUALITY, ...options.renderQuality };
    this.physics.setRobotParameters(this.parameters);

    this.latestMatchSnapshot = this.referee.getSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(0);

    if (options.autoRunLoop && typeof requestAnimationFrame === 'function') {
      this.startAnimationLoop();
    }
  }

  getCapabilities(): EngineCapabilities {
    return {
      ...DEFAULT_WEB_CAPABILITIES,
      hasWebGpu: typeof navigator !== 'undefined' && 'gpu' in navigator,
      isSecureContext: typeof window !== 'undefined' ? window.isSecureContext : true,
    };
  }

  getControlLease(): ControlLeaseState {
    return {
      activeControllerClientId: 'web-local',
      activeControllerKind: 'browser',
      activeControllerLabel: 'Local Browser',
      isSelfActiveController: true,
      connectedClientsCount: 1,
      leaseEpoch: 1,
    };
  }

  getRefereeEngine(): RefereeEngine2027 {
    return this.referee;
  }

  getBallisticsEngine(): BallisticsEngine {
    return this.ballistics;
  }

  getClockIsolator(): LocalClockIsolator {
    return this.clockIsolator;
  }

  getPhysicsBridge(): PhysicsBridge {
    return this.physics;
  }

  getLastAutoAimSolution(): AutoAimSolution | null {
    return this.lastAutoAim;
  }

  getLastArmorHits(): readonly ArmorHitEvent0x0206[] {
    return this.lastArmorHits;
  }

  setRobotParameters(params: Partial<RobotParameters>): void {
    this.parameters = { ...this.parameters, ...params };
    this.physics.setRobotParameters(this.parameters);
  }

  setRenderQuality(quality: Partial<RenderQualityConfig>): void {
    this.renderQuality = { ...this.renderQuality, ...quality };
  }

  setPowerRuneKeyHeld(held: boolean): void {
    this.powerRuneKeyHeld = held;
  }

  registerCustomRobotPackage(pkg: LoadedRobotZipPackage): void {
    const existing = this.customPackages.get(pkg.profileId);
    if (existing && existing !== pkg) existing.dispose();
    this.customPackages.set(pkg.profileId, pkg);
    this.registry.register(pkg.manifest);
  }

  async startArena(
    arenaId: ArenaId,
    venueId: VenueId,
    profileId: string,
    robotId: number,
  ): Promise<void> {
    this.arenaId = arenaId;
    this.venueId = venueId;
    this.localRobotId = robotId;
    this.localProfileId = profileId;

    const localManifest = await this.registry.resolve(profileId);
    this.referee = new RefereeEngine2027(arenaId, this.rng);
    this.referee.setRobotProfile(robotId, localManifest.profileId);

    this.ballistics.clear();
    this.clockIsolator.reset();
    this.camera.configureArena(arenaId, this.pendingInput.cameraMode);
    this.fireCooldownSec = 0;
    this.redOutpostAngleRad = 0;
    this.blueOutpostAngleRad = 0;
    this.redBaseOpening = 0;
    this.blueBaseOpening = 0;
    this.lastAutoAim = null;
    this.lastArmorHits = [];

    const roster = getRosterForArena(arenaId);
    const additionalRobots: Array<{ robotId: number; manifest: RobotManifest }> = [];
    for (const entry of roster) {
      if (entry.robotId === robotId) continue;
      // Spawn default opposing/ally robots for live practice & combat
      const snap = this.referee.getRobotInternal(entry.robotId);
      const pid = snap?.profileId ?? localManifest.profileId;
      const m = this.registry.getSync(pid);
      additionalRobots.push({ robotId: entry.robotId, manifest: m });
    }

    const customPkg = this.customPackages.get(localManifest.profileId);
    await this.physics.loadArena(
      arenaId,
      robotId,
      localManifest,
      additionalRobots,
      customPkg
        ? { robotXml: customPkg.robotXml, collisionMeshes: customPkg.collisionMeshes }
        : undefined,
    );

    this.referee.updateField(this.physics.getRobotPositionsMap());
    this.latestMatchSnapshot = this.referee.getSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(Date.now());
  }

  pushInput(input: DirectControlInput): void {
    this.pendingInput = {
      ...input,
      gimbalYawDeltaRad: this.pendingInput.gimbalYawDeltaRad + input.gimbalYawDeltaRad,
      gimbalPitchDeltaRad: this.pendingInput.gimbalPitchDeltaRad + input.gimbalPitchDeltaRad,
    };
  }

  sendPlayerAction(action: PlayerActionKind, amount?: number): void {
    switch (action) {
      case 'buy-ammo':
        this.referee.buyAmmo(this.localRobotId, { amount: amount ?? 10 });
        break;
      case 'buy-hp':
        this.referee.buyRemoteHealth(this.localRobotId);
        break;
      case 'confirm-respawn':
        if (!this.referee.beginRespawn(this.localRobotId)) {
          this.referee.respawnOutsideMatch(this.localRobotId);
        }
        break;
      case 'buy-respawn':
        this.referee.buyRespawn(this.localRobotId);
        break;
      case 'remote-ammo':
        this.referee.buyAmmo(this.localRobotId, { remote: true, amount: amount ?? 100 });
        break;
      case 'trigger-power-rune':
        this.referee.triggerPowerRune(this.localRobotId);
        break;
      case 'upright-robot':
        this.physics.uprightRobot(this.localRobotId);
        break;
      case 'return-to-spawn':
        this.physics.returnToSpawn(this.localRobotId);
        break;
      case 'toggle-chassis-priority':
        this.referee.toggleChassisPriority(this.localRobotId);
        break;
      case 'toggle-weapon-priority':
        this.referee.toggleWeaponPriority(this.localRobotId);
        break;
    }
    this.latestMatchSnapshot = this.referee.getSnapshot();
  }

  sendRefereeCommand(action: string, targetId?: number, value?: number): void {
    this.referee.executeRefereeCommand(action, targetId, value);
    this.latestMatchSnapshot = this.referee.getSnapshot();
  }

  /**
   * Advances simulation by `realDtSec`.
   * - Authoritative `worldDtSec` ALWAYS equals `realDtSec` (`1.0x`) for referee, projectiles, props, remote robots.
   * - Local robot physics step uses isolated `localRobotDtSec` (`<= worldDtSec`), isolating slow-host stutter locally.
   */
  stepFrame(realDtSec: number, options?: StepFrameOptions): void {
    if (this.disposed || realDtSec <= 0 || !Number.isFinite(realDtSec)) return;

    const input: DirectControlInput = { ...this.pendingInput };
    this.pendingInput.gimbalYawDeltaRad = 0;
    this.pendingInput.gimbalPitchDeltaRad = 0;

    // 1. Authoritative world clock vs slow-host isolated local robot dt
    const tick = this.clockIsolator.tick(realDtSec, options?.measuredStepMs);
    const { worldDtSec, localRobotDtSec } = tick;

    // 2. Sync referee power limit & cut timer into physics before stepping
    const preSnap = this.referee.getSnapshot();
    const localRef = preSnap.robots.find((r) => r.robotId === this.localRobotId);
    if (localRef) {
      this.physics.setChassisPowerLimit(
        this.localRobotId,
        localRef.chassisPowerLimitWatts,
        localRef.chassisCutSeconds,
      );
    }

    const stage = this.referee.currentStage;
    const enforcePower =
      this.arenaId !== 'lab_flat' &&
      (stage === MATCH_STAGE.Preparation || stage === MATCH_STAGE.InProgress);

    // 3. Step PhysicsBridge (local robot at localRobotDtSec, remote robots at worldDtSec!)
    const physOut = this.physics.step(
      this.localRobotId,
      localRobotDtSec,
      worldDtSec,
      input,
      enforcePower,
      enforcePower,
      options?.remoteMotion,
    );

    if (options?.measuredStepMs === undefined) {
      this.clockIsolator.recordStepDuration(physOut.measuredStepMs, worldDtSec);
    }

    const localState = this.physics.getRobotState(this.localRobotId);
    if (localState) {
      this.referee.setRobotChassisTelemetry(
        this.localRobotId,
        localState.chassisPowerWatts,
        localState.superCapEnergyRatio,
      );
    }
    if (physOut.localOverpowerTripped) {
      this.referee.applyChassisOverpower(this.localRobotId);
    }

    // 4. Advance authoritative 2027 Referee at 1.0x `worldDtSec` (NEVER slowed by local host!)
    this.referee.updateField(this.physics.getRobotPositionsMap());
    this.referee.updatePowerRuneHold(this.localRobotId, this.powerRuneKeyHeld, worldDtSec);
    this.referee.advance(worldDtSec);

    // 5. Update 7V7 rotating outpost & base petals at 1.0x `worldDtSec`
    if (this.arenaId === 'rmuc2027_7v7') {
      if (!this.referee.isOutpostRotationStopped('red')) {
        this.redOutpostAngleRad = (this.redOutpostAngleRad + OUTPOST_ANGULAR_SPEED_RAD_S * worldDtSec) % TWO_PI;
      }
      if (!this.referee.isOutpostRotationStopped('blue')) {
        this.blueOutpostAngleRad = (this.blueOutpostAngleRad + OUTPOST_ANGULAR_SPEED_RAD_S * worldDtSec) % TWO_PI;
      }
      const redTargetOpen = (this.referee.openBaseBitmask & 1) !== 0 ? 1 : 0;
      const blueTargetOpen = (this.referee.openBaseBitmask & 2) !== 0 ? 1 : 0;
      this.redBaseOpening += clamp(redTargetOpen - this.redBaseOpening, -worldDtSec * 0.5, worldDtSec * 0.5);
      this.blueBaseOpening += clamp(blueTargetOpen - this.blueBaseOpening, -worldDtSec * 0.5, worldDtSec * 0.5);
    }

    const matchSnap = this.referee.getSnapshot();
    const targets = this.buildCombatTargets(matchSnap);
    const localManifest = this.registry.getSync(this.localProfileId);

    // 6. Camera & Mount computation (modes 1-5 + industrial camera from robot.json)
    const camOut = this.camera.update(worldDtSec, input, localState, localManifest);

    // 7. Auto-Aim tracking (right-click / fireSecondary) & Primary Launcher Firing
    this.lastAutoAim = null;
    if (input.fireSecondary && localState && camOut.mounts) {
      const solution = computeAutoAimSolution({
        shooterId: this.localRobotId,
        muzzlePosition: camOut.mounts.muzzlePosition,
        cameraForward: camOut.mounts.muzzleForward,
        gimbalPivot: camOut.mounts.gimbalPivot,
        barrelLengthM: camOut.mounts.barrelLengthM,
        projectileSpeedMps: this.parameters.projectileMuzzleSpeedMps,
        halfFovRad: (this.parameters.autoAimFovDeg * DEG_TO_RAD) * 0.5,
        minPitchRad: (localManifest.joints.gimbalPitch.minDeg ?? -30) * DEG_TO_RAD,
        maxPitchRad: (localManifest.joints.gimbalPitch.maxDeg ?? 30) * DEG_TO_RAD,
        targets,
        mode: this.parameters.autoAimMode,
      });
      this.lastAutoAim = solution;
      if (solution) {
        const maxTrackRate = 18.0 * localRobotDtSec;
        const nextYaw = wrapAngleRad(
          localState.gimbalWorldYawRad +
            clamp(wrapAngleRad(solution.yawRad - localState.gimbalWorldYawRad), -maxTrackRate, maxTrackRate),
        );
        const nextPitch =
          localState.gimbalPitchRad +
          clamp(solution.pitchRad - localState.gimbalPitchRad, -maxTrackRate, maxTrackRate);
        this.physics.setGimbalAngles(this.localRobotId, nextYaw, nextPitch);
      }
    }

    this.fireCooldownSec = Math.max(0, this.fireCooldownSec - localRobotDtSec);
    if (input.firePrimary && localState && camOut.mounts && this.fireCooldownSec <= 1e-8) {
      const autoAimAllows = !input.fireSecondary || (this.lastAutoAim?.firePermitted ?? false);
      if (autoAimAllows) {
        const isHeavy = this.localRobotId % 100 === 1;
        const speed = this.parameters.projectileMuzzleSpeedMps;
        const perm = this.referee.tryFire(this.localRobotId, speed, {
          heavy: isHeavy,
          protectHeat: this.parameters.directControlHeatProtectionEnabled,
        });
        if (perm.allowed) {
          this.ballistics.spawnProjectile(
            this.localRobotId,
            camOut.mounts.muzzlePosition,
            camOut.mounts.muzzleForward,
            speed,
            isHeavy ? '42mm' : '17mm',
            this.parameters,
            this.rng,
          );
          const fireHz = Math.max(0.5, this.parameters.directControlFireRateHz);
          this.fireCooldownSec = 1.0 / fireHz;
        }
      }
    }

    // 8. Step 1 ms Ballistics at 1.0x `worldDtSec` and apply 2027 0x0206 hits to Referee
    const dims = getArenaDimensions(this.arenaId);
    const armorHits = this.ballistics.step(worldDtSec, targets, {
      halfWidthX: dims.widthX * 0.5,
      halfDepthY: dims.depthY * 0.5,
      floorZAt: (x, y) => sampleArenaFloorZ(this.arenaId, x, y),
    });
    this.lastArmorHits = armorHits;

    for (const hit of armorHits) {
      this.onArmorHit?.(hit);
      const rawDmg = hit.ammoType === '42mm' ? HERO_42MM_RAW_DAMAGE : INFANTRY_17MM_RAW_DAMAGE;
      if (hit.surfaceKind === 'robot-armor') {
        this.referee.applyRobotDamage(hit.shooterId, hit.targetId, rawDmg);
      } else if (hit.surfaceKind === 'outpost-armor') {
        this.referee.applyOutpostDamage(hit.targetId < 100 ? 'red' : 'blue', rawDmg, hit.shooterId);
      } else if (hit.surfaceKind === 'base-armor') {
        this.referee.applyBaseDamage(hit.targetId < 100 ? 'red' : 'blue', rawDmg, hit.shooterId);
      } else if (hit.surfaceKind === 'power-rune-blade') {
        this.referee.hitPowerRune(
          hit.shooterId,
          hit.targetId,
          hit.armorId,
          hit.hitPosXMm,
          hit.hitPosYMm,
          hit.impactNormalSpeedMps,
          hit.ammoType === '17mm',
        );
      }
    }

    // 9. Publish updated snapshots
    this.latestMatchSnapshot = this.referee.getSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(
      Math.round(tick.worldClockSec * 1000),
      camOut.mainCamera,
      camOut.industrialCamera,
    );
  }

  getLatestRenderFrame(): RenderFrameState {
    return this.latestRenderFrame;
  }

  getLatestMatchSnapshot(): MatchSnapshot {
    return this.latestMatchSnapshot;
  }

  getPerformanceStats(): SimPerformanceStats {
    return this.clockIsolator.getStats(this.physics.engineBackend);
  }

  dispose(): void {
    this.disposed = true;
    if (this.rafHandle !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafHandle);
      this.rafHandle = null;
    }
    this.physics.dispose();
    this.ballistics.clear();
    for (const pkg of this.customPackages.values()) {
      pkg.dispose();
    }
    this.customPackages.clear();
  }

  private startAnimationLoop(): void {
    const tick = (nowMs: number) => {
      if (this.disposed) return;
      if (this.lastRafTimeMs > 0) {
        const dt = clamp((nowMs - this.lastRafTimeMs) / 1000, 0.001, 0.1);
        this.stepFrame(dt);
      }
      this.lastRafTimeMs = nowMs;
      this.rafHandle = requestAnimationFrame(tick);
    };
    this.rafHandle = requestAnimationFrame(tick);
  }

  private buildCombatTargets(matchSnap: MatchSnapshot): CombatTarget[] {
    const targets: CombatTarget[] = [];
    const physMap = new Map<number, PhysicsRobotState>();
    for (const ps of this.physics.getAllRobotStates()) {
      physMap.set(ps.robotId, ps);
    }

    for (const rSnap of matchSnap.robots) {
      const phys = physMap.get(rSnap.robotId);
      if (!phys) continue;
      const manifest = this.registry.getSync(phys.profileId);
      const plates: ArmorPlateDef[] = manifest.mounts.armor.map((a) => ({
        armorId: a.id,
        localCenterM: vec3(a.localPosMj[0], a.localPosMj[1], a.localPosMj[2]),
        localNormal: normalizeVec3(
          vec3(a.outwardNormalMj[0], a.outwardNormalMj[1], a.outwardNormalMj[2]),
        ),
        widthM: a.widthM ?? 0.14,
        heightM: a.heightM ?? 0.125,
      }));
      targets.push({
        targetId: rSnap.robotId,
        kind: 'robot-armor',
        team: rSnap.team,
        position: phys.position,
        orientation: phys.orientation,
        linearVelocity: phys.linearVelocity,
        angularVelocity: phys.angularVelocity,
        hullRadiusM: manifest.standingPose.collisionRadiusM,
        hullHeightM: manifest.standingPose.collisionHeightM,
        armorPlates: plates,
        isAlive: rSnap.isAlive,
      });
    }

    if (this.arenaId === 'rmuc2027_7v7') {
      targets.push(
        buildOutpostTarget(
          'red',
          this.redOutpostAngleRad,
          this.referee.isOutpostRotationStopped('red') ? 0 : OUTPOST_ANGULAR_SPEED_RAD_S,
          matchSnap.redOutpostHp > 0,
        ),
        buildOutpostTarget(
          'blue',
          this.blueOutpostAngleRad,
          this.referee.isOutpostRotationStopped('blue') ? 0 : OUTPOST_ANGULAR_SPEED_RAD_S,
          matchSnap.blueOutpostHp > 0,
        ),
        buildBaseTarget('red', this.redBaseOpening, matchSnap.redBaseHp > 0),
        buildBaseTarget('blue', this.blueBaseOpening, matchSnap.blueBaseHp > 0),
      );
      const [redRune, blueRune] = this.referee.getRuneSides();
      const motion = this.referee.getRuneMotion();
      if (redRune.stage === RuneStage.Activating) {
        targets.push(buildPowerRuneTarget('red', motion, redRune.lit, redRune.armTime));
      }
      if (blueRune.stage === RuneStage.Activating) {
        targets.push(buildPowerRuneTarget('blue', motion, blueRune.lit, blueRune.armTime));
      }
    }

    return targets;
  }

  private buildRenderFrame(
    timestampMs: number,
    mainCamera?: RenderFrameState['mainCamera'],
    industrialCamera?: RenderFrameState['industrialCamera'],
  ): RenderFrameState {
    const matchSnap = this.latestMatchSnapshot;
    const refMap = new Map<number, MatchRobotSnapshot>();
    for (const r of matchSnap.robots) refMap.set(r.robotId, r);

    const robots: RenderRobotState[] = this.physics.getAllRobotStates().map((phys) => {
      const rSnap = refMap.get(phys.robotId);
      const hp = rSnap?.hp ?? 200;
      const maxHp = Math.max(1, rSnap?.maxHp ?? 200);
      const isAlive = rSnap?.isAlive ?? true;
      const respawnProgress =
        rSnap && !isAlive && rSnap.respawnTotalSeconds > 0
          ? clamp(1 - rSnap.respawnRemainingSeconds / rSnap.respawnTotalSeconds, 0, 1)
          : 0;
      return {
        robotId: phys.robotId,
        team: phys.team,
        profileId: phys.profileId,
        stickerNumber: phys.robotId % 100,
        position: { ...phys.position },
        orientation: { ...phys.orientation },
        joints: { ...phys.joints },
        gimbalYawRad: phys.gimbalWorldYawRad,
        gimbalPitchRad: phys.gimbalPitchRad,
        hp,
        maxHp,
        hpRatio: clamp(hp / maxHp, 0, 1),
        respawnProgress,
        ledState: resolveRobotLedState(rSnap),
        isLocalPlayer: phys.robotId === this.localRobotId,
        isAlive,
      };
    });

    const [redRune, blueRune] = this.referee.getRuneSides();
    const activeRuneTeam: 'none' | 'red' | 'blue' =
      redRune.stage !== RuneStage.Idle
        ? 'red'
        : blueRune.stage !== RuneStage.Idle
          ? 'blue'
          : 'none';

    const props: RenderPropState = {
      redBaseOpening: this.redBaseOpening,
      blueBaseOpening: this.blueBaseOpening,
      redBaseHp: matchSnap.redBaseHp,
      blueBaseHp: matchSnap.blueBaseHp,
      redOutpostAngleRad: this.redOutpostAngleRad,
      blueOutpostAngleRad: this.blueOutpostAngleRad,
      redOutpostHp: matchSnap.redOutpostHp,
      blueOutpostHp: matchSnap.blueOutpostHp,
      redOutpostOwner: this.referee.getOutpostOwner('red'),
      blueOutpostOwner: this.referee.getOutpostOwner('blue'),
      powerRuneAngleRad: matchSnap.rune.angleRad,
      powerRuneLitMask: activeRuneTeam === 'blue' ? blueRune.lit : redRune.lit,
      powerRuneLockedMask: activeRuneTeam === 'blue' ? blueRune.locked : redRune.locked,
      powerRuneTeam: activeRuneTeam,
      stationDoorOpenRed: 0,
      stationDoorOpenBlue: 0,
    };

    const resolvedCamera =
      mainCamera ??
      this.camera.update(
        0,
        this.pendingInput,
        this.physics.getRobotState(this.localRobotId),
        this.registry.getSync(this.localProfileId),
      ).mainCamera;

    const resolvedIndustrial =
      industrialCamera ??
      this.camera.update(
        0,
        this.pendingInput,
        this.physics.getRobotState(this.localRobotId),
        this.registry.getSync(this.localProfileId),
      ).industrialCamera;

    return {
      timestampMs,
      arenaId: this.arenaId,
      venueId: this.venueId,
      cameraMode: this.camera.currentMode as CameraMode,
      mainCamera: resolvedCamera,
      industrialCamera: resolvedIndustrial,
      robots,
      projectiles: this.ballistics.getRenderProjectiles(),
      props,
      quality: this.renderQuality,
    };
  }
}

function resolveRobotLedState(r?: MatchRobotSnapshot): RobotLedState {
  if (!r) return LED_STATE.Normal;
  if (r.isRedCardEjected) return LED_STATE.Off;
  if (!r.isOnline) return LED_STATE.CriticalOffline;
  if (!r.isAlive) {
    return r.respawnTotalSeconds > 0 ? LED_STATE.Respawning : LED_STATE.Off;
  }
  if (r.yellowCards > 0 || r.chassisCutSeconds > 0) return LED_STATE.Penalty;
  if (r.invulnerableSeconds > 0) return LED_STATE.Invulnerable;
  if (r.buffs.some((b) => b.kind === RefereeBuffKind.Healing)) return LED_STATE.Healing;
  if (r.isHeatLocked || r.weaknessRemainingSeconds > 0 || r.hp < r.maxHp * 0.25) {
    return LED_STATE.Warning;
  }
  if (r.buffs.length > 0) return LED_STATE.Buff;
  return LED_STATE.Normal;
}
