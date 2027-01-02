import type { CameraMode, RenderFrameState } from './IRenderBackend';
import type { EngineCapabilities, ControlLeaseState, SessionMode } from './EngineCapabilities';

export type ArenaId = 'lab_flat' | 'rmul2027_1v1' | 'rmul2027_3v3' | 'rmuc2027_7v7';
export const DEFAULT_VENUE_ID = 'shenzhen_bay_sports_center_gymnasium';
export const VENUE_IDS = [DEFAULT_VENUE_ID, 'basic_studio', 'none'] as const;
export type VenueId = (typeof VENUE_IDS)[number];
const VALID_VENUES = new Set<string>(VENUE_IDS);

export function isValidVenueId(value: unknown): value is VenueId {
  return typeof value === 'string' && VALID_VENUES.has(value);
}

/** Migrate historical selections before resolving a path, bundle or session key. */
export function parseVenueId(value: unknown): VenueId | undefined {
  if (value === 'default_studio') return DEFAULT_VENUE_ID;
  if (value === 'classic_studio') return 'basic_studio';
  return isValidVenueId(value) ? value : undefined;
}

/** The laboratory has its own sky and floor. Keep the user's hall selection for the next field. */
export function venueForArena<T extends string>(arenaId: string, venueId: T): T | 'none' {
  return arenaId === 'lab_flat' ? 'none' : venueId;
}

export type TeamSide = 'red' | 'blue' | 'spectator';
export type ControlSource = 'direct' | 'mcu';

export type ScoreboardEditTarget =
  | 'red-score'
  | 'blue-score'
  | 'rounds'
  | 'red-gold'
  | 'blue-gold'
  | 'red-base-hp'
  | 'blue-base-hp'
  | 'red-outpost-hp'
  | 'blue-outpost-hp'
  | 'red-control'
  | 'blue-control';

export const enum MatchStage {
  NotStarted = 0,
  Preparation = 1,
  SelfCheck = 2,
  Countdown5s = 3,
  InProgress = 4,
  Settlement = 5,
  Paused = 6,
}

export interface DirectControlInput {
  moveForward: number; // -1..1
  moveRight: number; // -1..1
  gimbalYawDeltaRad: number;
  gimbalPitchDeltaRad: number;
  firePrimary: boolean;
  fireSecondary: boolean; // auto-aim / right click
  spinTop: boolean;
  jump: boolean;
  crouchOrFold: boolean;
  cameraMode: CameraMode;
  freeFlyUp: number;
  freeFlyFast: boolean;
}

export interface MatchRobotDamageBreakdownSnapshot {
  /** Official Tilde diagnostics modal 5 rows */
  projectile17mm: number;
  projectile42mm: number;
  collision: number;
  moduleOffline: number;
  penalty: number;
  /** Per-source referee attribution counters */
  armorHit: number;
  overspeed: number;
  overheat: number;
  overpower: number;
  offline: number;
}

export interface MatchWarningSnapshot {
  level: number;
  offendingRobotId: number;
  count: number;
}

