import type { Vec3Tuple } from './IRenderBackend';
import type { MatchStage } from './ISimulationSession';

export type ToastKind = 'info' | 'success' | 'warning' | 'error';

export type DesktopUpdateStage =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'restarting'
  | 'readonly-fallback'
  | 'error';

export const DEFAULT_DESKTOP_RELEASES_URL =
  'https://github.com/njupt-robomasters/SimMaster/releases';
export const DESKTOP_LAUNCH_URI = 'simmaster://launch';

export type DesktopHandoffStatus =
  | 'idle'
  | 'engine-status'
  | 'requesting'
  | 'parked-in-desktop'
  | 'not-installed-fallback';

export interface DesktopHandoffState {
  status: DesktopHandoffStatus;
  launchUrl: string | null;
  startedAtMs: number | null;
  parkedAtMs: number | null;
  reason: string | null;
}

export type DesktopHandoffEvent =
  | { type: 'engine-status' }
  | { type: 'request'; nowMs?: number }
  | { type: 'parked'; nowMs?: number }
  | { type: 'not-installed'; reason?: string }
  | { type: 'reset' };

export function createInitialDesktopHandoffState(): DesktopHandoffState {
  return {
    status: 'idle',
    launchUrl: null,
    startedAtMs: null,
    parkedAtMs: null,
    reason: null,
  };
}

export const MIN_AUTO_AIM_FOV_DEG = 10.0;
export const MAX_AUTO_AIM_FOV_DEG = 120.0;
export const DEFAULT_AUTO_AIM_FOV_DEG = 45.0;

export function normalizeAutoAimFovDeg(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_AUTO_AIM_FOV_DEG;
  return Math.max(MIN_AUTO_AIM_FOV_DEG, Math.min(MAX_AUTO_AIM_FOV_DEG, value));
}

export function isEnginePort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65535;
}

export type ChassisPriority = 'power' | 'health';
export type WeaponPriority = 'burst' | 'cooling';
export type AutoAimMode = 'off' | 'enemy' | 'both';

export interface RobotParameters {
  directControlMoveSpeedMps: number;
  directControlSpinRateRadS: number;
  directControlMoveAccelMps2: number;
  directControlSpinAccelRadS2: number;
  jumpHeightM: number;
  wheelFriction: number;
  superCapEnabled: boolean;
  projectileMuzzleSpeedMps: number;
  directControlFireRateHz: number;
  /** Full min-to-max width in m/s for a truncated Gaussian (6σ). */
  projectileSpeedRangeMps: number;
  heavyMuzzleSpeedMps: number;
  /** Full min-to-max width of the 42 mm speed distribution, in m/s. */
  heavySpeedRangeMps: number;
  dispersionDistanceM: number;
  directControlHeatProtectionEnabled: boolean;
  autoAimMode: AutoAimMode;
  autoAimFovDeg: number;
}

export const DEFAULT_42MM_MUZZLE_SPEED_MPS = 16.0;

export const DEFAULT_ROBOT_PARAMETERS: RobotParameters = {
  directControlMoveSpeedMps: 3.5,
  directControlSpinRateRadS: 12.5,
  directControlMoveAccelMps2: 24.0,
  directControlSpinAccelRadS2: 100.0,
  jumpHeightM: 0.4,
  wheelFriction: 0.9,
  superCapEnabled: true,
  projectileMuzzleSpeedMps: 24.0,
  directControlFireRateHz: 10.0,
  projectileSpeedRangeMps: 1.0,
  heavyMuzzleSpeedMps: DEFAULT_42MM_MUZZLE_SPEED_MPS,
  heavySpeedRangeMps: 0.2,
  dispersionDistanceM: 10,
  directControlHeatProtectionEnabled: true,
  autoAimMode: 'enemy',
  autoAimFovDeg: 45.0,
};

export type EditableRobotParameterKey =
  | 'projectileMuzzleSpeedMps'
  | 'projectileSpeedRangeMps'
  | 'heavyMuzzleSpeedMps'
  | 'heavySpeedRangeMps'
  | 'directControlMoveSpeedMps'
  | 'directControlSpinRateRadS'
  | 'directControlMoveAccelMps2'
  | 'directControlSpinAccelRadS2'
  | 'jumpHeightM'
  | 'wheelFriction'
  | 'directControlFireRateHz'
  | 'dispersionDistanceM'
  | 'autoAimFovDeg'
  | 'superCapEnabled'
  | 'directControlHeatProtectionEnabled'
  | 'autoAimMode';

export type RobotParameterPatch = Partial<Pick<RobotParameters, EditableRobotParameterKey>>;

export type FirmwareControlLabel = Readonly<Record<'zh-CN' | 'en-US', string>>;
export type FirmwareRemoteControl =
  | 'C' | 'N' | 'S' | 'pause' | 'fn1' | 'fn2' | 'trigger' | 'wheel' | 'leftStick' | 'rightStick';

export interface FirmwareControls {
  readonly vt13: Readonly<Partial<Record<FirmwareRemoteControl, FirmwareControlLabel>>>;
  readonly keyboard: readonly {
    readonly key: string | FirmwareControlLabel;
    readonly label: FirmwareControlLabel;
  }[];
}

/** Available only to this client's MCU controls, never part of the physical scene. */
export interface RobotLocalMetadata {
  readonly boardCount: number;
  readonly firmwareControls?: FirmwareControls;
  readonly launcher?: Readonly<{
    left: string;
    right: string;
    feeder: string;
  }>;
}

/** Stable for one logical playback segment. The cursor advances without the render loop. */
export interface RoomAudioAnchor {
  stage: MatchStage;
  paused: boolean;
  positionMs(): number;
}

export type ProjectileAmmoType = '17mm' | '42mm';

export type BallisticSurfaceKind =
  | 'arena'
  | 'dynamic-prop'
  | 'robot-hull'
  | 'robot-armor'
  | 'outpost-armor'
  | 'base-armor'
  | 'power-rune-blade';

export interface ArmorHitEvent0x0206 {
  /** A received report has a wire shot ID and must never be published again. */
  remote?: boolean;
  shooterId: number;
  shotId: number;
  targetId: number;
  armorId: number;
  surfaceKind: BallisticSurfaceKind;
  ammoType: ProjectileAmmoType;
  hitPosXMm: number;
  hitPosYMm: number;
  worldPosition: Vec3Tuple;
  impactNormalSpeedMps: number;
  flightTimeSeconds: number;
}

export interface ProjectileInstance {
  id: number;
  shooterId: number;
  ammoType: ProjectileAmmoType;
  position: Vec3Tuple;
  velocity: Vec3Tuple;
  ageSeconds: number;
  spawnTimeSeconds: number;
  bounceCount: number;
  hasImpacted: boolean;
  hasHitTarget: boolean;
  firstImpactTimeSeconds: number;
  isResting: boolean;
  restingAgeSeconds: number;
  substepRemainderSeconds: number;
  isExpired: boolean;
}