export interface MatchRobotSnapshot {
  robotId: number;
  team: 'red' | 'blue';
  profileId: string;
  hp: number;
  maxHp: number;
  level: number;
  experience: number;
  ammoRemaining: number; // signed: negative means debt deducted on next supply
  ammoReserve: number;
  currentHeat: number;
  heatLimit: number;
  coolingRate: number;
  /** Unbuffed base barrel cooling rate (/s) for exact 0x0201 & 0x0204 cooling_buff delta parity. */
  baseCoolingRate?: number;
  chassisPowerWatts: number;
  chassisPowerLimitWatts: number;
  superCapEnergyRatio: number; // 0..1
  chassisCutSeconds: number;
  overpowerRemainingSeconds: number;
  respawnRemainingSeconds: number;
  respawnTotalSeconds: number;
  invulnerableSeconds: number;
  weaknessRemainingSeconds: number;
  /** Free respawn keeps weakness active until a valid RFID card. Its positive value is not a timer. */
  readBarRespawn?: boolean;
  fireLockRemainingSeconds: number;
  isAlive: boolean;
  isOnline: boolean;
  /** Whether this robot slot has participated in the current match (reset to false on non-match offline). */
  hasParticipated?: boolean;
  /** Whether any manual spec override is active (cleared by level selection or reset). */
  hasCustomPerformanceOverride?: boolean;
  /** Per-field custom override bitmask: bit0=maxHp, bit1=powerLimit, bit2=heatLimit, bit3=coolingRate. */
  customOverrideMask?: number;
  isDisabled: boolean;
  isHeatLocked: boolean;
  isMatchFireLocked?: boolean;
  isRedCardEjected: boolean;
  pendingRedCard?: boolean;
  /** Real-time 2027 24V chassis power rail state (`0x0201` bit 1). */
  chassisPowerOn?: boolean;
  /** Real-time 2027 24V gimbal power rail state (`0x0201` bit 0). */
  gimbalPowerOn?: boolean;
  /** Real-time 2027 24V shooter (17mm/42mm) power rail state (`0x0201` bit 2). */
  shooterPowerOn?: boolean;
  activeZoneMask?: number; // Effective RFID activations, including the grace period.
  canConfirmRespawn?: boolean;
  canBuyRespawn?: boolean;
  buyRespawnCost?: number;
  heavyUnlocked?: boolean;
  heavyInstalled?: boolean;
  assemblyActive?: boolean;
  assemblyEscapeSeconds?: number;
  shooterOffline?: boolean;
  sentry?: {
    posture: number;
    enhanced: boolean;
    remaining: number[];
    enhancedRemaining: number[];
    ammoPurchased: number;
    remoteAmmoOrders: number;
    remoteHealOrders: number;
    runeAvailable: boolean;
  };
  yellowCards: number;
  yellowWindowSeconds?: number;
  screenBlockSeconds?: number;
  /** Yellow-card HP deduction percentage for active screen block (e.g. 15 or 30). */
  penaltyPercent?: number;
  /** Offending robotId for active yellow-card screen block (`0` = dual yellow card on both teams). */
  penaltyOffenderId?: number;
  /** Last sampled projectile muzzle speed (m/s) fired by this robot; 0 / omitted when unfired or after reset. */
  lastShotSpeedMps?: number;
  /** Resolved from the viewed robot's launcher capability and the 2027 seat rules. */
  launcherCaliberMm?: 17 | 42;
  inSupplyZone: boolean;
  damageDealt: number;
  kills: number;
  rfidMask1: number;
  rfidMask2: number;
  /** Enemy fortress capture progress in seconds (0..10s, 7V7). */
  captureSeconds?: number;
  /** Enemy fortress capture retention countdown after leaving (0..3s, 7V7). */
  captureHoldSeconds?: number;
  /** Remaining seconds until out-of-combat (0..6s; > 0 means currently in combat). */
  outOfCombatSeconds?: number;
  /** Remaining countdown seconds for an in-flight 6s remote ammo delivery (0 when none). */
  pendingAmmoDelaySeconds?: number;
  /** Pending remote ammo amount awaiting delivery. */
  pendingAmmoAmount?: number;
  /** Remaining countdown seconds for an in-flight 6s remote health delivery (0 when none). */
  pendingHealDelaySeconds?: number;
  /** Pending remote heal HP amount awaiting delivery. */
  pendingHealAmount?: number;
  /** Remaining seconds for the active remote delivery (max of ammo / heal delivery countdowns). */
  deliverySeconds?: number;
  /** Cumulative per-source HP loss attribution (reset on respawn / match reset). */
  damageBreakdown?: MatchRobotDamageBreakdownSnapshot;
  buffs: Array<{
    kind: number;
    value: number;
    remainingSeconds: number;
    totalSeconds: number;
    sourceCode?: number;
    outpostSide?: 'red' | 'blue';
    isSustainedActive?: boolean;
  }>;
}

export interface MatchTerritorySnapshot {
  team: 'red' | 'blue';
  kind: number;
  fullOwner: 'red' | 'blue';
  temporaryOwner: 'none' | 'red' | 'blue';
  captureProgressSeconds: number;
  fullControlProgressSeconds: number;
  highGroundHolder: 'none' | 'red' | 'blue';
  redActive?: boolean;
  blueActive?: boolean;
}

export interface MatchControlZoneSnapshot {
  /** 0 = RedHighGround, 1 = BlueHighGround, 2 = ControlZone (center) */
  id: number;
  owner: 'none' | 'red' | 'blue' | null;
  redActive: boolean;
  blueActive: boolean;
  redCaptureProgressSeconds: number;
  blueCaptureProgressSeconds: number;
}

export interface MatchRuneSnapshot {
  angleRad: number;
  direction: number;
  redStage: number;
  blueStage: number;
  redLitMask: number;
  blueLitMask: number;
  redRemainingSec: number;
  blueRemainingSec: number;
  isLarge: boolean;
  isStopped: boolean;
  redOpportunities?: number;
  blueOpportunities?: number;
  redLarge?: boolean;
  blueLarge?: boolean;
}

export interface MinimapRobotPose {
  robotId: number;
  team: 'red' | 'blue';
  x: number; // MuJoCo Z-up meters
  y: number;
  yawRad: number; // Z-up chassis yaw (rad, 0 = +X, CCW toward +Y)
  gimbalYawRad?: number;
  isAlive: boolean;
  isLocalPlayer?: boolean;
}

export interface SightGraphicPrimitive {
  name: number;
  type: number; // 0=line, 1=rect, 2=circle, 3=ellipse, 4=arc, 5=float, 6=int, 7=char
  layer: number;
  color: number; // 0..8 RM official color palette
  width: number;
  x: number;
  y: number;
  endX: number;
  endY: number;
  radius: number;
  startAngle: number;
  endAngle: number;
  fontSize: number;
  text: string;
}

/** 0x0301 primitives are ordered. Reuse an unchanged layer across both local HIL and spectator sync. */
export function sameSightGraphics(a: readonly SightGraphicPrimitive[], b: readonly SightGraphicPrimitive[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x === y) continue;
    if (x.name !== y.name || x.type !== y.type || x.layer !== y.layer || x.color !== y.color ||
        x.width !== y.width || x.x !== y.x || x.y !== y.y || x.endX !== y.endX || x.endY !== y.endY ||
        x.radius !== y.radius || x.startAngle !== y.startAngle || x.endAngle !== y.endAngle ||
        x.fontSize !== y.fontSize || x.text !== y.text) return false;
  }
  return true;
}

export interface MatchSnapshot {
  sequence: number;
  resetSequence: number;
  arenaId: ArenaId;
  stage: MatchStage;
  phaseRemainingSeconds: number;
  elapsedSeconds: number;
  redGold: number;
  blueGold: number;
  openBaseMask?: number;
  redBaseHp: number;
  blueBaseHp: number;
  redBaseInvulnerable?: boolean;
  blueBaseInvulnerable?: boolean;
  redOutpostHp: number;
  blueOutpostHp: number;
  redScore: number;
  blueScore: number;
  redControl: number;
  blueControl: number;
  winnerTeam: 0 | 1 | 2; // 0=none/draw, 1=red, 2=blue
  winReasonCode: number;
  currentRound: number;
  totalRounds: number;
  robots: MatchRobotSnapshot[];
  territories: MatchTerritorySnapshot[];
  /** RMUL 3V3 capture zones (id 0 = RedHighGround, 1 = BlueHighGround, 2 = ControlZone). */
  controlZones?: MatchControlZoneSnapshot[];
  /** Elapsed match seconds at first outpost stop, or absent while the outpost is rotating. */
  redOutpostStoppedAt?: number;
  blueOutpostStoppedAt?: number;
  redOutpostRebuilds?: number;
  blueOutpostRebuilds?: number;
  /** Recent official referee events (deduplicatable by monotonic `seq`). */
  recentEvents?: Array<{
    seq: number;
    timestampSec: number;
    code?: string;
    message: string;
    tone?: 'info' | 'success' | 'warning' | 'error';
    targetTeam?: 0 | 1 | 2;
  }>;
  rune: MatchRuneSnapshot;
  customUiGraphics: readonly SightGraphicPrimitive[];
  muzzleSpeedMps: number;
  pausedFromStage?: MatchStage;
  redDamageDealt?: number;
  blueDamageDealt?: number;
  redAmmoFired?: number;
  blueAmmoFired?: number;
  redAssemblyLevel?: number;
  blueAssemblyLevel?: number;
  redWarning?: MatchWarningSnapshot;
  blueWarning?: MatchWarningSnapshot;
  redFortressAmmo?: number;
  blueFortressAmmo?: number;
  redAmmo42Purchased?: number;
  blueAmmo42Purchased?: number;
  /** Only 17 mm ammunition shares this team counter. */
  redAmmoPurchased?: number;
  blueAmmoPurchased?: number;
  redDartWindowSeconds?: number | null;
  blueDartWindowSeconds?: number | null;
  redDartInfo?: number;
  blueDartInfo?: number;
}

export function isMatchCountdown(snapshot: Pick<MatchSnapshot, 'stage' | 'pausedFromStage'>): boolean {
  return snapshot.stage === MatchStage.Countdown5s ||
    (snapshot.stage === MatchStage.Paused && snapshot.pausedFromStage === MatchStage.Countdown5s);
}

export interface McuBoardTelemetry {
  boardId: string;
  boardName: string;
  role: string;
  firmwarePath: string;
  running: boolean;
  simSpeedRatio: number; // 1.00 = realtime
  mips: number;
  gdbPort: number;
  gdbConnected: boolean;
  gdbEnabled?: boolean;
  canTxRateHz: number;
  canRxRateHz: number;
  uartTxBytes: number;
  uartRxBytes: number;
  faultText: string | null;
  uptimeUs?: number;
  userFirmware?: boolean;
}

export interface OscilloscopeSample {
  refereeCaptured?: true;
  timestampS: number;
  values: Record<string, number>;
}

export interface SensorSerialPortConfig {
  vendorProduct?: string | null;
  deviceName?: string | null;
  serialNumber?: string | null;
  symlink?: string | null;
}

export interface SensorSerialPortInfo {
  key: string;
  boardName: string;
  peripheralName: string;
  vendorProduct?: string;
  deviceName?: string;
  serialNumber?: string;
  symlink?: string;
}

export interface SensorSerialNodeInfo {
  key?: string;
  boardName: string;
  peripheralName: string;
  devicePath: string;
  opened: boolean;
  txBytesPerSec?: number;
  rxBytesPerSec?: number;
  vendorProduct?: string;
  deviceName?: string;
  serialNumber?: string;
  symlink?: string;
  busId?: string;
}

export interface CameraLiveSettings {
  width: number;
  height: number;
  frameRate: number;
  exposureUs: number;
  gainDb: number;
  autoExposure: boolean;
  streaming: boolean;
  revision: number;
}

export interface SensorsBridgeStatus {
  enabled: boolean;
  usbipPort: number;
  usbipListening: boolean;
  cameraMode: 'uvc-mjpeg' | 'hikvision-u3v';
  cameraWidth: number;
  cameraHeight: number;
  cameraFps: number;
  cameraBandwidthMbps: number;
  cdcSerialAttached: boolean;
  mid360UdpEnabled: boolean;
  mid360SourceHost?: string;
  mid360TargetHost: string;
  mid360TargetPort: number;
  mid360PointsPerSec: number;
  selectedWslDistro: string;
  availableWslDistros: string[];
  lastError: string | null;
  lidarError?: string | null;
  cdcSerialEnabled?: boolean;
  cameraExposureMs?: number;
  cameraGainDb?: number;
  cameraNodes?: string[];
  cameraVendorProduct?: string;
  cameraModelName?: string;
  cameraSerialNumber?: string;
  cameraCustomName?: string;
  cameraDeviceName?: string;
  cameraSymlink?: string;
  serialNodes?: SensorSerialNodeInfo[];
  serialPorts?: SensorSerialPortInfo[];
  serialConfigs?: Record<string, SensorSerialPortConfig>;
  serialVendorProduct?: string;
  serialDeviceName?: string;
  serialSerialNumber?: string;
  serialSymlink?: string;
  lidarSourceIp?: string;
  lidarPointHz?: number;
  lidarImuHz?: number;
  lidarNoiseMm?: number;
  cameraLiveSettings?: CameraLiveSettings | null;
  cameraMeasuredFps?: number;
  /** Host monotonic pose sample to completed USB/IP write, averaged over one second. */
  cameraLatencyMs?: number | null;
  imuLatencyMs?: number | null;
  imageImuDeltaMs?: number | null;
  savedCdcSerialEnabled?: boolean;
  savedCameraEnabled?: boolean;
  savedMid360UdpEnabled?: boolean;
}

export interface SimPerformanceStats {
  /** Authoritative world clock speed (always 1.0 in live multiplayer) */
  worldTimeScale: number;
  /** Local robot simulation speed ratio (< 1.0 only slows local robot, never the world!) */
  localRobotTimeScale: number;
  physicsStepMs: number;
  physicsHz: number;
  isLocalSlowdownActive: boolean;
  engineBackend: 'mujoco-wasm' | 'fallback-kinematic' | 'local-native-mujoco';
}

export type PlayerActionKind =
  | 'buy-ammo'
  | 'buy-hp'
  | 'confirm-respawn'
  | 'buy-respawn'
  | 'remote-ammo'
  | 'trigger-power-rune'
  | 'upright-robot'
  | 'toggle-chassis-priority'
  | 'toggle-weapon-priority';

export interface RobotPowerRails {
  chassisPowerOn: boolean;
  gimbalPowerOn: boolean;
  shooterPowerOn: boolean;
}

/**
 * Returns true only when ALL 4 performance specs (maxHp, powerLimit, heatLimit, coolingRate)
 * are overridden, or when a legacy snapshot only sets `hasCustomPerformanceOverride: true`.
 */
export function isFullCustomPerformanceOverride(
  robot?: Pick<MatchRobotSnapshot, 'hasCustomPerformanceOverride' | 'customOverrideMask'>,
): boolean {
  if (!robot) return false;
  if (typeof robot.customOverrideMask === 'number' && robot.customOverrideMask !== 0) {
    return (robot.customOverrideMask & 0x0f) === 0x0f;
  }
  return Boolean(robot.hasCustomPerformanceOverride);
}

/** Derive the three 24 V rails for snapshots and partial wire updates. Explicit cuts always win. */
export function resolveRobotPowerRails(
  robot: MatchRobotSnapshot | undefined,
  snapshot?: Partial<Pick<MatchSnapshot, 'arenaId' | 'stage' | 'pausedFromStage'>>,
): RobotPowerRails {
  if (!robot) return { chassisPowerOn: false, gimbalPowerOn: false, shooterPowerOn: false };
  const stage = snapshot?.stage;
  const active = stage === MatchStage.Paused ? snapshot?.pausedFromStage : stage;
  const inMatch = snapshot?.arenaId !== 'lab_flat' && active === MatchStage.InProgress;
  const escaping = (robot.assemblyEscapeSeconds ?? 0) > 0;
  const baseOn = stage !== MatchStage.Settlement && robot.isOnline &&
    (robot.isAlive || escaping) && !robot.isRedCardEjected;
  const chassisCut = robot.chassisCutSeconds > 0 || robot.overpowerRemainingSeconds > 0;
  const fireLocked = !robot.isAlive || robot.assemblyActive || robot.shooterOffline ||
    robot.isHeatLocked || robot.isMatchFireLocked || robot.fireLockRemainingSeconds > 0 ||
    robot.weaknessRemainingSeconds > 0 || (inMatch && robot.heavyInstalled === false);
  const heavy = robot.launcherCaliberMm === undefined ? robot.robotId % 100 === 1 : robot.launcherCaliberMm === 42;
  const reserveShots = heavy ? Math.floor(robot.ammoReserve / 10) : robot.ammoReserve;
  const hasAmmo = !inMatch || robot.ammoRemaining + reserveShots > 0;
  return {
    chassisPowerOn: baseOn && !chassisCut && (robot.chassisPowerOn ?? true),
    gimbalPowerOn: baseOn && (robot.gimbalPowerOn ?? true),
    shooterPowerOn: baseOn && !fireLocked && hasAmmo && (robot.shooterPowerOn ?? true),
  };
}

export interface ISimulationSession {
  readonly mode: SessionMode;
  getCapabilities(): EngineCapabilities;
  getControlLease(): ControlLeaseState;
  startArena(arenaId: ArenaId, venueId: VenueId, profileId: string, robotId: number): Promise<void>;
  pushInput(input: DirectControlInput): void;
  sendPlayerAction(action: PlayerActionKind, amount?: number): void;
  sendRefereeCommand(action: string, targetId?: number, value?: number): void;
  getLatestRenderFrame(): RenderFrameState;
  getLatestMatchSnapshot(): MatchSnapshot;
  getPerformanceStats(): SimPerformanceStats;
  dispose(): void;
}
