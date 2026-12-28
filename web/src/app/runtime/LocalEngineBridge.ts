import { audioManager } from '@/audio';
import {
  DEFAULT_WEB_CAPABILITIES,
  type CameraLiveSettings,
  type EngineCapabilities,
  type GpuPreference,
  type LogLevel,
  type MatchSnapshot,
  type McuBackend,
  type McuBoardTelemetry,
  type McuTriggerHitPayload,
  type McuVt13Payload,
  type RemoteRobotPosePayload,
  type RenderBackendId,
  type RenderPropState,
  type RenderQualityConfig,
  type RenderStatus,
  type SensorsBridgeStatus,
  type SensorsWslListResponse,
  type SimPropSyncPayload,
  type Vec3Tuple,
} from '@/contracts';
import { VT13_KEY_BITMASK_MAP } from '@/input';
import { resolveLanguagePreference } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { logUserAction, offlineLogger } from '@/logging';
import type { LocalEngineClient, McuHilStatusPayload, Mid360FrameBatch } from '@/net';
import { defaultRenderBackendRegistry } from '@/render';
import {
  computeRenderSurfaceSize,
  setDefaultRenderEngineTransport,
} from '@/render/RenderShmBackend';
import { DEFAULT_ROBOT_PARAMETERS } from '@/sim/types';
import { selectSessionMcuBackend, useAppStore } from '@/store';
import type {
  DesktopUpdateState,
  SensorPendingAction,
  SensorPeripheralKey,
  Vt13ControlState,
} from '@/store/types';
import { APP_BUILD_VERSION, FALLBACK_PACKAGE_VERSION } from '@/version';
import {
  beginDesktopHandoff,
  cancelOrResumeWebHandoff,
  compareProtocolOrAppVersion,
  DEFAULT_DESKTOP_RELEASES_URL,
  DESKTOP_LAUNCH_URI,
  markDesktopHandoffNotInstalled,
  markDesktopHandoffParked,
} from '../desktopHandoff';
import {
  patchUserPreferences,
  readUserPreferences,
  type PersistedAlgorithmPeripheralsPrefs,
} from '../UserPreferencesStore';
import {
  buildSensorToggleToast,
  createLanguageTranslator,
} from '../sensorToggleFeedback';
import { platformShellAdapter, type PlatformShellAdapter } from '../PlatformShellAdapter';

const MCU_BOARD_LABELS_ZH: Readonly<Record<string, string>> = {
  up: '上板',
  upper: '上板',
  down: '下板',
  lower: '下板',
  chassis: '下板',
  gimbal: '上板',
  main: '主控板',
  turret: '上板',
  base: '下板',
};

function formatMcuBoardLabelZh(boardId: string): string {
  const key = boardId.trim().toLowerCase();
  return MCU_BOARD_LABELS_ZH[key] ?? boardId;
}

const VT13_SHORT_KEY_ALIASES: Readonly<Record<string, number>> = {
  W: 1 << 0,
  S: 1 << 1,
  A: 1 << 2,
  D: 1 << 3,
  Shift: 1 << 4,
  SHIFT: 1 << 4,
  Ctrl: 1 << 5,
  CTRL: 1 << 5,
  Control: 1 << 5,
  Q: 1 << 6,
  E: 1 << 7,
  R: 1 << 8,
  F: 1 << 9, // 0x0200
  G: 1 << 10,
  Z: 1 << 11,
  X: 1 << 12,
  C: 1 << 13,
  V: 1 << 14,
  B: 1 << 15,
};

export interface Vt13MouseInputOverride {
  mouseX?: number;
  mouseY?: number;
  mouseZ?: number;
  mouseLeft?: boolean;
  mouseRight?: boolean;
  mouseMiddle?: boolean;
  /** Optional precomputed 16-bit VT13 keyboard bitmask ORed with `pressedKeys`. */
  keysMask?: number;
}

function clampUnitAxis(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-1, Math.min(1, value));
}

function clampInt16(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  const clamped = Math.max(-32768, Math.min(32767, Math.trunc(value)));
  return Object.is(clamped, -0) ? 0 : clamped;
}

/**
 * 1:1 port of native `RenderViewportControl.Input.cs:48-50` VT13 mouse scaling:
 * - Screen +Y is down; VT13 uses +Y for mouse-up (`-dyPx`) and +X for mouse-right (`+dxPx`).
 * - X uses floating scaling `dx * 0.1 * 60 * sensitivity / 100`.
 * - Y uses integer multiplier `Math.trunc(60 * sensitivity / 100)` (`-dy * 0.1 * Math.trunc(60 * sensitivity / 100)`).
 * - Z uses scroll wheel `wheel * 100` (+scroll up / -scroll down).
 */
export function computeVt13MouseCounts(
  dxPx: number,
  dyPx: number,
  wheelDelta: number,
  sensitivitySlider: number,
): { mouseX: number; mouseY: number; mouseZ: number } {
  const sens = Number.isFinite(sensitivitySlider)
    ? Math.max(0, Math.min(100, Math.round(sensitivitySlider)))
    : 36;
  const safeDx = Number.isFinite(dxPx) ? dxPx : 0;
  const safeDy = Number.isFinite(dyPx) ? dyPx : 0;
  const safeWheel = Number.isFinite(wheelDelta) ? wheelDelta : 0;
  const yMultiplier = Math.trunc((60 * sens) / 100);
  return {
    mouseX: clampInt16((safeDx * 0.1 * 60 * sens) / 100),
    mouseY: clampInt16(-safeDy * 0.1 * yMultiplier),
    mouseZ: clampInt16(safeWheel * 100),
  };
}

function safeFinite(value: number | undefined, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function safeInt(value: number | undefined, fallback = 0): number {
  return Math.round(safeFinite(value, fallback));
}

function safeUint32(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return (Math.trunc(value) >>> 0);
}

/**
 * Sanitizes a `MatchSnapshot` for C# `sim.refereeSync` JSON deserialization so `NaN`/`Infinity`
 * or accidental floating-point values on integer DTO fields NEVER throw `JsonException`.
 */
export function sanitizeMatchSnapshotForRefereeSync(snapshot: MatchSnapshot): MatchSnapshot {
  return {
    ...snapshot,
    sequence: safeInt(snapshot.sequence),
    resetSequence: safeInt(snapshot.resetSequence),
    stage: safeInt(snapshot.stage),
    phaseRemainingSeconds: Math.max(0, safeFinite(snapshot.phaseRemainingSeconds)),
    elapsedSeconds: Math.max(0, safeFinite(snapshot.elapsedSeconds)),
    redGold: Math.max(0, safeInt(snapshot.redGold)),
    blueGold: Math.max(0, safeInt(snapshot.blueGold)),
    redBaseHp: Math.max(0, safeInt(snapshot.redBaseHp)),
    blueBaseHp: Math.max(0, safeInt(snapshot.blueBaseHp)),
    redOutpostHp: Math.max(0, safeInt(snapshot.redOutpostHp)),
    blueOutpostHp: Math.max(0, safeInt(snapshot.blueOutpostHp)),
    redScore: Math.max(0, safeInt(snapshot.redScore)),
    blueScore: Math.max(0, safeInt(snapshot.blueScore)),
    redControl: Math.max(0, safeInt(snapshot.redControl)),
    blueControl: Math.max(0, safeInt(snapshot.blueControl)),
    winnerTeam: (safeInt(snapshot.winnerTeam) === 1 ? 1 : safeInt(snapshot.winnerTeam) === 2 ? 2 : 0) as 0 | 1 | 2,
    winReasonCode: Math.max(0, safeInt(snapshot.winReasonCode)),
    currentRound: Math.max(1, safeInt(snapshot.currentRound, 1)),
    totalRounds: Math.max(1, safeInt(snapshot.totalRounds, 1)),
    muzzleSpeedMps: Math.max(0, safeFinite(snapshot.muzzleSpeedMps, 0)),
    ...(snapshot.pausedFromStage !== undefined ? { pausedFromStage: safeInt(snapshot.pausedFromStage) } : {}),
    ...(snapshot.redDamageDealt !== undefined ? { redDamageDealt: Math.max(0, safeInt(snapshot.redDamageDealt)) } : {}),
    ...(snapshot.blueDamageDealt !== undefined ? { blueDamageDealt: Math.max(0, safeInt(snapshot.blueDamageDealt)) } : {}),
    ...(snapshot.redAmmoPurchased !== undefined ? { redAmmoPurchased: Math.max(0, safeInt(snapshot.redAmmoPurchased)) } : {}),
    ...(snapshot.blueAmmoPurchased !== undefined ? { blueAmmoPurchased: Math.max(0, safeInt(snapshot.blueAmmoPurchased)) } : {}),
    ...(snapshot.redDartWindowSeconds !== undefined
      ? {
          redDartWindowSeconds:
            snapshot.redDartWindowSeconds === null
              ? null
              : Math.max(0, safeFinite(snapshot.redDartWindowSeconds)),
        }
      : {}),
    ...(snapshot.blueDartWindowSeconds !== undefined
      ? {
          blueDartWindowSeconds:
            snapshot.blueDartWindowSeconds === null
              ? null
              : Math.max(0, safeFinite(snapshot.blueDartWindowSeconds)),
        }
      : {}),
    ...(snapshot.redDartInfo !== undefined ? { redDartInfo: Math.max(0, safeInt(snapshot.redDartInfo)) } : {}),
    ...(snapshot.blueDartInfo !== undefined ? { blueDartInfo: Math.max(0, safeInt(snapshot.blueDartInfo)) } : {}),
    robots: (snapshot.robots ?? []).map((r) => ({
      ...r,
      robotId: safeInt(r.robotId),
      hp: Math.max(0, safeInt(r.hp)),
      maxHp: Math.max(1, safeInt(r.maxHp, 200)),
      level: Math.max(1, safeInt(r.level, 1)),
      experience: Math.max(0, safeFinite(r.experience)),
      ammoRemaining: safeInt(r.ammoRemaining),
      ammoReserve: Math.max(0, safeInt(r.ammoReserve)),
      currentHeat: Math.max(0, safeFinite(r.currentHeat)),
      heatLimit: Math.max(0, safeInt(r.heatLimit)),
      coolingRate: Math.max(0, safeFinite(r.coolingRate)),
      ...(r.baseCoolingRate !== undefined ? { baseCoolingRate: Math.max(0, safeFinite(r.baseCoolingRate)) } : {}),
      chassisPowerWatts: Math.max(0, safeFinite(r.chassisPowerWatts)),
      chassisPowerLimitWatts: Math.max(0, safeFinite(r.chassisPowerLimitWatts)),
      superCapEnergyRatio: Math.max(0, Math.min(1, safeFinite(r.superCapEnergyRatio, 1))),
      chassisCutSeconds: Math.max(0, safeFinite(r.chassisCutSeconds)),
      overpowerRemainingSeconds: Math.max(0, safeFinite(r.overpowerRemainingSeconds)),
      respawnRemainingSeconds: Math.max(0, safeFinite(r.respawnRemainingSeconds)),
      respawnTotalSeconds: Math.max(0, safeFinite(r.respawnTotalSeconds)),
      invulnerableSeconds: Math.max(0, safeFinite(r.invulnerableSeconds)),
      weaknessRemainingSeconds: Math.max(0, safeFinite(r.weaknessRemainingSeconds)),
      fireLockRemainingSeconds: Math.max(0, safeFinite(r.fireLockRemainingSeconds)),
      yellowCards: Math.max(0, safeInt(r.yellowCards)),
      ...(r.yellowWindowSeconds !== undefined ? { yellowWindowSeconds: Math.max(0, safeFinite(r.yellowWindowSeconds)) } : {}),
      ...(r.screenBlockSeconds !== undefined ? { screenBlockSeconds: Math.max(0, safeFinite(r.screenBlockSeconds)) } : {}),
      ...(r.penaltyPercent !== undefined ? { penaltyPercent: Math.max(0, safeInt(r.penaltyPercent)) } : {}),
      ...(r.penaltyOffenderId !== undefined ? { penaltyOffenderId: Math.max(0, safeInt(r.penaltyOffenderId)) } : {}),
      ...(r.isMatchFireLocked !== undefined ? { isMatchFireLocked: Boolean(r.isMatchFireLocked) } : {}),
      damageDealt: Math.max(0, safeInt(r.damageDealt)),
      kills: Math.max(0, safeInt(r.kills)),
      rfidMask1: safeUint32(r.rfidMask1),
      rfidMask2: safeUint32(r.rfidMask2),
      ...(r.chassisPowerOn !== undefined ? { chassisPowerOn: Boolean(r.chassisPowerOn) } : {}),
      ...(r.gimbalPowerOn !== undefined ? { gimbalPowerOn: Boolean(r.gimbalPowerOn) } : {}),
      ...(r.shooterPowerOn !== undefined ? { shooterPowerOn: Boolean(r.shooterPowerOn) } : {}),
      ...(r.outOfCombatSeconds !== undefined ? { outOfCombatSeconds: Math.max(0, safeFinite(r.outOfCombatSeconds)) } : {}),
      buffs: (r.buffs ?? []).map((b) => ({
        ...b,
        kind: safeInt(b.kind),
        value: safeFinite(b.value),
        remainingSeconds: Math.max(0, safeFinite(b.remainingSeconds)),
        totalSeconds: Math.max(0, safeFinite(b.totalSeconds)),
        ...(b.sourceCode !== undefined ? { sourceCode: safeInt(b.sourceCode) } : {}),
      })),
    })),
    territories: (snapshot.territories ?? []).map((t) => ({
      ...t,
      kind: safeInt(t.kind),
      captureProgressSeconds: Math.max(0, safeFinite(t.captureProgressSeconds)),
      fullControlProgressSeconds: Math.max(0, safeFinite(t.fullControlProgressSeconds)),
    })),
    ...(snapshot.controlZones
      ? {
          controlZones: snapshot.controlZones.map((z) => ({
            ...z,
            id: safeInt(z.id),
            redCaptureProgressSeconds: Math.max(0, safeFinite(z.redCaptureProgressSeconds)),
            blueCaptureProgressSeconds: Math.max(0, safeFinite(z.blueCaptureProgressSeconds)),
          })),
        }
      : {}),
    rune: {
      ...snapshot.rune,
      angleRad: safeFinite(snapshot.rune?.angleRad),
      direction: safeInt(snapshot.rune?.direction, 1),
      redStage: safeInt(snapshot.rune?.redStage),
      blueStage: safeInt(snapshot.rune?.blueStage),
      redLitMask: safeInt(snapshot.rune?.redLitMask),
      blueLitMask: safeInt(snapshot.rune?.blueLitMask),
      redRemainingSec: Math.max(0, safeFinite(snapshot.rune?.redRemainingSec)),
      blueRemainingSec: Math.max(0, safeFinite(snapshot.rune?.blueRemainingSec)),
      ...(snapshot.rune?.redOpportunities !== undefined ? { redOpportunities: Math.max(0, safeInt(snapshot.rune.redOpportunities)) } : {}),
      ...(snapshot.rune?.blueOpportunities !== undefined ? { blueOpportunities: Math.max(0, safeInt(snapshot.rune.blueOpportunities)) } : {}),
    },
    customUiGraphics: (snapshot.customUiGraphics ?? []).map((g) => ({
      ...g,
      name: safeUint32(g.name),
      type: safeInt(g.type),
      layer: safeInt(g.layer),
      color: safeInt(g.color),
      width: safeInt(g.width),
      x: safeInt(g.x),
      y: safeInt(g.y),
      endX: safeInt(g.endX),
      endY: safeInt(g.endY),
      radius: safeInt(g.radius),
      startAngle: safeInt(g.startAngle),
      endAngle: safeInt(g.endAngle),
      fontSize: safeInt(g.fontSize),
      text: typeof g.text === 'string' ? g.text : '',
    })),
  };
}

/**
 * Computes the exact 16-bit RoboMaster VT13 / 0x0304 keyboard bitmask from a pressed-key record,
 * preserving KeyF -> bit 9 (`0x0200`).
 */
export function computeVt13KeyBitmaskFromRecord(
  pressedKeys: Readonly<Record<string, boolean>> | undefined,
): number {
  if (!pressedKeys) return 0;
  let mask = 0;
  for (const [code, pressed] of Object.entries(pressedKeys)) {
    if (!pressed) continue;
    const bit = VT13_KEY_BITMASK_MAP[code] ?? VT13_SHORT_KEY_ALIASES[code];
    if (bit !== undefined) mask |= bit;
  }
  return mask & 0xffff;
}

/**
 * Maps UI `Vt13ControlState` plus live viewport mouse/keyboard capture state 1:1
 * onto C# `SimMaster.Engine.Protocol.McuVt13Payload`.
 */
export function mapVt13ControlStateToPayload(
  vt: Vt13ControlState,
  mouse?: Vt13MouseInputOverride,
): McuVt13Payload {
  const mode = vt.modeSwitch === 'C' ? 0 : vt.modeSwitch === 'N' ? 1 : 2;
  const recordKeys = computeVt13KeyBitmaskFromRecord(vt.pressedKeys);
  const combinedKeys = (recordKeys | ((mouse?.keysMask ?? 0) & 0xffff)) & 0xffff;
  return {
    mode,
    leftX: clampUnitAxis(vt.leftX),
    leftY: clampUnitAxis(vt.leftY),
    rightX: clampUnitAxis(vt.rightX),
    rightY: clampUnitAxis(vt.rightY),
    wheel: clampUnitAxis(vt.wheel),
    pause: Boolean(vt.pause),
    fn1: Boolean(vt.fn1),
    fn2: Boolean(vt.fn2),
    trigger: Boolean(vt.trigger),
    mouseX: clampInt16(mouse?.mouseX),
    mouseY: clampInt16(mouse?.mouseY),
    mouseZ: clampInt16(mouse?.mouseZ),
    mouseLeft: Boolean(mouse?.mouseLeft),
    mouseRight: Boolean(mouse?.mouseRight),
    mouseMiddle: Boolean(mouse?.mouseMiddle),
    keys: combinedKeys,
    disconnected: !vt.power,
  };
}

/** Converts frontend `RenderPropState` to backend `SimPropSyncPayload` for native HIL physics. */
export function renderPropStateToSimPropSync(props: RenderPropState): SimPropSyncPayload {
  const toCoreAngles = (
    turnDeg: number | undefined,
    joints: RenderPropState['redCoreJoints'],
  ): number[] | undefined => {
    if (turnDeg === undefined && !joints) return undefined;
    return [
      turnDeg ?? 0,
      joints?.shoulder ?? 0,
      joints?.elbow ?? 0,
      joints?.wrist ?? 0,
      joints?.yaw ?? 0,
      joints?.spin ?? 0,
    ];
  };
  const toCoreTracks = (joints: RenderPropState['redCoreJoints']): number[] | undefined => {
    if (!joints) return undefined;
    return [joints.lift ?? 0, joints.pitch ?? 0, joints.roll ?? 0];
  };
  return {
    redBaseOpening: props.redBaseOpening,
    blueBaseOpening: props.blueBaseOpening,
    redBaseCrownOffsetMm: props.redBaseCrownOffsetMm ?? 0,
    blueBaseCrownOffsetMm: props.blueBaseCrownOffsetMm ?? 0,
    redOutpostAngleRad: props.redOutpostAngleRad,
    blueOutpostAngleRad: props.blueOutpostAngleRad,
    powerRuneAngleRad: props.powerRuneAngleRad,
    stationDoorOpenRed: props.stationDoorOpenRed,
    stationDoorOpenBlue: props.stationDoorOpenBlue,
    redCoreJointDegrees: toCoreAngles(props.redCoreTurnDeg, props.redCoreJoints) ?? null,
    blueCoreJointDegrees: toCoreAngles(props.blueCoreTurnDeg, props.blueCoreJoints) ?? null,
    redCoreTracks: toCoreTracks(props.redCoreJoints) ?? null,
    blueCoreTracks: toCoreTracks(props.blueCoreJoints) ?? null,
  };
}

const PROP_SYNC_MIN_INTERVAL_MS = 50; // 20 Hz max
const REFEREE_SYNC_MIN_INTERVAL_MS = 100; // 10 Hz max
const HANDOFF_DETECT_TIMEOUT_MS = 6000;
const DEFAULT_MCU_SUPPLY_VOLTAGE_V = 25.2;
const DEFAULT_MCU_BATTERY_RESISTANCE_MOHM = 40;

type ExtendedDesktopBridge = {
  notifyRendererReady?: () => void;
  getEngineEndpoint?: () => Promise<{ port?: number; ready?: boolean; running?: boolean }>;
  onEngineEndpoint?: (cb: (ep: { port?: number; ready?: boolean; running?: boolean }) => void) => () => void;
  getUpdateState?: () => Promise<DesktopUpdateState | null>;
  checkForUpdates?: () => Promise<DesktopUpdateState | null>;
  downloadAndInstallUpdate?: () => Promise<{ ok: boolean; error?: string; state?: DesktopUpdateState }>;
  openManualDownload?: (url?: string) => Promise<{ ok: boolean; url?: string }>;
  onUpdateState?: (cb: (state: DesktopUpdateState) => void) => () => void;
};

const ELECTRON_BOOT_RETRY_DELAYS_MS = [250, 500, 1000, 1500, 2000, 2500] as const;
const ELECTRON_SLOW_POLL_DELAY_MS = 2000;
const ELECTRON_SLOW_POLL_MAX_ATTEMPTS = 30;
const ELECTRON_READY_CONNECT_TIMEOUT_MS = 2000;
const ELECTRON_BOOT_FAST_PROBE_TIMEOUT_MS = 600;
const WAKEUP_RETRY_DELAYS_MS = [1200, 1400, 1600, 1600] as const;

function resolveComparableWebVersion(appVersionOverride?: string): string {
  const candidate = (appVersionOverride ?? APP_BUILD_VERSION).trim();
  if (/^v?\d+\.\d+/i.test(candidate)) {
    return candidate;
  }
  return FALLBACK_PACKAGE_VERSION;
}

function defaultTriggerProtocolUri(uri: string): void {
  if (typeof document === 'undefined' || !document.body) return;
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/jsdom/i.test(ua)) return;
  const anchor = document.createElement('a');
  anchor.href = uri;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
}

export interface LocalEngineBridgeOptions {
  localEngine: LocalEngineClient;
  shell?: PlatformShellAdapter;
  waitForInitialViewport?: () => Promise<void>;
  onDeepLinkJoinCode?: (roomCode: string) => void;
  /** Invoked when pure Web parks into Desktop to shut down active multiplayer, lobby discovery & solo simulation. */
  onParkWebSession?: () => void;
  /** Optional resolver for the active robot's configured starting formation spawn pose. */
  resolveSpawnPose?: (robotId: number) => { position: Vec3Tuple; yawRad: number } | null;
  /** Optional version override for testing low-version detection. */
  appVersion?: string;
  /** Optional handoff detection timeout override (defaults to 6000ms). */
  handoffTimeoutMs?: number;
  /** Optional custom protocol launcher hook for deterministic testing. */
  triggerProtocolUri?: (uri: string) => void;
}

export interface NormalizedCameraLiveSettings {
  width: number;
  height: number;
  frameRate: number;
  exposureMs: number;
  gainDb: number;
  autoExposure: boolean;
  exposureEv: number;
  streaming: boolean;
  revision: number;
}

/**
 * Normalizes authoritative device-side GenICam / UVC live camera settings
 * received from `SimMaster.Engine` for one-way sync into Three.js industrial camera imaging & capture.
 */
export function normalizeCameraLiveSettings(
  live: CameraLiveSettings,
): NormalizedCameraLiveSettings {
  const rawW = Number.isFinite(live.width) && live.width > 0 ? Math.round(live.width) : 640;
  const rawH = Number.isFinite(live.height) && live.height > 0 ? Math.round(live.height) : 480;
  const width = Math.max(64, Math.min(1920, rawW)) & ~1;
  const height = Math.max(64, Math.min(1920, rawH)) & ~1;
  const rawFps = Number.isFinite(live.frameRate) && live.frameRate > 0 ? live.frameRate : 30;
  const frameRate = Math.max(10, Math.min(120, Math.round(rawFps)));
  const rawExposureMs =
    Number.isFinite(live.exposureUs) && live.exposureUs > 0 ? live.exposureUs / 1000 : 2.0;
  const exposureMs = Number(Math.max(0.01, Math.min(1000, rawExposureMs)).toFixed(3));
  const rawGainDb = Number.isFinite(live.gainDb) ? live.gainDb : 0;
  const gainDb = Number(Math.max(0, Math.min(48, rawGainDb)).toFixed(2));
  const autoExposure = Boolean(live.autoExposure);
  const exposureEv = Number((Math.log2(exposureMs / 16.0) + gainDb / 6.0206).toFixed(3));
  const revision = Number.isFinite(live.revision) ? Math.max(0, Math.trunc(live.revision)) : 0;
  return {
    width,
    height,
    frameRate,
    exposureMs,
    gainDb,
    autoExposure,
    exposureEv,
    streaming: Boolean(live.streaming),
    revision,
  };
}

/**
 * Coordinates LocalEngineClient lifecycle, Electron desktop shell GPU/deep-link/SHM bindings,
 * native render toggle, MCU/sensor commands, and diagnostic log bundling.
 */
export class LocalEngineBridge {
  private readonly localEngine: LocalEngineClient;
  private readonly shell: PlatformShellAdapter;
  private readonly waitForInitialViewport?: () => Promise<void>;
  private readonly onDeepLinkJoinCode?: (roomCode: string) => void;
  private readonly onParkWebSession?: () => void;
  private readonly resolveSpawnPoseFn?: (robotId: number) => { position: Vec3Tuple; yawRad: number } | null;
  private readonly appVersionOverride?: string;
  private readonly handoffTimeoutMs: number;
  private readonly triggerProtocolUriFn: (uri: string) => void;
  private cleanupFns: Array<() => void> = [];
  private activeEnsureCancels = new Set<() => void>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private handoffTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private knownReadyEnginePort: number | null = null;
  private pendingReadyEndpointPort: number | null = null;
  private pendingReadyDrainScheduled = false;
  private reconnectAfterDisconnectScheduled = false;
  private electronProbeCompletedOnce = false;
  private parkedAudioByHandoff = false;
  private gpuInfoSynced = false;
  private bootElectronGpuPref: GpuPreference | null = null;
  private bootElectronAdapterId: string | null = null;
  private appliedElectronGpuPref: GpuPreference | null = null;
  private appliedElectronAdapterId: string | null = null;
  private wasEngineConnected = false;
  private engineConnectionSeq = 0;
  private wslListFetchedForConnection = false;
  private wslListResolvedForConnection = false;
  private autoMountedVisionLidarKey: string | null = null;
  private autoMountedSerialKey: string | null = null;
  private activeHilKey: string | null = null;
  private hilSyncSeq = 0;
  private hilStartPending = false;
  private scopeSubscribed = false;
  private mcuSupplyVoltageV = DEFAULT_MCU_SUPPLY_VOLTAGE_V;
  private mcuBatteryResistanceMilliOhm = DEFAULT_MCU_BATTERY_RESISTANCE_MOHM;
  private mcuWheelFriction: number | null = null;
  private mcuChassisUnlimitedPower = DEFAULT_ROBOT_PARAMETERS.chassisUnlimitedPower;
  private mcuSuperCapEnabled = DEFAULT_ROBOT_PARAMETERS.superCapEnabled;
  private mcuMuzzleSpeedRangeMps = DEFAULT_ROBOT_PARAMETERS.projectileSpeedRangeMps;
  private mcuBallisticDispersionDistM = DEFAULT_ROBOT_PARAMETERS.dispersionDistanceM;
  private mcuConfigDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPropSyncMs = 0;
  private lastRemotePosesSyncMs = 0;
  private lastRefereeSyncMs = 0;
  private lastSyncedRefereeStage: number | null = null;
  private lastSyncedRefereeResetSeq: number | null = null;
  private openedShmKey: string | null = null;
  private lastNonNativeRenderBackendId: RenderBackendId | null = null;
  private renderSwitchEpoch = 0;
  private renderAbortController: AbortController | null = null;
  private renderSwitchInFlight = false;
  private intentionalRenderStop = false;
  private pendingRenderStopPromise: Promise<void> | null = null;
  private manualUpdateCheckInFlight = false;
  private lastAppliedCameraLiveRevision = 0;
  private lastAppliedCameraLiveSignature = '';
  private sensorConfigSeq: Record<SensorPeripheralKey, number> = {
    serial: 0,
    camera: 0,
    mid360: 0,
  };
  private bound = false;
  private disposed = false;

  constructor(options: LocalEngineBridgeOptions) {
    this.localEngine = options.localEngine;
    this.shell = options.shell ?? platformShellAdapter;
    this.waitForInitialViewport = options.waitForInitialViewport;
    this.onDeepLinkJoinCode = options.onDeepLinkJoinCode;
    this.onParkWebSession = options.onParkWebSession;
    this.resolveSpawnPoseFn = options.resolveSpawnPose;
    this.appVersionOverride = options.appVersion;
    this.handoffTimeoutMs = options.handoffTimeoutMs ?? HANDOFF_DETECT_TIMEOUT_MS;
    this.triggerProtocolUriFn = options.triggerProtocolUri ?? defaultTriggerProtocolUri;
  }

  async initLoggerEnvironment(appVersion: string): Promise<void> {
    const store = useAppStore.getState();
    await offlineLogger.init().catch(() => {});
    const persistedLevel = offlineLogger.getLevel();
    if (store.logLevel !== persistedLevel) {
      useAppStore.setState({ logLevel: persistedLevel });
    }
    offlineLogger.updateEnvironment({
      appVersion,
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
      platform: this.shell.getPlatformLabel(),
      isSecureContext: this.shell.isSecureContext(),
      renderBackend: store.activeRenderBackendId,
      gpuName: 'Detecting...',
      sessionMode: 'web-local',
      webrtcPath: 'idle',
      cachedBundlesCount: 0,
    });
    const MATCH_STAGE_NAMES: Readonly<Record<number, string>> = {
      0: 'NotStarted',
      1: 'Preparation',
      2: 'SelfCheck',
      3: 'Countdown5s',
      4: 'InProgress',
      5: 'Settlement',
      6: 'Paused',
    };
    offlineLogger.setRuntimeStateProvider(() => {
      const s = useAppStore.getState();
      const snap = s.matchSnapshot;
      return {
        screen: s.screen,
        arenaId: s.arenaId,
        venueId: s.venueId,
        selectedProfileId: s.selectedProfileId,
        selectedTeam: s.selectedTeam,
        selectedRobotId: s.selectedRobotId,
        controlSource: s.controlSource,
        cameraMode: s.cameraMode,
        activeRenderBackendId: s.activeRenderBackendId,
        renderPreset: s.renderQuality.preset,
        matchStage: snap ? (MATCH_STAGE_NAMES[snap.stage] ?? String(snap.stage)) : null,
        matchTimeRemainingSec: snap ? snap.phaseRemainingSeconds : null,
        room: s.currentRoom
          ? {
              roomCode: s.currentRoom.roomCode,
              roomName: s.currentRoom.roomName,
              format: s.currentRoom.format,
              memberCount: s.roomMembers.length || s.currentRoom.memberCount,
              maxMembers: s.currentRoom.maxMembers,
              hasPassword: s.currentRoom.hasPassword,
              source: s.currentRoom.source,
            }
          : null,
        localEngineConnected: s.capabilities.localEngineConnected,
        isElectronShell: s.capabilities.isElectronShell,
        mcuPhase: s.mcuRuntime.phase,
        sensorsEnabled: s.sensorsStatus.enabled,
        physicsError: s.physicsError,
      };
    });
    offlineLogger.installGlobalErrorHooks();
    offlineLogger.info('BOOT', 'SimMaster runtime starting');
  }

  bind(): void {
    if (this.bound) return;
    this.bound = true;
    this.disposed = false;
    if (typeof this.localEngine.sendRequest === 'function') {
      setDefaultRenderEngineTransport(this.localEngine);
    }

    const store = useAppStore.getState();
    store.registerCommands({
      launchLocalEngine: () => this.launchLocalEngine(),
      wakeupLocalEngine: () => this.wakeupLocalEngine(),
      reclaimFromDesktop: () => this.reclaimFromDesktop(),
      cancelDesktopHandoff: () => this.cancelDesktopHandoff(),
      checkDesktopUpdates: () => this.checkDesktopUpdates(),
      downloadAndInstallDesktopUpdate: () => this.downloadAndInstallDesktopUpdate(),
      openDesktopManualDownload: (url) => this.openManualDownload(url),
      restartDesktopForGpuChange: () => this.restartDesktopForGpuChange(),
    });

    // 1. Desktop shell capability detection, GPU list enumeration, updater & deep links
    if (this.shell.isElectron()) {
      store.setCapabilities({
        ...DEFAULT_WEB_CAPABILITIES,
        ...store.capabilities,
        isElectronShell: true,
        hasWebGpu: this.shell.hasWebGpu(),
        isSecureContext: this.shell.isSecureContext(),
      });

      const unsubDeepLink = this.shell.subscribeDeepLinks((dl) => {
        const rawUrl = dl.url ?? (dl as unknown as { raw?: string }).raw ?? '';
        offlineLogger.info('DESKTOP', `Deep link received: ${rawUrl}`);
        const rawCode = dl.params?.code ?? (dl as unknown as { code?: string | null }).code ?? '';
        const normalizedCode = rawCode.trim().toUpperCase();
        if (dl.action === 'join' && normalizedCode) {
          useAppStore.getState().requestMultiplayerEntry();
          this.onDeepLinkJoinCode?.(normalizedCode);
        }
      });
      if (unsubDeepLink) this.cleanupFns.push(unsubDeepLink);

      const rawBridge = this.shell.getBridge() as ExtendedDesktopBridge | undefined;
      if (rawBridge?.onUpdateState) {
        const unsubUpdate = rawBridge.onUpdateState((nextState) => {
          if (this.disposed || !nextState) return;
          this.applyDesktopUpdateStateFromShell(nextState);
        });
        this.cleanupFns.push(unsubUpdate);
      }
      if (rawBridge?.getUpdateState) {
        void rawBridge
          .getUpdateState()
          .then((initialState) => {
            if (this.disposed || !initialState) return;
            this.applyDesktopUpdateStateFromShell(initialState);
          })
          .catch(() => {});
      }
      if (rawBridge?.onEngineEndpoint) {
        const unsubEndpoint = rawBridge.onEngineEndpoint((ep) => {
          if (this.disposed) return;
          if (typeof ep?.port === 'number' && ep.port > 0 && ep.ready) {
            this.knownReadyEnginePort = ep.port;
            if (this.localEngine.isConnected()) return;
            if (this.isEngineConnectedOrConnecting()) {
              // Preserve ready notification while an in-flight probe/connect settles.
              this.pendingReadyEndpointPort = ep.port;
              return;
            }
            this.pendingReadyEndpointPort = null;
            this.clearRetryTimer();
            void this.connectToReadyEnginePort(ep.port);
          }
        });
        this.cleanupFns.push(unsubEndpoint);
      }
      // Flush any cold-start deep links, handoffs, and update state only AFTER listeners are registered.
      rawBridge?.notifyRendererReady?.();
    }

    void this.shell.queryGpuInfo().then((gpuInfo) => {
      if (this.disposed) return;
      const s = useAppStore.getState();
      s.setAvailableGpus(gpuInfo.adapters);
      const syncedPref = gpuInfo.currentPreference ?? s.renderQuality.gpuPreference;
      const syncedAdapter =
        gpuInfo.selectedAdapterId !== undefined
          ? gpuInfo.selectedAdapterId
          : s.renderQuality.selectedAdapterId;
      // Record persisted Electron GPU settings BEFORE patching store so hydration never triggers a restart notice.
      this.bootElectronGpuPref = syncedPref;
      this.bootElectronAdapterId = syncedAdapter;
      this.appliedElectronGpuPref = syncedPref;
      this.appliedElectronAdapterId = syncedAdapter;
      this.gpuInfoSynced = true;
      if (gpuInfo.currentPreference || gpuInfo.selectedAdapterId !== undefined) {
        s.patchRenderQuality({
          ...(gpuInfo.currentPreference ? { gpuPreference: gpuInfo.currentPreference } : {}),
          ...(gpuInfo.selectedAdapterId !== undefined
            ? { selectedAdapterId: gpuInfo.selectedAdapterId }
            : {}),
        });
      }
    });

    // 2. LocalEngineClient welcome & disconnect lifecycle
    const unsubEngine = this.localEngine.subscribe((snap) => {
      const s = useAppStore.getState();
      if (snap.status === 'connected') {
        this.clearRetryTimer();
        this.pendingReadyEndpointPort = null;
        if (typeof snap.connectedPort === 'number' && snap.connectedPort > 0) {
          this.knownReadyEnginePort = snap.connectedPort;
        }
        if (!this.wasEngineConnected) {
          this.wasEngineConnected = true;
          this.engineConnectionSeq += 1;
          this.wslListResolvedForConnection = false;
          this.autoMountedVisionLidarKey = null;
          this.autoMountedSerialKey = null;
          const mergedCaps: EngineCapabilities = {
            ...snap.capabilities,
            isElectronShell: this.shell.isElectron() || snap.capabilities.isElectronShell,
            hasWebGpu: this.shell.hasWebGpu(),
            isSecureContext: this.shell.isSecureContext(),
          };
          s.applyEngineWelcome({
            protocolVersion: 1,
            engineVersion: snap.engineVersion ?? '0.13.0',
            enginePid: snap.enginePid ?? 0,
            osPlatform: snap.osPlatform ?? 'windows',
            ...(snap.systemUserName ? { systemUserName: snap.systemUserName } : {}),
            capabilities: mergedCaps,
            lease: snap.lease,
            gpus: snap.gpus.length > 0 ? snap.gpus : s.availableGpus,
            render: snap.render ?? {
              available: false,
              running: false,
              shmName: '',
              width: 0,
              height: 0,
              backendName: 'Render',
              activeGpu: '',
            },
            sensors: snap.sensors ?? s.sensorsStatus,
            mcuBoards: snap.mcuBoards,
          });
          if (snap.sensors) {
            this.syncCameraLiveSettingsFromEngine(snap.sensors);
          }
          if (mergedCaps.canUseNativeRender && snap.lease.isSelfActiveController && this.shell.hasRenderShmBridge()) {
            void this.restoreNativeRender(snap.render);
          }
          offlineLogger.updateEnvironment({ sessionMode: 'local-engine' });
          this.syncLogPolicyToEngine();
          if (!this.shell.isElectron() && !mergedCaps.isElectronShell) {
            this.evaluateWebDesktopVersion(snap.engineVersion ?? '0.13.0');
            if (useAppStore.getState().desktopHandoffState.status === 'requesting') {
              this.parkWebSessionForDesktop();
            }
          }
          if (!this.wslListFetchedForConnection) {
            this.wslListFetchedForConnection = true;
            void this.refreshWslDistros();
          }
          this.reconcileMcuHilLifecycle();
          this.reconcileSavedPeripheralsAutoMount();
        } else if (
          snap.lease.leaseEpoch !== s.lease.leaseEpoch ||
          snap.lease.activeControllerClientId !== s.lease.activeControllerClientId ||
          snap.lease.isSelfActiveController !== s.lease.isSelfActiveController ||
          snap.lease.connectedClientsCount !== s.lease.connectedClientsCount
        ) {
          s.setLease(snap.lease);
        }
      } else if (snap.status === 'disconnected') {
        const wasPreviouslyConnected = this.wasEngineConnected;
        this.wasEngineConnected = false;
        this.scopeSubscribed = false;
        this.wslListFetchedForConnection = false;
        this.wslListResolvedForConnection = false;
        this.autoMountedVisionLidarKey = null;
        this.autoMountedSerialKey = null;
        this.hilSyncSeq++;
        this.hilStartPending = false;
        this.activeHilKey = null;
        this.clearMcuConfigDebounceTimer();
        this.lastPropSyncMs = 0;
        this.lastRemotePosesSyncMs = 0;
        this.lastRefereeSyncMs = 0;
        this.lastSyncedRefereeStage = null;
        this.lastSyncedRefereeResetSeq = null;
        this.openedShmKey = null;
        this.lastAppliedCameraLiveRevision = 0;
        this.lastAppliedCameraLiveSignature = '';
        if (s.capabilities.localEngineConnected) {
          s.clearLocalEngineConnection();
          offlineLogger.updateEnvironment({ sessionMode: 'web-local' });
        }
        if (!this.disposed && this.shell.isElectron()) {
          if (this.pendingReadyEndpointPort !== null) {
            this.schedulePendingReadyEndpointDrain();
          } else if (wasPreviouslyConnected) {
            this.scheduleElectronReconnectAfterDisconnect();
          }
        }
      }
    });
    this.cleanupFns.push(unsubEngine);

    // 3. Engine state pushes (MCU telemetry, sensors, Electron SHM surface)
    const unsubPush = this.localEngine.onStatePush((push) => {
      const s = useAppStore.getState();
      if (push.systemUserName) s.setDesktopSystemUsername(push.systemUserName);
      if (push.mcuBoards) s.setMcuBoards(push.mcuBoards);
      if (push.sensors) {
        s.setSensorsStatus(push.sensors);
        this.syncCameraLiveSettingsFromEngine(push.sensors);
      }
      if (push.render) {
        s.setRenderStatus(push.render);
        if (
          !this.renderSwitchInFlight &&
          s.activeRenderBackendId === 'render-shm' &&
          push.render.running &&
          push.render.shmName &&
          this.shell.hasRenderShmBridge()
        ) {
          const w = push.render.width || 1280;
          const h = push.render.height || 720;
          const nextKey = `${push.render.shmName}|${w}|${h}`;
          if (nextKey !== this.openedShmKey) {
            this.openedShmKey = nextKey;
            void this.shell
              .openRenderShm(push.render.shmName, w, h)
              .then((res) => {
                if (res && !res.ok && this.openedShmKey === nextKey) {
                  this.openedShmKey = null;
                }
              })
              .catch(() => {
                if (this.openedShmKey === nextKey) this.openedShmKey = null;
              });
          }
        } else if (!push.render.running) {
          this.openedShmKey = null;
          if (
            !this.intentionalRenderStop &&
            !this.renderSwitchInFlight &&
            s.activeRenderBackendId === 'render-shm'
          ) {
            if (this.shell.isElectron()) {
              void this.shell.closeRenderShm();
            }
            const fallbackBackend: RenderBackendId =
              this.lastNonNativeRenderBackendId ??
              (s.capabilities.hasWebGpu ? 'three-webgpu' : 'three-webgl2');
            s.setActiveRenderBackendId(fallbackBackend);
            s.pushToast('error', '光追渲染器异常退出，已切回浏览器 GPU 渲染', 4800, 'render:native-status');
          }
        }
      }
    });
    this.cleanupFns.push(unsubPush);

    // 4. Live MCU HIL status notifications
    const unsubHilStatus = this.localEngine.onMcuHilStatus((status) => {
      // An earlier stop may arrive while the same seat is starting again. Only the
      // matching start request can settle that transition.
      if (this.hilStartPending && status.phase !== 'starting') return;
      this.applyMcuHilStatusToRuntime(status);
    });
    this.cleanupFns.push(unsubHilStatus);

    // 5. Subscribe to store controlSource / robot / profile / arena / connection / referee state
    const unsubStore = useAppStore.subscribe((state, prevState) => {
      if (this.disposed) return;
      const hilInputsChanged =
        state.controlSource !== prevState.controlSource ||
        state.screen !== prevState.screen ||
        state.selectedTeam !== prevState.selectedTeam ||
        state.selectedRobotId !== prevState.selectedRobotId ||
        state.selectedProfileId !== prevState.selectedProfileId ||
        state.arenaId !== prevState.arenaId ||
        state.capabilities.localEngineConnected !== prevState.capabilities.localEngineConnected ||
        state.mcuBackend !== prevState.mcuBackend ||
        (state.mcuRuntime.phase === 'starting' && !state.mcuRuntime.backend &&
          selectSessionMcuBackend(state) !== selectSessionMcuBackend(prevState)) ||
        state.capabilities.availableMcuBackends.length !== prevState.capabilities.availableMcuBackends.length ||
        state.lease.isSelfActiveController !== prevState.lease.isSelfActiveController;

      if (hilInputsChanged) {
        this.reconcileMcuHilLifecycle();
      }

      if (!hilInputsChanged && state.openOverlays.oscilloscope !== prevState.openOverlays.oscilloscope) {
        this.syncScopeSubscription();
      }

      const sensorsAutoMountInputsChanged =
        hilInputsChanged ||
        state.capabilities.canBridgeWslSensors !== prevState.capabilities.canBridgeWslSensors ||
        state.mcuRuntime.phase !== prevState.mcuRuntime.phase;
      if (sensorsAutoMountInputsChanged) {
        this.reconcileSavedPeripheralsAutoMount();
      }

      if (
        this.isMcuHilActive() &&
        state.matchSnapshot &&
        state.matchSnapshot !== prevState.matchSnapshot
      ) {
        const forceSync =
          state.matchSnapshot.stage !== this.lastSyncedRefereeStage ||
          state.matchSnapshot.resetSequence !== this.lastSyncedRefereeResetSeq;
        this.syncRefereeSnapshot(state.matchSnapshot, forceSync);
      }
    });
    this.cleanupFns.push(unsubStore);
  }

  isMcuHilActive(): boolean {
    return this.activeHilKey !== null && this.localEngine.isConnected();
  }

  getMcuSupplyVoltage(): number {
    return this.mcuSupplyVoltageV;
  }

  getMcuBatteryResistanceMilliOhm(): number {
    return this.mcuBatteryResistanceMilliOhm;
  }

  setMcuSupplyVoltage(voltageV: number, options?: { debounceMs?: number }): void {
    this.setMcuElectricalConfig({ supplyVoltageV: voltageV }, options);
  }

  setMcuElectricalConfig(
    patch: {
      supplyVoltageV?: number;
      batteryResistanceMilliOhm?: number;
      wheelFriction?: number;
      chassisUnlimitedPower?: boolean;
      superCapEnabled?: boolean;
      muzzleSpeedRangeMps?: number;
      ballisticDispersionDistM?: number;
    },
    options?: { debounceMs?: number },
  ): void {
    let changed = false;
    if (patch.supplyVoltageV !== undefined && Number.isFinite(patch.supplyVoltageV)) {
      const clamped = Math.max(18, Math.min(26, Math.round(patch.supplyVoltageV * 10) / 10));
      if (clamped !== this.mcuSupplyVoltageV) {
        this.mcuSupplyVoltageV = clamped;
        changed = true;
      }
    }
    if (
      patch.batteryResistanceMilliOhm !== undefined &&
      Number.isFinite(patch.batteryResistanceMilliOhm)
    ) {
      const clamped = Math.max(0, Math.min(100, Math.round(patch.batteryResistanceMilliOhm)));
      if (clamped !== this.mcuBatteryResistanceMilliOhm) {
        this.mcuBatteryResistanceMilliOhm = clamped;
        changed = true;
      }
    }
    if (patch.wheelFriction !== undefined && Number.isFinite(patch.wheelFriction)) {
      const clamped = Math.max(0.01, Math.min(3.0, Math.round(patch.wheelFriction * 100) / 100));
      if (clamped !== this.mcuWheelFriction) {
        this.mcuWheelFriction = clamped;
        changed = true;
      }
    }
    if (
      patch.chassisUnlimitedPower !== undefined &&
      patch.chassisUnlimitedPower !== this.mcuChassisUnlimitedPower
    ) {
      this.mcuChassisUnlimitedPower = Boolean(patch.chassisUnlimitedPower);
      changed = true;
    }
    if (
      patch.superCapEnabled !== undefined &&
      patch.superCapEnabled !== this.mcuSuperCapEnabled
    ) {
      this.mcuSuperCapEnabled = Boolean(patch.superCapEnabled);
      changed = true;
    }
    if (
      patch.muzzleSpeedRangeMps !== undefined &&
      Number.isFinite(patch.muzzleSpeedRangeMps)
    ) {
      const clamped = Math.max(0, Math.min(5, Math.round(patch.muzzleSpeedRangeMps * 10) / 10));
      if (clamped !== this.mcuMuzzleSpeedRangeMps) {
        this.mcuMuzzleSpeedRangeMps = clamped;
        changed = true;
      }
    }
    if (
      patch.ballisticDispersionDistM !== undefined &&
      Number.isFinite(patch.ballisticDispersionDistM)
    ) {
      const clamped = Math.max(0, Math.min(20, Math.round(patch.ballisticDispersionDistM)));
      if (clamped !== this.mcuBallisticDispersionDistM) {
        this.mcuBallisticDispersionDistM = clamped;
        changed = true;
      }
    }
    if (!changed || this.disposed || !this.isMcuHilActive()) return;
    if (!useAppStore.getState().lease.isSelfActiveController) return;

    const delayMs = options?.debounceMs ?? 0;
    this.clearMcuConfigDebounceTimer();
    const applyNow = () => {
      this.mcuConfigDebounceTimer = null;
      if (this.disposed || !this.isMcuHilActive()) return;
      if (!useAppStore.getState().lease.isSelfActiveController) return;
      this.localEngine.sendMcuUpdateConfig({
        supplyVoltage: this.mcuSupplyVoltageV,
        batteryResistanceMilliOhm: this.mcuBatteryResistanceMilliOhm,
        ...(this.mcuWheelFriction !== null ? { wheelFriction: this.mcuWheelFriction } : {}),
        chassisUnlimitedPower: this.mcuChassisUnlimitedPower,
        superCapEnabled: this.mcuSuperCapEnabled,
        muzzleSpeedRangeMps: this.mcuMuzzleSpeedRangeMps,
        ballisticDispersionDistM: this.mcuBallisticDispersionDistM,
      });
    };
    if (delayMs <= 0) {
      applyNow();
    } else {
      this.mcuConfigDebounceTimer = setTimeout(applyNow, delayMs);
    }
  }

  private clearMcuConfigDebounceTimer(): void {
    if (this.mcuConfigDebounceTimer !== null) {
      clearTimeout(this.mcuConfigDebounceTimer);
      this.mcuConfigDebounceTimer = null;
    }
  }

  private clearCachedMcuHilPose(): void {
    (this.localEngine as { clearLatestMcuHilPose?: () => void }).clearLatestMcuHilPose?.();
  }

  private applyMcuHilStatusToRuntime(status: McuHilStatusPayload | null | undefined): void {
    if (!status || this.disposed) return;
    const st = useAppStore.getState();
    if (this.activeHilKey && this.activeHilKey !== `${status.arenaId}|${status.profileId}|${status.robotId}|${status.backend}`) return;
    if (!st.lease.isSelfActiveController &&
        (st.controlSource !== 'mcu' || st.screen !== 'arena' || status.robotId !== st.selectedRobotId ||
          status.profileId !== st.selectedProfileId || status.arenaId !== st.arenaId)) return;
    if (Array.isArray(status.boards)) {
      st.setMcuBoards(status.boards);
    }
    // A cold start and a firmware restart both broadcast running=false before the first pose.
    if (status.phase === 'starting') {
      st.setMcuRuntime({
        backend: status.backend ?? undefined, phase: 'starting', rtf: 0, loadPct: -1, systemCpuPct: -1, error: null,
      });
      st.clearOscilloscopeSamples();
      return;
    }
    const rawLoad =
      typeof status.cpuLoadPct === 'number' && Number.isFinite(status.cpuLoadPct)
        ? status.cpuLoadPct
        : typeof status.loadPct === 'number' && Number.isFinite(status.loadPct)
          ? status.loadPct
          : undefined;
    const rawSystemCpu =
      typeof status.systemCpuPct === 'number' && Number.isFinite(status.systemCpuPct)
        ? status.systemCpuPct
        : undefined;

    if (status.running) {
      if (st.controlSource !== 'mcu' || st.screen !== 'arena') return;
      const rtf = Number.isFinite(status.localRobotTimeScale)
        ? Math.max(0, status.localRobotTimeScale)
        : 0;
      st.setMcuRuntime({
        backend: status.backend ?? undefined,
        phase: 'running',
        rtf,
        loadPct: rawLoad ?? st.mcuRuntime.loadPct,
        systemCpuPct: rawSystemCpu ?? st.mcuRuntime.systemCpuPct,
        error: null,
      });
      return;
    }

    this.activeHilKey = null;
    this.clearCachedMcuHilPose();
    if (status.error && status.error.trim().length > 0) {
      st.setMcuRuntime({
        phase: 'error',
        rtf: 0,
        loadPct: -1,
        ...(rawSystemCpu !== undefined ? { systemCpuPct: rawSystemCpu } : {}),
        error: status.error,
      });
    } else {
      st.resetMcuRuntime('idle');
    }
  }

  private dispatchMcuStartHil(desiredKey: string, backend: McuBackend): void {
    const s = useAppStore.getState();
    const seq = ++this.hilSyncSeq;
    this.hilStartPending = true;
    this.lastPropSyncMs = 0;
    this.lastRefereeSyncMs = 0;
    this.lastSyncedRefereeStage = null;
    this.lastSyncedRefereeResetSeq = null;

    this.clearCachedMcuHilPose();
    s.setMcuRuntime({
      phase: 'starting',
      rtf: 0,
      loadPct: -1,
      systemCpuPct: -1,
      error: null,
    });

    logUserAction('mcu.hil.start', {
      arenaId: s.arenaId,
      profileId: s.selectedProfileId,
      robotId: s.selectedRobotId,
    });
    offlineLogger.info(
      'MCU',
      `Starting MCU HIL: backend=${backend} arena=${s.arenaId} profile=${s.selectedProfileId} robotId=${s.selectedRobotId} voltage=${this.mcuSupplyVoltageV}V`,
    );
    const spawnPose = s.selectedRobotId > 0 ? this.resolveSpawnPoseFn?.(s.selectedRobotId) ?? null : null;
    void this.localEngine
      .mcuStartHil({
        backend,
        arenaId: s.arenaId,
        profileId: s.selectedProfileId,
        robotId: s.selectedRobotId,
        supplyVoltage: this.mcuSupplyVoltageV,
        batteryResistanceMilliOhm: this.mcuBatteryResistanceMilliOhm,
        ...(this.mcuWheelFriction !== null ? { wheelFriction: this.mcuWheelFriction } : {}),
        chassisUnlimitedPower: this.mcuChassisUnlimitedPower,
        superCapEnabled: this.mcuSuperCapEnabled,
        muzzleSpeedRangeMps: this.mcuMuzzleSpeedRangeMps,
        ballisticDispersionDistM: this.mcuBallisticDispersionDistM,
        ...(spawnPose ? { spawnPosition: spawnPose.position, spawnYawRad: spawnPose.yawRad } : {}),
        publishHz: 60,
      })
      .then((status) => {
        if (this.disposed || seq !== this.hilSyncSeq) return;
        this.hilStartPending = false;
        this.applyMcuHilStatusToRuntime(status);
        if (status?.running && useAppStore.getState().matchSnapshot) {
          this.syncRefereeSnapshot(useAppStore.getState().matchSnapshot!, true);
        } else if (status?.error) {
          offlineLogger.warn('MCU', `MCU HIL start reported error: ${status.error}`);
          useAppStore
            .getState()
            .pushToast(
              'warning',
              `单片机仿真启动异常：${localizeRuntimeError(status.error, '请检查固件与桌面端状态')}`,
              4500,
              'mcu:hil-status',
            );
        }
      })
      .catch((err) => {
        if (this.disposed || seq !== this.hilSyncSeq) return;
        this.hilStartPending = false;
        const msg = err instanceof Error ? err.message : String(err);
        offlineLogger.warn('MCU', `mcu.startHil failed: ${msg}`);
        if (this.activeHilKey === desiredKey) {
          this.activeHilKey = null;
        }
        useAppStore.getState().setMcuRuntime({
          phase: 'error',
          rtf: 0,
          loadPct: -1,
          error: msg,
        });
        useAppStore
          .getState()
          .pushToast(
            'error',
            `单片机仿真启动失败：${localizeRuntimeError(err, '请确认桌面端运行正常')}`,
            4800,
            'mcu:hil-status',
          );
      });
  }

  private syncScopeSubscription(): void {
    const s = useAppStore.getState();
    const subscribe = !this.disposed && s.screen === 'arena' && s.controlSource === 'mcu' &&
      s.selectedTeam !== 'spectator' && s.selectedRobotId > 0 && s.openOverlays.oscilloscope;
    if (subscribe === this.scopeSubscribed || !this.localEngine.isConnected()) return;
    if (this.localEngine.sendMcuScopeSubscription(subscribe)) this.scopeSubscribed = subscribe;
  }

  /**
   * Reconciles `mcu.startHil` / `mcu.stopHil` against the live store selection
   * (`screen`, `controlSource`, `arenaId`, `selectedProfileId`, `selectedRobotId`, `localEngineConnected`).
   */
  reconcileMcuHilLifecycle(): void {
    if (this.disposed) return;
    this.syncScopeSubscription();
    const s = useAppStore.getState();
    const backend = selectSessionMcuBackend(s);
    const canRunHil =
      s.screen === 'arena' &&
      s.controlSource === 'mcu' &&
      s.selectedTeam !== 'spectator' &&
      s.selectedRobotId > 0 &&
      s.capabilities.localEngineConnected &&
      s.capabilities.availableMcuBackends.includes(backend) &&
      s.lease.isSelfActiveController &&
      this.localEngine.isConnected();

    if (canRunHil) {
      const desiredKey = `${s.arenaId}|${s.selectedProfileId}|${s.selectedRobotId}|${backend}`;
      if (this.activeHilKey === desiredKey) return;

      // A viewer taking over the very same seat already has a live session.
      // Keep the running boards and scope timeline until an explicit new selection.
      const adopt = !this.activeHilKey && s.mcuRuntime.backend === backend &&
        (s.mcuRuntime.phase === 'running' || s.mcuRuntime.phase === 'starting');
      this.clearMcuConfigDebounceTimer();
      this.activeHilKey = desiredKey;
      if (!adopt) this.dispatchMcuStartHil(desiredKey, backend);
      return;
    }

    if (this.activeHilKey !== null) {
      this.clearMcuConfigDebounceTimer();
      this.activeHilKey = null;
      this.hilStartPending = false;
      const stopSeq = ++this.hilSyncSeq;
      this.lastPropSyncMs = 0;
      this.lastRefereeSyncMs = 0;
      this.lastSyncedRefereeStage = null;
      this.lastSyncedRefereeResetSeq = null;
      if (!s.lease.isSelfActiveController && s.capabilities.localEngineConnected &&
          s.screen === 'arena' && s.controlSource === 'mcu' && s.selectedRobotId > 0) return;
      this.clearCachedMcuHilPose();
      if (s.mcuRuntime.phase !== 'idle') {
        s.resetMcuRuntime('idle');
      }

      if (this.localEngine.isConnected() && s.lease.isSelfActiveController) {
        const reason =
          s.screen !== 'arena'
            ? 'left-arena'
            : s.controlSource !== 'mcu'
              ? 'switched-to-direct'
              : 'robot-unassigned';
        logUserAction('mcu.hil.stop', { reason });
        offlineLogger.info('MCU', `Stopping MCU HIL (${reason})`);
        void this.localEngine
          .mcuStopHil(reason)
          .then((status) => {
            if (!this.disposed && stopSeq === this.hilSyncSeq && status) {
              this.applyMcuHilStatusToRuntime(status);
            }
          })
          .catch(() => {});
      }
    }
  }

  /** Throttled fire-and-forget `sim.propSync` while MCU HIL is active. */
  syncPropState(props: RenderPropState | SimPropSyncPayload, force = false): boolean {
    if (!this.isMcuHilActive()) return false;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!force && now - this.lastPropSyncMs < PROP_SYNC_MIN_INTERVAL_MS) return false;
    this.lastPropSyncMs = now;
    const payload: SimPropSyncPayload =
      'redBaseHp' in props ? renderPropStateToSimPropSync(props) : props;
    return this.localEngine.sendPropSync(payload);
  }

  /** Throttled fire-and-forget `sim.refereeSync` while MCU HIL is active. */
  syncRefereeSnapshot(snapshot: MatchSnapshot, force = false): boolean {
    if (!this.isMcuHilActive()) return false;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!force && now - this.lastRefereeSyncMs < REFEREE_SYNC_MIN_INTERVAL_MS) return false;
    this.lastRefereeSyncMs = now;
    this.lastSyncedRefereeStage = snapshot.stage;
    this.lastSyncedRefereeResetSeq = snapshot.resetSequence;
    return this.localEngine.sendRefereeSync(sanitizeMatchSnapshotForRefereeSync(snapshot));
  }

  /** Throttled fire-and-forget `sim.remotePoses` while MCU HIL is active (remote obstacles + 0x020B sentry ally positions). */
  syncRemotePoses(robots: readonly RemoteRobotPosePayload[], force = false): boolean {
    if (!this.isMcuHilActive()) return false;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!force && now - this.lastRemotePosesSyncMs < PROP_SYNC_MIN_INTERVAL_MS) return false;
    this.lastRemotePosesSyncMs = now;
    return this.localEngine.sendRemotePoses({ robots: [...robots] });
  }

  /** Fetches available WSL2 distros from local engine and populates `sensorsStatus`. */
  async refreshWslDistros(): Promise<SensorsWslListResponse | null> {
    if (!this.localEngine.isConnected()) return null;
    try {
      const res = await this.localEngine.sensorsWslList();
      if (this.disposed) return res;
      const distros = Array.isArray(res?.distros) ? res.distros : [];
      const st = useAppStore.getState();
      const savedDistro = readUserPreferences().algorithmPeripherals?.selectedWslDistro?.trim() || '';
      const selected =
        (savedDistro && distros.includes(savedDistro) ? savedDistro : '') ||
        (typeof res?.selectedDistro === 'string' && res.selectedDistro.trim().length > 0
          ? res.selectedDistro.trim()
          : '') ||
        st.sensorsStatus.selectedWslDistro ||
        distros[0] ||
        '';
      st.patchSensorsStatus({
        availableWslDistros: distros,
        ...(selected ? { selectedWslDistro: selected } : {}),
      });
      return res;
    } catch {
      return null;
    } finally {
      if (!this.disposed && this.localEngine.isConnected()) {
        this.wslListResolvedForConnection = true;
        this.reconcileSavedPeripheralsAutoMount();
      }
    }
  }

  getBootElectronGpuConfig(): {
    gpuPreference: GpuPreference;
    selectedAdapterId: string | null;
  } | null {
    if (!this.gpuInfoSynced || !this.bootElectronGpuPref) return null;
    return {
      gpuPreference: this.bootElectronGpuPref,
      selectedAdapterId: this.bootElectronAdapterId,
    };
  }

  probeSilently(): void {
    // Pure Web and Desktop App run completely independently; never silently auto-connect
    // to a running localhost Desktop engine on Web page boot (connect only during explicit handoff).
    if (!this.shell.isElectron()) {
      return;
    }
    void this.probeElectronEngineWithBackoff(0);
  }

  private isEngineConnectedOrConnecting(): boolean {
    if (this.localEngine.isConnected()) return true;
    if (typeof (this.localEngine as { isConnecting?: () => boolean }).isConnecting === 'function') {
      if ((this.localEngine as { isConnecting: () => boolean }).isConnecting()) return true;
    }
    const status =
      typeof this.localEngine.getSnapshot === 'function'
        ? this.localEngine.getSnapshot()?.status
        : undefined;
    return status === 'handshaking' || status === 'probing';
  }

  private schedulePendingReadyEndpointDrain(): void {
    if (this.pendingReadyDrainScheduled || this.disposed) return;
    this.pendingReadyDrainScheduled = true;
    // Wait two microtasks so LocalEngineClient's .finally() clears activeProbePromise/activeConnectPromise.
    void Promise.resolve()
      .then(() => Promise.resolve())
      .then(() => {
        this.pendingReadyDrainScheduled = false;
        if (this.disposed || this.localEngine.isConnected()) {
          this.pendingReadyEndpointPort = null;
          return;
        }
        if (this.isEngineConnectedOrConnecting()) return;
        const nextPort = this.pendingReadyEndpointPort;
        if (nextPort === null) return;
        this.pendingReadyEndpointPort = null;
        void this.connectToReadyEnginePort(nextPort);
      });
  }

  private scheduleElectronReconnectAfterDisconnect(): void {
    if (this.reconnectAfterDisconnectScheduled || this.disposed || !this.shell.isElectron()) return;
    this.reconnectAfterDisconnectScheduled = true;
    void Promise.resolve()
      .then(() => Promise.resolve())
      .then(async () => {
        this.reconnectAfterDisconnectScheduled = false;
        if (this.disposed || this.isEngineConnectedOrConnecting()) return;
        const rawBridge = this.shell.getBridge() as ExtendedDesktopBridge | undefined;
        let ep: { port?: number; ready?: boolean; running?: boolean } | null | undefined = null;
        try {
          ep = await rawBridge?.getEngineEndpoint?.();
        } catch {
          ep = null;
        }
        if (this.disposed || this.isEngineConnectedOrConnecting()) return;
        if (ep && ep.running === false) return;
        void this.probeElectronEngineWithBackoff(0);
      });
  }

  private async connectToReadyEnginePort(port: number): Promise<boolean> {
    if (this.disposed) return false;
    if (this.localEngine.isConnected()) return true;
    if (this.isEngineConnectedOrConnecting()) {
      this.pendingReadyEndpointPort = port;
      return false;
    }

    this.clearRetryTimer();
    try {
      await this.localEngine.connectToPort(port, ELECTRON_READY_CONNECT_TIMEOUT_MS);
      return true;
    } catch {
      if (this.disposed || this.localEngine.isConnected()) {
        return this.localEngine.isConnected();
      }
      if (this.pendingReadyEndpointPort !== null) {
        this.schedulePendingReadyEndpointDrain();
        return false;
      }
      this.scheduleNextElectronRetry(0, true);
      return false;
    }
  }

  private scheduleNextElectronRetry(attempt: number, engineRunningOrUnknown: boolean): void {
    if (this.disposed || this.localEngine.isConnected()) return;
    let delayMs: number | null = null;
    if (attempt < ELECTRON_BOOT_RETRY_DELAYS_MS.length) {
      delayMs = ELECTRON_BOOT_RETRY_DELAYS_MS[attempt];
    } else if (
      engineRunningOrUnknown &&
      attempt < ELECTRON_BOOT_RETRY_DELAYS_MS.length + ELECTRON_SLOW_POLL_MAX_ATTEMPTS
    ) {
      delayMs = ELECTRON_SLOW_POLL_DELAY_MS;
    }
    if (delayMs === null) return;
    this.clearRetryTimer();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.probeElectronEngineWithBackoff(attempt + 1);
    }, delayMs);
  }

  private async probeElectronEngineWithBackoff(attempt: number): Promise<void> {
    if (this.disposed || this.isEngineConnectedOrConnecting()) return;

    const rawBridge = this.shell.getBridge() as ExtendedDesktopBridge | undefined;
    let ep: { port?: number; ready?: boolean; running?: boolean } | null | undefined = null;
    try {
      ep = await rawBridge?.getEngineEndpoint?.();
    } catch {
      ep = null;
    }
    if (this.disposed || this.isEngineConnectedOrConnecting()) return;

    if (ep?.ready && typeof ep.port === 'number' && ep.port > 0) {
      this.knownReadyEnginePort = ep.port;
    }

    // 1. Always try a known-ready port directly first (no multi-port scan delay).
    const readyPort =
      this.pendingReadyEndpointPort ??
      (ep?.ready && typeof ep.port === 'number' && ep.port > 0 ? ep.port : null) ??
      this.knownReadyEnginePort;

    if (readyPort !== null) {
      if (this.pendingReadyEndpointPort === readyPort) {
        this.pendingReadyEndpointPort = null;
      }
      try {
        await this.localEngine.connectToPort(readyPort, ELECTRON_READY_CONNECT_TIMEOUT_MS);
        return;
      } catch {
        if (this.disposed || this.localEngine.isConnected()) return;
        if (this.pendingReadyEndpointPort !== null) {
          this.schedulePendingReadyEndpointDrain();
          return;
        }
        if (!ep?.ready && this.knownReadyEnginePort === readyPort) {
          this.knownReadyEnginePort = null;
        }
      }
    }

    if (this.disposed || this.isEngineConnectedOrConnecting()) return;

    const engineRunningOrUnknown = ep ? Boolean(ep.running) : true;
    const isPeriodicFallbackScan =
      attempt >= ELECTRON_BOOT_RETRY_DELAYS_MS.length &&
      (attempt - ELECTRON_BOOT_RETRY_DELAYS_MS.length) % 5 === 0;

    // 2. While the embedded engine is running and still cold-booting, run a fast single-port check
    //    (600ms) instead of scanning all 5 closed ports and starving onEngineEndpoint notifications.
    if (ep && ep.running && !ep.ready && !isPeriodicFallbackScan) {
      if (typeof ep.port === 'number' && ep.port > 0) {
        try {
          await this.localEngine.connectToPort(ep.port, ELECTRON_BOOT_FAST_PROBE_TIMEOUT_MS);
          return;
        } catch {
          // Expected while cold-booting; wait for onEngineEndpoint or next retry.
        }
      }
      if (this.disposed || this.localEngine.isConnected()) return;
      if (this.pendingReadyEndpointPort !== null) {
        this.schedulePendingReadyEndpointDrain();
        return;
      }
      this.scheduleNextElectronRetry(attempt, true);
      return;
    }

    // 3. Fallback port-range scan (when endpoint IPC is unavailable, engine isn't marked running, or periodic late check).
    const probeMode =
      attempt === 0 && !this.electronProbeCompletedOnce ? 'auto-silent' : 'manual-full';
    this.electronProbeCompletedOnce = true;
    const welcome = await this.localEngine
      .probeAndConnect({ mode: probeMode })
      .catch(() => null);
    if (welcome || this.disposed || this.localEngine.isConnected()) return;

    if (this.pendingReadyEndpointPort !== null) {
      this.schedulePendingReadyEndpointDrain();
      return;
    }

    if (this.isEngineConnectedOrConnecting()) return;
    this.scheduleNextElectronRetry(attempt, engineRunningOrUnknown);
  }

  /**
   * Attempts an on-demand connection to the embedded Electron `SimMaster.Engine` within `timeoutMs`,
   * cooperating with any in-flight boot probe or incoming `onEngineEndpoint` ready event.
   */
  async ensureElectronEngineConnected(timeoutMs = 8000): Promise<boolean> {
    if (this.disposed || !this.shell.isElectron()) return false;
    if (this.localEngine.isConnected()) return true;

    const effectiveTimeoutMs = Math.max(250, timeoutMs);
    const deadlineMs = Date.now() + effectiveTimeoutMs;

    return new Promise<boolean>((resolve) => {
      let settled = false;
      let pollTimer: ReturnType<typeof setTimeout> | null = null;
      let unsubClient: (() => void) | null = null;
      let triedDirectNonReadyPort = false;

      const finish = (connected: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        if (pollTimer !== null) {
          clearTimeout(pollTimer);
          pollTimer = null;
        }
        unsubClient?.();
        this.activeEnsureCancels.delete(cancelOnDispose);
        resolve(connected);
      };

      const cancelOnDispose = () => finish(false);
      this.activeEnsureCancels.add(cancelOnDispose);

      const overallTimer = setTimeout(() => {
        finish(this.localEngine.isConnected());
      }, effectiveTimeoutMs);

      unsubClient = this.localEngine.subscribe((snap) => {
        if (this.disposed) {
          finish(false);
          return;
        }
        if (snap.status === 'connected') {
          finish(true);
        }
      });

      const tryStep = async () => {
        if (settled || this.disposed) return;
        if (this.localEngine.isConnected()) {
          finish(true);
          return;
        }
        if (Date.now() >= deadlineMs) {
          finish(false);
          return;
        }

        if (!this.isEngineConnectedOrConnecting()) {
          const rawBridge = this.shell.getBridge() as ExtendedDesktopBridge | undefined;
          let ep: { port?: number; ready?: boolean; running?: boolean } | null | undefined = null;
          try {
            ep = await rawBridge?.getEngineEndpoint?.();
          } catch {
            ep = null;
          }
          if (settled || this.disposed) return;
          if (this.localEngine.isConnected()) {
            finish(true);
            return;
          }

          if (ep?.ready && typeof ep.port === 'number' && ep.port > 0) {
            this.knownReadyEnginePort = ep.port;
          }

          const readyPort =
            this.pendingReadyEndpointPort ??
            (ep?.ready && typeof ep.port === 'number' && ep.port > 0 ? ep.port : null) ??
            this.knownReadyEnginePort;

          if (!this.isEngineConnectedOrConnecting()) {
            if (readyPort !== null) {
              if (this.pendingReadyEndpointPort === readyPort) {
                this.pendingReadyEndpointPort = null;
              }
              const stepTimeout = Math.min(
                ELECTRON_READY_CONNECT_TIMEOUT_MS,
                Math.max(250, deadlineMs - Date.now()),
              );
              try {
                await this.localEngine.connectToPort(readyPort, stepTimeout);
                finish(true);
                return;
              } catch {
                if (!ep?.ready && this.knownReadyEnginePort === readyPort) {
                  this.knownReadyEnginePort = null;
                }
              }
            } else if (
              typeof ep?.port === 'number' &&
              ep.port > 0 &&
              (ep.running || !triedDirectNonReadyPort)
            ) {
              triedDirectNonReadyPort = true;
              const stepTimeout = Math.min(
                ELECTRON_BOOT_FAST_PROBE_TIMEOUT_MS,
                Math.max(250, deadlineMs - Date.now()),
              );
              try {
                await this.localEngine.connectToPort(ep.port, stepTimeout);
                finish(true);
                return;
              } catch {
                // Engine still starting; keep waiting until deadline.
              }
            } else {
              const welcome = await this.localEngine
                .probeAndConnect({ mode: 'manual-full' })
                .catch(() => null);
              if (welcome || this.localEngine.isConnected()) {
                finish(true);
                return;
              }
            }
          }
        }

        if (settled || this.disposed) return;
        if (this.localEngine.isConnected()) {
          finish(true);
          return;
        }
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          finish(false);
          return;
        }
        pollTimer = setTimeout(() => {
          pollTimer = null;
          void tryStep();
        }, Math.min(350, remainingMs));
      };

      void tryStep();
    });
  }

  private applyDesktopUpdateStateFromShell(
    nextState: DesktopUpdateState,
    options?: { forceShowBanner?: boolean },
  ): void {
    const st = useAppStore.getState();
    const prev = st.desktopUpdateState;
    const isActiveProgress =
      nextState.stage === 'downloading' ||
      nextState.stage === 'verifying' ||
      nextState.stage === 'extracting' ||
      nextState.stage === 'restarting' ||
      nextState.stage === 'readonly-fallback' ||
      nextState.stage === 'error';
    const forceShow = Boolean(options?.forceShowBanner || this.manualUpdateCheckInFlight);
    const keepDismissed =
      !forceShow &&
      !isActiveProgress &&
      prev?.mode === 'desktop-release' &&
      prev.dismissed === true &&
      prev.latestVersion === nextState.latestVersion;
    st.setDesktopUpdateState({
      ...nextState,
      mode: 'desktop-release',
      dismissed: keepDismissed,
    });
  }

  private evaluateWebDesktopVersion(engineVersion: string): void {
    const webVersion = resolveComparableWebVersion(this.appVersionOverride);
    const desktopVersion = String(engineVersion || '').trim();
    if (!desktopVersion || !/^v?\d+\.\d+/i.test(desktopVersion)) return;

    const cmp = compareProtocolOrAppVersion(webVersion, desktopVersion);
    const st = useAppStore.getState();
    if (cmp === 'remote-outdated') {
      const prev = st.desktopUpdateState;
      const alreadyDismissedSame =
        prev?.mode === 'web-desktop-outdated' &&
        prev.dismissed === true &&
        prev.currentVersion === desktopVersion &&
        prev.latestVersion === webVersion;
      st.setDesktopUpdateState({
        mode: 'web-desktop-outdated',
        status: 'update-available',
        currentVersion: desktopVersion,
        latestVersion: webVersion,
        releaseUrl: DEFAULT_DESKTOP_RELEASES_URL,
        stage: 'idle',
        dismissed: alreadyDismissedSame,
      });
    } else if (st.desktopUpdateState?.mode === 'web-desktop-outdated') {
      st.setDesktopUpdateState(null);
    }
  }

  private parkWebSessionForDesktop(): void {
    this.clearRetryTimer();
    this.clearHandoffTimeoutTimer();
    this.clearMcuConfigDebounceTimer();

    const s = useAppStore.getState();
    // Transition into parked-in-desktop FIRST so render loop, BGM sync, and leaveRoom guards observe it immediately.
    if (s.desktopHandoffState.status === 'requesting') {
      s.setDesktopHandoffState(markDesktopHandoffParked(s.desktopHandoffState));
    }

    // Stop Web audio immediately before changing screen, without clobbering saved user mute pref.
    audioManager.stopCue();
    audioManager.stopBgm(0);
    audioManager.setMuted(true, { persist: false });
    this.parkedAudioByHandoff = true;

    // Stop active solo simulation, MuJoCo WASM worker, lobby discovery, and multiplayer connections.
    this.onParkWebSession?.();

    // Ensure multiplayer room state & commands are also torn down cleanly (including standalone bridge tests).
    if (s.currentRoom || s.roomMembers.length > 0) {
      if (s.commands.leaveRoom) {
        void s.commands.leaveRoom();
      }
      s.setCurrentRoom(null);
      s.setRoomMembers([]);
    }

    s.setSelectedTeam('spectator');
    s.setSelectedRobotId(0);
    s.closeAllOverlays();
    s.setScreen('menu');

    // Close the probe WebSocket in pure Web mode (Web and Desktop run independently).
    if (!this.shell.isElectron()) {
      if (typeof this.localEngine.disconnect === 'function') {
        try {
          this.localEngine.disconnect();
        } catch {
          // Ignore disconnect errors on mock clients
        }
      }
      if (useAppStore.getState().capabilities.localEngineConnected) {
        useAppStore.getState().clearLocalEngineConnection();
      }
    }

    if (typeof document !== 'undefined' && document.pointerLockElement) {
      try {
        document.exitPointerLock?.();
      } catch {
        // Ignore pointer-lock exit errors in headless environments
      }
    }
  }

  private startHandoffFallbackTimer(): void {
    this.clearHandoffTimeoutTimer();
    this.handoffTimeoutTimer = setTimeout(() => {
      this.handoffTimeoutTimer = null;
      if (this.disposed) return;
      const st = useAppStore.getState();
      if (st.desktopHandoffState.status === 'requesting') {
        this.clearRetryTimer();
        st.setDesktopHandoffState(
          markDesktopHandoffNotInstalled(st.desktopHandoffState, 'desktop-not-detected'),
        );
      }
    }, this.handoffTimeoutMs);
  }

  private scheduleWakeupFollowup(attempt: number): void {
    if (this.disposed || this.localEngine.isConnected()) return;
    if (attempt >= WAKEUP_RETRY_DELAYS_MS.length) return;
    this.clearRetryTimer();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.disposed || this.localEngine.isConnected()) return;
      if (!this.shell.isElectron() && useAppStore.getState().desktopHandoffState.status !== 'requesting') {
        return;
      }
      void this.localEngine
        .probeAndConnect({ mode: 'manual-full' })
        .then((welcome) => {
          if (this.disposed) return;
          if (welcome) {
            if (!this.shell.isElectron()) {
              this.evaluateWebDesktopVersion(welcome.engineVersion);
              this.parkWebSessionForDesktop();
            } else {
              offlineLogger.info('ENGINE', `Connected to local desktop engine v${welcome.engineVersion}`);
            }
          } else {
            this.scheduleWakeupFollowup(attempt + 1);
          }
        })
        .catch(() => {
          this.scheduleWakeupFollowup(attempt + 1);
        });
    }, WAKEUP_RETRY_DELAYS_MS[attempt]);
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private clearHandoffTimeoutTimer(): void {
    if (this.handoffTimeoutTimer !== null) {
      clearTimeout(this.handoffTimeoutTimer);
      this.handoffTimeoutTimer = null;
    }
  }

  async launchLocalEngine(): Promise<void> {
    offlineLogger.info('ENGINE', 'Attempting desktop client launch');

    if (this.shell.isElectron()) {
      const connected = await this.ensureElectronEngineConnected(5000);
      if (!connected) {
        void this.probeElectronEngineWithBackoff(0);
      }
      return;
    }

    this.clearRetryTimer();
    this.clearHandoffTimeoutTimer();

    const nextState = beginDesktopHandoff(useAppStore.getState().desktopHandoffState);
    useAppStore.getState().setDesktopHandoffState(nextState);

    this.triggerProtocolUriFn(DESKTOP_LAUNCH_URI);

    const welcome = await this.localEngine.probeAndConnect({ mode: 'manual-full' }).catch(() => null);
    if (this.disposed) return;
    if (useAppStore.getState().desktopHandoffState.status !== 'requesting') {
      return;
    }

    if (welcome) {
      this.evaluateWebDesktopVersion(welcome.engineVersion);
      this.parkWebSessionForDesktop();
      return;
    }

    this.startHandoffFallbackTimer();
    this.scheduleWakeupFollowup(0);
  }

  async wakeupLocalEngine(): Promise<void> {
    return this.launchLocalEngine();
  }

  reclaimFromDesktop(): void {
    this.clearRetryTimer();
    this.clearHandoffTimeoutTimer();
    this.clearMcuConfigDebounceTimer();
    const st = useAppStore.getState();
    const wasParked = st.desktopHandoffState.status === 'parked-in-desktop';
    if (this.parkedAudioByHandoff) {
      this.parkedAudioByHandoff = false;
      audioManager.setMuted(!st.audioConfig.enabled, { persist: false });
    }
    st.setDesktopHandoffState(cancelOrResumeWebHandoff(st.desktopHandoffState));
    if (wasParked) {
      st.setScreen('menu');
    }
  }

  cancelDesktopHandoff(): void {
    this.reclaimFromDesktop();
  }

  async checkDesktopUpdates(): Promise<void> {
    const rawBridge = this.shell.getBridge() as ExtendedDesktopBridge | undefined;
    if (!this.shell.isElectron() || !rawBridge?.checkForUpdates) return;
    if (this.manualUpdateCheckInFlight) return;

    const stBefore = useAppStore.getState();
    const prev = stBefore.desktopUpdateState;
    if (
      prev?.mode === 'desktop-release' &&
      (prev.stage === 'downloading' ||
        prev.stage === 'verifying' ||
        prev.stage === 'extracting' ||
        prev.stage === 'restarting')
    ) {
      return;
    }

    this.manualUpdateCheckInFlight = true;
    stBefore.setDesktopUpdateState({
      ...(prev?.mode === 'desktop-release' ? prev : {}),
      mode: 'desktop-release',
      status: 'checking',
      currentVersion: prev?.currentVersion || resolveComparableWebVersion(this.appVersionOverride),
      stage: 'idle',
      errorMessage: null,
    });

    try {
      const state = await rawBridge.checkForUpdates().catch(() => null);
      if (this.disposed) return;
      const st = useAppStore.getState();
      const isEn = resolveLanguagePreference(st.language) === 'en-US';
      if (state) {
        this.applyDesktopUpdateStateFromShell(state, { forceShowBanner: true });
        if (state.status === 'up-to-date') {
          st.pushToast(
            'info',
            isEn ? 'You are on the latest version' : '当前已是最新版本',
            3000,
            'desktop:update-check',
          );
        } else if (state.status === 'offline') {
          st.pushToast(
            'warning',
            isEn ? 'Unable to connect to the update server' : '暂时无法连接更新服务器',
            3600,
            'desktop:update-check',
          );
        }
      } else {
        const cur = st.desktopUpdateState;
        st.setDesktopUpdateState({
          ...(cur?.mode === 'desktop-release' ? cur : {}),
          mode: 'desktop-release',
          status: 'offline',
          currentVersion: cur?.currentVersion || resolveComparableWebVersion(this.appVersionOverride),
          stage: 'idle',
        });
        st.pushToast(
          'warning',
          isEn ? 'Unable to connect to the update server' : '暂时无法连接更新服务器',
          3600,
          'desktop:update-check',
        );
      }
    } finally {
      this.manualUpdateCheckInFlight = false;
    }
  }

  async downloadAndInstallDesktopUpdate(): Promise<void> {
    const rawBridge = this.shell.getBridge() as ExtendedDesktopBridge | undefined;
    if (!this.shell.isElectron() || !rawBridge?.downloadAndInstallUpdate) return;
    const res = await rawBridge.downloadAndInstallUpdate().catch((err) => ({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }));
    if (!this.disposed && res && 'state' in res && res.state) {
      this.applyDesktopUpdateStateFromShell(res.state);
    }
  }

  openManualDownload(url?: string): void {
    const targetUrl =
      typeof url === 'string' && /^https?:\/\//i.test(url.trim())
        ? url.trim()
        : DEFAULT_DESKTOP_RELEASES_URL;
    const rawBridge = this.shell.getBridge() as ExtendedDesktopBridge | undefined;
    if (this.shell.isElectron() && rawBridge?.openManualDownload) {
      void rawBridge.openManualDownload(targetUrl).catch(() => {});
      return;
    }
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(targetUrl, '_blank', 'noopener,noreferrer');
    }
  }

  openDesktopDownload(): void {
    this.openManualDownload(DEFAULT_DESKTOP_RELEASES_URL);
    const isEn = useAppStore.getState().language === 'en-US';
    useAppStore
      .getState()
      .pushToast(
        'info',
        isEn ? 'Opened SimMaster Desktop download page' : '已打开 SimMaster 桌面端下载页',
        3600,
        'desktop:download',
      );
  }

  async requestControlTakeover(): Promise<void> {
    try {
      await this.localEngine.requestTakeover('User requested seamless takeover');
      useAppStore
        .getState()
        .pushToast('success', '已无缝接管桌面端会话', 3200, 'engine:takeover');
    } catch (err) {
      useAppStore
        .getState()
        .pushToast('error', `接管失败：${localizeRuntimeError(err, '请稍后重试')}`, 4200, 'engine:takeover');
    }
  }

  private resolveEffectiveGpuConfig(quality: RenderQualityConfig): {
    effectivePref: GpuPreference;
    adapterLabel: string;
    isAlreadyActive: boolean;
  } {
    const st = useAppStore.getState();
    const matched = quality.selectedAdapterId
      ? st.availableGpus.find((g) => g.id === quality.selectedAdapterId)
      : undefined;
    const effectivePref: GpuPreference =
      matched?.kind === 'discrete'
        ? 'high-performance'
        : matched?.kind === 'integrated'
          ? 'low-power'
          : quality.gpuPreference;

    const adapterLabel =
      matched?.name ??
      (quality.selectedAdapterId
        ? quality.selectedAdapterId
        : effectivePref === 'high-performance'
          ? '高性能显卡'
          : effectivePref === 'low-power'
            ? '节能核显'
            : '自动选择显卡');

    const activeNameCandidates = [
      st.renderStatus.running ? st.renderStatus.activeGpu : '',
      st.renderStats.gpuName,
    ]
      .map((s) => (s || '').trim().toLowerCase())
      .filter((s) => s.length > 0 && s !== 'auto' && s !== 'detecting...');

    const matchedNameLower = matched?.name?.trim().toLowerCase() ?? '';
    const matchesActiveByName = Boolean(
      matchedNameLower &&
        activeNameCandidates.some(
          (cand) => cand.includes(matchedNameLower) || matchedNameLower.includes(cand),
        ),
    );
    const isAlreadyActive = Boolean(
      matched &&
        (matched.isActive === true || matchesActiveByName) &&
        effectivePref === (this.bootElectronGpuPref ?? effectivePref),
    );

    return { effectivePref, adapterLabel, isAlreadyActive };
  }

  applyGpuPreference(quality: RenderQualityConfig): void {
    const st = useAppStore.getState();
    // Switching GPU while 光追渲染器 is active switches LIVE inside native render with ZERO Electron restart.
    if (st.activeRenderBackendId === 'render-shm') {
      const adapterChanged = quality.selectedAdapterId !== this.appliedElectronAdapterId;
      this.appliedElectronGpuPref = quality.gpuPreference;
      this.appliedElectronAdapterId = quality.selectedAdapterId;
      if (st.pendingGpuRestart) {
        st.setPendingGpuRestart(null);
      }
      if (
        adapterChanged &&
        quality.selectedAdapterId &&
        typeof this.localEngine.isConnected === 'function' &&
        this.localEngine.isConnected() &&
        typeof this.localEngine.configureRender === 'function' &&
        st.renderStatus.running
      ) {
        const w = st.renderStatus.width || 1280;
        const h = st.renderStatus.height || 720;
        void this.localEngine
          .configureRender({
            enabled: true,
            width: w,
            height: h,
            adapterId: quality.selectedAdapterId,
            arenaId: st.arenaId,
            venueId: st.venueId,
            quality,
          })
          .then((res) => {
            if (!this.disposed && res) {
              useAppStore.getState().setRenderStatus(res);
            }
          })
          .catch((err) => {
            offlineLogger.warn('GPU', `Live render GPU switch failed: ${String(err)}`);
          });
      }
      return;
    }

    if (!this.shell.isElectron() || !this.gpuInfoSynced) return;
    const prefChanged = quality.gpuPreference !== this.appliedElectronGpuPref;
    const adapterChanged = quality.selectedAdapterId !== this.appliedElectronAdapterId;
    if (!prefChanged && !adapterChanged) return;

    this.appliedElectronGpuPref = quality.gpuPreference;
    this.appliedElectronAdapterId = quality.selectedAdapterId;

    const { effectivePref, adapterLabel, isAlreadyActive } = this.resolveEffectiveGpuConfig(quality);
    const revertedToBoot =
      quality.gpuPreference === this.bootElectronGpuPref &&
      quality.selectedAdapterId === this.bootElectronAdapterId;

    offlineLogger.info(
      'GPU',
      `Saving desktop GPU preference (no auto-restart): pref=${effectivePref} adapter=${quality.selectedAdapterId ?? 'auto'} alreadyActive=${isAlreadyActive}`,
    );

    // Always persist quietly without abruptly terminating the Electron window.
    void this.shell
      .saveGpuPreference(effectivePref, quality.selectedAdapterId)
      .catch((err) => {
        offlineLogger.warn('GPU', `Failed to save GPU preference: ${String(err)}`);
      });

    if (revertedToBoot) {
      st.setPendingGpuRestart(null);
      return;
    }

    if (isAlreadyActive) {
      st.setPendingGpuRestart(null);
      st.pushToast('info', `当前已在使用 ${adapterLabel}，无需重启`, 3200, 'engine:gpu-restart');
      return;
    }

    st.setPendingGpuRestart({
      adapterId: quality.selectedAdapterId,
      adapterLabel,
      gpuPreference: effectivePref,
      restarting: false,
    });
    st.pushToast(
      'info',
      '已保存显卡偏好，点击「立即重启生效」即可应用',
      4200,
      'engine:gpu-restart',
    );
  }

  async restartDesktopForGpuChange(): Promise<void> {
    if (!this.shell.isElectron()) return;
    const st = useAppStore.getState();
    const pending = st.pendingGpuRestart;
    const targetPref = pending?.gpuPreference ?? st.renderQuality.gpuPreference;
    const targetAdapterId = pending ? pending.adapterId : st.renderQuality.selectedAdapterId;
    const adapterLabel = pending?.adapterLabel ?? '所选显卡';

    st.setPendingGpuRestart({
      adapterId: targetAdapterId,
      adapterLabel,
      gpuPreference: targetPref,
      restarting: true,
    });
    st.pushToast('info', '正在保存配置并重启 SimMaster 桌面端…', 4500, 'engine:gpu-restart');

    try {
      const res = await this.shell.setGpuPreferenceAndRestart(targetPref, targetAdapterId);
      if (!res?.relaunching) {
        useAppStore.getState().setPendingGpuRestart({
          adapterId: targetAdapterId,
          adapterLabel,
          gpuPreference: targetPref,
          restarting: false,
        });
      }
    } catch (err) {
      offlineLogger.warn('GPU', `Failed to restart desktop for GPU change: ${String(err)}`);
      useAppStore.getState().setPendingGpuRestart({
        adapterId: targetAdapterId,
        adapterLabel,
        gpuPreference: targetPref,
        restarting: false,
      });
    }
  }

  private static raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) {
      return Promise.reject(new Error('RENDER_SWITCH_ABORTED'));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new Error('RENDER_SWITCH_ABORTED'));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (val) => {
          signal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  private waitForRenderStatusPush(
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<import('@/contracts').RenderStatus> {
    if (signal?.aborted) {
      return Promise.reject(new Error('RENDER_SWITCH_ABORTED'));
    }
    const snap =
      typeof this.localEngine.getSnapshot === 'function'
        ? this.localEngine.getSnapshot()?.render
        : null;
    if (snap?.running && snap.shmName) {
      return Promise.resolve(snap);
    }
    if (typeof this.localEngine.onStatePush !== 'function') {
      return Promise.reject(new Error('无法等待光追渲染器就绪状态'));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let unsub: (() => void) | null = null;
      const onAbort = () => {
        finish(() => reject(new Error('RENDER_SWITCH_ABORTED')));
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        unsub?.();
        fn();
      };
      const timer = setTimeout(() => {
        finish(() => reject(new Error('光追渲染器初始化超时')));
      }, timeoutMs);

      signal?.addEventListener('abort', onAbort, { once: true });

      unsub = this.localEngine.onStatePush((push) => {
        const sr = push?.render;
        if (!sr) return;
        if (sr.running && sr.shmName) {
          finish(() => resolve(sr));
        }
      });
    });
  }

  private waitForFirstRenderFrame(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new Error('RENDER_SWITCH_ABORTED'));
    }
    const bridge = this.shell.getBridge();
    const useDirectPoll = Boolean(
      bridge &&
        typeof bridge.pollRenderFrame === 'function' &&
        (typeof bridge.isDirectRenderShmOpen === 'function'
          ? bridge.isDirectRenderShmOpen()
          : bridge.hasDirectRenderShm !== false && !bridge.onRenderFrame),
    );
    const onRenderFrame = bridge?.onRenderFrame;
    if (!useDirectPoll && !onRenderFrame) {
      return Promise.resolve();
    }

    const isValidFrame = (
      frame: import('@/render/RenderShmBackend').RenderShmFrame | null | undefined,
    ) => Boolean(frame && (frame.pixels || frame.data) && frame.width > 0 && frame.height > 0);

    if (useDirectPoll && bridge?.pollRenderFrame) {
      const immediate = bridge.pollRenderFrame({ replayIfNoNew: true });
      if (isValidFrame(immediate)) {
        return Promise.resolve();
      }
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let unsubFrame: (() => void) | void;
      let unsubPush: (() => void) | null = null;
      let pollTimer: ReturnType<typeof setInterval> | null = null;

      const onAbort = () => {
        finish(() => reject(new Error('RENDER_SWITCH_ABORTED')));
      };

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (pollTimer !== null) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        signal?.removeEventListener('abort', onAbort);
        if (typeof unsubFrame === 'function') unsubFrame();
        unsubPush?.();
        fn();
      };

      const timer = setTimeout(() => {
        finish(() => reject(new Error('光追渲染器首帧等待超时')));
      }, timeoutMs);

      signal?.addEventListener('abort', onAbort, { once: true });

      if (useDirectPoll && bridge?.pollRenderFrame) {
        pollTimer = setInterval(() => {
          const frame = bridge.pollRenderFrame?.({ replayIfNoNew: true });
          if (isValidFrame(frame)) {
            finish(() => resolve());
          }
        }, 16);
      } else if (onRenderFrame) {
        unsubFrame = onRenderFrame((frame) => {
          if (isValidFrame(frame)) {
            bridge?.ackRenderFrame?.();
            finish(() => resolve());
          }
        });
      }

      if (typeof this.localEngine.onStatePush === 'function') {
        unsubPush = this.localEngine.onStatePush((push) => {
          if (push?.render && !push.render.running) {
            finish(() => reject(new Error('光追渲染器在加载场景时意外退出')));
          }
        });
      }

      if (!useDirectPoll) {
        bridge?.requestRenderFrameReplay?.();
      }
    });
  }

  private stopRenderResources(epochAtStop: number): Promise<void> {
    this.intentionalRenderStop = true;
    this.openedShmKey = null;
    let stopPromise: Promise<void> | null = null;
    stopPromise = (async () => {
      try {
        try {
          if (this.shell.isElectron()) {
            await this.shell.closeRenderShm();
          }
        } catch (err) {
          offlineLogger.warn(
            'RENDER',
            `closeRenderShm failed during stop: ${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          if (this.localEngine.isConnected()) {
            await this.localEngine
              .configureRender({ enabled: false, width: 1280, height: 720 })
              .catch(() => {});
          }
        }
      } finally {
        if (epochAtStop === this.renderSwitchEpoch) {
          this.intentionalRenderStop = false;
        }
        if (this.pendingRenderStopPromise === stopPromise) {
          this.pendingRenderStopPromise = null;
        }
      }
    })();
    this.pendingRenderStopPromise = stopPromise;
    return stopPromise;
  }

  private async restoreNativeRender(surface: RenderStatus | null): Promise<void> {
    if (readUserPreferences().activeRenderBackendId !== 'render-shm') return;
    // Give the initial scene the GPU before cold shader compilation. F5 can
    // immediately attach to the surface still owned by the desktop engine.
    if (!surface?.running && this.waitForInitialViewport) {
      const connection = this.engineConnectionSeq;
      const epoch = this.renderSwitchEpoch;
      await this.waitForInitialViewport();
      if (this.disposed || connection !== this.engineConnectionSeq || epoch !== this.renderSwitchEpoch ||
          !useAppStore.getState().lease.isSelfActiveController || readUserPreferences().activeRenderBackendId !== 'render-shm') return;
    }
    await this.switchRenderBackend('render-shm', surface);
  }

  async switchRenderBackend(backendId: RenderBackendId, existingSurface?: RenderStatus | null): Promise<void> {
    let store = useAppStore.getState();
    const prevBackendId = store.activeRenderBackendId;
    const wasStarting = this.renderSwitchInFlight || store.renderStarting;

    if (backendId === 'render-shm') {
      if (!wasStarting && prevBackendId === 'render-shm' && store.renderStatus.running) {
        return;
      }
      if (this.renderSwitchInFlight) {
        return;
      }

      const myEpoch = ++this.renderSwitchEpoch;
      this.renderAbortController?.abort();
      const abortCtrl = new AbortController();
      this.renderAbortController = abortCtrl;
      this.renderSwitchInFlight = true;
      store.setRenderStatus({
        ...store.renderStatus,
        startupStage: null,
        startupProgress: null,
        startupCurrent: null,
        startupTotal: null,
        startupColdCompile: null,
        startupMessage: null,
      });
      store.setRenderStarting(true);

      const isAborted = () =>
        this.disposed || myEpoch !== this.renderSwitchEpoch || abortCtrl.signal.aborted;

      try {
        if (this.pendingRenderStopPromise) {
          await LocalEngineBridge.raceWithAbort(
            this.pendingRenderStopPromise,
            abortCtrl.signal,
          ).catch(() => {});
          if (isAborted()) return;
        }
        this.intentionalRenderStop = false;

        if (this.shell.isElectron() && !this.localEngine.isConnected()) {
          store.pushToast('info', '正在连接桌面端本地引擎…', 3500, 'render:native-status');
          await LocalEngineBridge.raceWithAbort(
            this.ensureElectronEngineConnected(8000),
            abortCtrl.signal,
          );
          if (isAborted()) return;
          store = useAppStore.getState();
        }

        if (!store.capabilities.canUseNativeRender) {
          const msg = this.shell.isElectron()
            ? (store.capabilities.localEngineConnected
                ? '当前桌面端未启用光追渲染器，请确认原生渲染组件完整'
                : '桌面端本地引擎尚未就绪，请稍候重试')
            : '光追渲染器需使用桌面端';
          store.pushToast('warning', msg, 3200, 'render:native-status');
          return;
        }

        if (prevBackendId !== 'render-shm') {
          this.lastNonNativeRenderBackendId = prevBackendId;
        }

        const dpr = Math.max(1, (typeof window !== 'undefined' ? window.devicePixelRatio : 1) || 1);
        const cssWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
        const cssHeight = typeof window !== 'undefined' ? window.innerHeight : 720;
        const rawWidth = Math.max(640, Math.round(cssWidth * dpr));
        const rawHeight = Math.max(360, Math.round(cssHeight * dpr));
        const surface = computeRenderSurfaceSize(rawWidth, rawHeight);
        const configurePayload = {
          enabled: true,
          width: surface.width,
          height: surface.height,
          adapterId: store.renderQuality.selectedAdapterId,
          arenaId: store.arenaId,
          venueId: store.venueId,
          quality: store.renderQuality,
        };

        // A page reload keeps the engine alive. Attach to its current surface
        // before the viewport starts sending resize and scene updates again.
        let res;
        try {
          res = existingSurface?.running && existingSurface.shmName
            ? existingSurface
            : await LocalEngineBridge.raceWithAbort(
                this.localEngine.configureRender(configurePayload),
                abortCtrl.signal,
              );
        } catch (cfgErr) {
          if (isAborted()) return;
          const msg = cfgErr instanceof Error ? cfgErr.message : String(cfgErr);
          if (/timed out after/i.test(msg)) {
            // Cold discrete GPU wakeup may exceed the 5s default WS request timeout; wait for status push.
            res = await this.waitForRenderStatusPush(30_000, abortCtrl.signal);
          } else {
            throw cfgErr;
          }
        }

        if (isAborted()) return;
        store.setRenderStatus(res);

        if (!res || !res.running || !res.shmName) {
          throw new Error('未能初始化共享显存画面，请确认光追渲染器及原生资产完整');
        }

        if (this.shell.hasRenderShmBridge()) {
          const w = res.width || configurePayload.width;
          const h = res.height || configurePayload.height;
          const nextKey = `${res.shmName}|${w}|${h}`;
          const shmRes = await LocalEngineBridge.raceWithAbort(
            this.shell.openRenderShm(res.shmName, w, h),
            abortCtrl.signal,
          );
          if (isAborted()) {
            void this.shell.closeRenderShm();
            return;
          }
          if (shmRes && !shmRes.ok) {
            this.openedShmKey = null;
            this.intentionalRenderStop = true;
            try {
              await this.localEngine
                .configureRender({ enabled: false, width: 1280, height: 720 })
                .catch(() => {});
            } finally {
              if (myEpoch === this.renderSwitchEpoch) {
                this.intentionalRenderStop = false;
              }
            }
            throw new Error(shmRes.error || '共享显存打开失败');
          }
          this.openedShmKey = nextKey;

          // Keep Three.js rendering smoothly until native render publishes Frame 1 (zero black screen).
          try {
            await this.waitForFirstRenderFrame(90_000, abortCtrl.signal);
          } catch (frameErr) {
            if (isAborted()) return;
            this.openedShmKey = null;
            this.intentionalRenderStop = true;
            try {
              await this.shell.closeRenderShm();
            } catch (closeErr) {
              offlineLogger.warn(
                'RENDER',
                `closeRenderShm failed after render timeout: ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`,
              );
            } finally {
              await this.localEngine
                .configureRender({ enabled: false, width: 1280, height: 720 })
                .catch(() => {});
              if (myEpoch === this.renderSwitchEpoch) {
                this.intentionalRenderStop = false;
              }
            }
            throw frameErr;
          }
        }

        if (isAborted()) return;
        const latestStore = useAppStore.getState();
        latestStore.setRenderStatus({
          ...latestStore.renderStatus,
          startupStage: 'ready',
          startupProgress: 1,
          startupCurrent: null,
          startupTotal: null,
        });
        const resolved = defaultRenderBackendRegistry.selectBestBackend(
          backendId,
          latestStore.capabilities,
        );
        if (latestStore.activeRenderBackendId !== resolved) {
          latestStore.setActiveRenderBackendId(resolved);
        }
        logUserAction('render.backend', { from: prevBackendId, to: resolved });
        offlineLogger.info('RENDER', `Render backend switched -> ${resolved}`);
      } catch (err) {
        if (!isAborted()) {
          useAppStore
            .getState()
            .pushToast(
              'error',
              `光追渲染器启动失败：${localizeRuntimeError(err, '请检查桌面端状态')}`,
              4800,
              'render:native-status',
            );
        }
        return;
      } finally {
        if (myEpoch === this.renderSwitchEpoch) {
          this.renderSwitchInFlight = false;
          this.renderAbortController = null;
          useAppStore.getState().setRenderStarting(false);
        }
      }
      return;
    }

    const resolved = defaultRenderBackendRegistry.selectBestBackend(backendId, store.capabilities);
    if (!wasStarting && resolved === prevBackendId) {
      if (readUserPreferences().activeRenderBackendId === 'render-shm') {
        store.setActiveRenderBackendId(resolved);
      }
      return;
    }

    if (wasStarting) {
      // Cancel in-flight 光追渲染器 startup immediately without blocking user switch-back!
      const cancelEpoch = ++this.renderSwitchEpoch;
      this.renderAbortController?.abort();
      this.renderAbortController = null;
      this.renderSwitchInFlight = false;
      store.setRenderStarting(false);
      store.setActiveRenderBackendId(resolved);
      void this.stopRenderResources(cancelEpoch);
      logUserAction('render.backend', { from: prevBackendId, to: resolved, canceledNativeStart: true });
      offlineLogger.info('RENDER', `Canceled native render startup; switched -> ${resolved}`);
      return;
    } else if (prevBackendId === 'render-shm') {
      const stopEpoch = ++this.renderSwitchEpoch;
      store.setRenderStarting(false);
      await this.stopRenderResources(stopEpoch);
    }

    const latestStore = useAppStore.getState();
    if (latestStore.activeRenderBackendId !== resolved) {
      latestStore.setActiveRenderBackendId(resolved);
    }
    logUserAction('render.backend', { from: prevBackendId, to: resolved });
    offlineLogger.info('RENDER', `Render backend switched -> ${resolved}`);
  }

  async toggleMcuGdb(boardId: string, enabled: boolean): Promise<void> {
    try {
      const resp = await this.localEngine.mcuOpenOcdToggle({ boardId, enabled });
      if (Array.isArray(resp?.boards)) {
        useAppStore.getState().setMcuBoards(resp.boards);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      offlineLogger.warn('MCU', `mcu.openOcdToggle failed (${boardId}, ${enabled}): ${msg}`);
      useAppStore
        .getState()
        .pushToast(
          'error',
          `SWD 调试切换失败：${localizeRuntimeError(err, '请检查调试端口')}`,
          4200,
          `mcu:gdb:${boardId}`,
        );
    }
  }

  async restartMcuBoard(boardId: string): Promise<void> {
    try {
      const resp = await this.localEngine.mcuResetBoard(boardId, 'Restart');
      if (Array.isArray(resp?.boards)) {
        useAppStore.getState().setMcuBoards(resp.boards);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      offlineLogger.warn('MCU', `mcu.resetBoard failed (${boardId}): ${msg}`);
      const label = formatMcuBoardLabelZh(boardId);
      useAppStore
        .getState()
        .pushToast(
          'error',
          `${label}重启失败：${localizeRuntimeError(err, '请稍后重试')}`,
          4200,
          `mcu:board:${boardId}`,
        );
    }
  }

  async loadMcuFirmware(
    profileId: string,
    boardId: string,
    firmwarePath: string,
    mips?: number,
  ): Promise<McuBoardTelemetry[] | null> {
    const trimmedPath = firmwarePath.trim();
    if (!trimmedPath || !this.localEngine.isConnected()) return null;
    const fileName = trimmedPath.split(/[/\\]/).pop() || trimmedPath;
    logUserAction('mcu.firmware.load', {
      profileId,
      boardId,
      file: fileName,
      ...(mips !== undefined ? { mips } : {}),
    });
    const label = formatMcuBoardLabelZh(boardId);
    try {
      const resp = await this.localEngine.mcuLoadFirmware({
        profileId,
        boardId,
        firmwarePath: trimmedPath,
        ...(mips !== undefined ? { mips } : {}),
      });
      const boards = Array.isArray(resp?.boards) ? resp.boards : null;
      if (boards) {
        useAppStore.getState().setMcuBoards(boards);
        const updated = boards.find((b) => b.boardId === boardId);
        if (updated?.faultText) {
          useAppStore
            .getState()
            .pushToast(
              'error',
              `${label}固件校验失败：${localizeRuntimeError(updated.faultText, '请确认固件格式与板卡匹配')}`,
              4800,
              `mcu:board:${boardId}`,
            );
        } else {
          useAppStore
            .getState()
            .pushToast('success', `${label}固件已刷入`, 3000, `mcu:board:${boardId}`);
        }
      }
      return boards;
    } catch (err) {
      useAppStore
        .getState()
        .pushToast(
          'error',
          `${label}固件刷入失败：${localizeRuntimeError(err, '请确认固件文件有效')}`,
          4500,
          `mcu:board:${boardId}`,
        );
      return null;
    }
  }

  async restoreDefaultMcuFirmware(boardId: string): Promise<McuBoardTelemetry[] | null> {
    if (!this.localEngine.isConnected()) return null;
    logUserAction('mcu.firmware.restore', { boardId });
    const label = formatMcuBoardLabelZh(boardId);
    try {
      const resp = await this.localEngine.mcuRestoreDefaultFirmware(boardId);
      const boards = Array.isArray(resp?.boards) ? resp.boards : null;
      if (boards) {
        useAppStore.getState().setMcuBoards(boards);
        useAppStore
          .getState()
          .pushToast('success', `${label}已恢复默认固件`, 3000, `mcu:board:${boardId}`);
      }
      return boards;
    } catch (err) {
      useAppStore
        .getState()
        .pushToast(
          'error',
          `${label}恢复默认固件失败：${localizeRuntimeError(err, '请稍后重试')}`,
          4200,
          `mcu:board:${boardId}`,
        );
      return null;
    }
  }

  async clearMcuBoardStorage(boardId: string): Promise<McuBoardTelemetry[] | null> {
    if (!this.localEngine.isConnected()) return null;
    const label = formatMcuBoardLabelZh(boardId);
    try {
      const resp = await this.localEngine.mcuClearStorage(boardId);
      const boards = Array.isArray(resp?.boards) ? resp.boards : null;
      if (boards) {
        useAppStore.getState().setMcuBoards(boards);
        useAppStore
          .getState()
          .pushToast('info', `${label}已清除板载存储`, 3000, `mcu:board:${boardId}`);
      }
      return boards;
    } catch (err) {
      useAppStore
        .getState()
        .pushToast(
          'error',
          `${label}清除存储失败：${localizeRuntimeError(err, '请稍后重试')}`,
          4200,
          `mcu:board:${boardId}`,
        );
      return null;
    }
  }

  /**
   * One-way back-propagation from external GenICam / UVC device register updates (`sensors.status`)
   * into the live industrial camera `aimbotImaging` parameters without ever bouncing back `sensors.configure`.
   */
  private syncCameraLiveSettingsFromEngine(sensors: SensorsBridgeStatus): void {
    const live = sensors.cameraLiveSettings;
    if (!live) return;
    const norm = normalizeCameraLiveSettings(live);
    if (norm.revision <= 0) return;

    const sig = `${norm.width}x${norm.height}@${norm.frameRate}|${norm.exposureMs}|${norm.gainDb}|${norm.autoExposure ? 1 : 0}|${norm.streaming ? 1 : 0}`;
    if (
      norm.revision <= this.lastAppliedCameraLiveRevision &&
      sig === this.lastAppliedCameraLiveSignature
    ) {
      return;
    }

    this.lastAppliedCameraLiveRevision = Math.max(this.lastAppliedCameraLiveRevision, norm.revision);
    this.lastAppliedCameraLiveSignature = sig;

    useAppStore.getState().applyCameraLiveImaging({
      exposureMs: norm.exposureMs,
      gainDb: norm.gainDb,
      autoExposure: norm.autoExposure,
      exposureEv: norm.exposureEv,
    });
  }

  private persistAlgorithmPeripheralsPatch(patch: Partial<SensorsBridgeStatus>): void {
    const prefPatch: PersistedAlgorithmPeripheralsPrefs = {};
    if (patch.cdcSerialEnabled !== undefined) prefPatch.cdcSerialEnabled = patch.cdcSerialEnabled;
    if (patch.enabled !== undefined) prefPatch.cameraEnabled = patch.enabled;
    if (patch.mid360UdpEnabled !== undefined) prefPatch.mid360UdpEnabled = patch.mid360UdpEnabled;
    if (patch.cameraMode !== undefined) prefPatch.cameraMode = patch.cameraMode;
    if (patch.cameraWidth !== undefined) prefPatch.cameraWidth = patch.cameraWidth;
    if (patch.cameraHeight !== undefined) prefPatch.cameraHeight = patch.cameraHeight;
    if (patch.cameraFps !== undefined) prefPatch.cameraFps = Math.round(patch.cameraFps);
    if (patch.selectedWslDistro !== undefined && patch.selectedWslDistro.trim().length > 0) {
      prefPatch.selectedWslDistro = patch.selectedWslDistro.trim();
    }
    if (Object.keys(prefPatch).length > 0) {
      patchUserPreferences({ algorithmPeripherals: prefPatch });
    }
  }

  /**
   * Automatically attempts to mount peripherals whose last saved user preference is ON once their
   * runtime dependencies are available (arena + MCU mode + engine + WSL distro; MCU running for serial).
   * Fresh/default users have all 3 OFF and never trigger auto-mount.
   */
  private reconcileSavedPeripheralsAutoMount(): void {
    if (this.disposed || !this.localEngine.isConnected()) return;
    const s = useAppStore.getState();
    const inMcuArena =
      s.screen === 'arena' &&
      s.controlSource === 'mcu' &&
      s.selectedTeam !== 'spectator' &&
      s.selectedRobotId > 0;

    if (!inMcuArena) {
      this.autoMountedVisionLidarKey = null;
      this.autoMountedSerialKey = null;
      return;
    }

    if (
      !s.capabilities.localEngineConnected ||
      !s.capabilities.canBridgeWslSensors ||
      !s.lease.isSelfActiveController
    ) {
      return;
    }

    const osPlatform =
      typeof this.localEngine.getSnapshot === 'function'
        ? this.localEngine.getSnapshot()?.osPlatform
        : null;
    if (osPlatform === 'windows') {
      if (!this.wslListResolvedForConnection) return;
      if (s.sensorsStatus.availableWslDistros.length === 0) return;
    }

    const saved = readUserPreferences().algorithmPeripherals;
    const wantSerial =
      saved?.cdcSerialEnabled !== undefined
        ? saved.cdcSerialEnabled
        : Boolean(s.sensorsStatus.savedCdcSerialEnabled);
    const wantCamera =
      saved?.cameraEnabled !== undefined
        ? saved.cameraEnabled
        : Boolean(s.sensorsStatus.savedCameraEnabled);
    const wantLidar =
      saved?.mid360UdpEnabled !== undefined
        ? saved.mid360UdpEnabled
        : Boolean(s.sensorsStatus.savedMid360UdpEnabled);

    if (!wantSerial && !wantCamera && !wantLidar) {
      return;
    }

    const savedDistro = saved?.selectedWslDistro?.trim() || '';
    const validSavedDistro =
      savedDistro && s.sensorsStatus.availableWslDistros.includes(savedDistro)
        ? savedDistro
        : undefined;
    const sessionKey = `${this.engineConnectionSeq}|${s.arenaId}|${s.selectedProfileId}|${s.selectedRobotId}`;

    if (this.autoMountedVisionLidarKey !== sessionKey) {
      this.autoMountedVisionLidarKey = sessionKey;
      const patch: Partial<SensorsBridgeStatus> = {};
      if (wantCamera && !s.sensorsStatus.enabled && !s.sensorsPending.camera) {
        patch.enabled = true;
        if (saved?.cameraMode) patch.cameraMode = saved.cameraMode;
        if (saved?.cameraWidth) patch.cameraWidth = saved.cameraWidth;
        if (saved?.cameraHeight) patch.cameraHeight = saved.cameraHeight;
        if (saved?.cameraFps) patch.cameraFps = saved.cameraFps;
      }
      if (wantLidar && !s.sensorsStatus.mid360UdpEnabled && !s.sensorsPending.mid360) {
        patch.mid360UdpEnabled = true;
      }
      if (Object.keys(patch).length > 0) {
        if (validSavedDistro) patch.selectedWslDistro = validSavedDistro;
        void this.updateSensorsConfig(patch, { persist: false, emitToasts: true }).catch(() => {});
      }
    }

    if (s.mcuRuntime.phase === 'running' && this.autoMountedSerialKey !== sessionKey) {
      this.autoMountedSerialKey = sessionKey;
      if (
        wantSerial &&
        !s.sensorsStatus.cdcSerialEnabled &&
        !s.sensorsStatus.cdcSerialAttached &&
        !s.sensorsPending.serial
      ) {
        const patch: Partial<SensorsBridgeStatus> = {
          cdcSerialEnabled: true,
          ...(validSavedDistro ? { selectedWslDistro: validSavedDistro } : {}),
        };
        void this.updateSensorsConfig(patch, { persist: false, emitToasts: true }).catch(() => {});
      }
    }
  }

  async updateSensorsConfig(
    patch: Partial<SensorsBridgeStatus>,
    options?: { persist?: boolean; emitToasts?: boolean },
  ): Promise<SensorsBridgeStatus | null> {
    const detail: Record<string, unknown> = {};
    if (patch.enabled !== undefined) detail.enabled = patch.enabled;
    if (patch.mid360UdpEnabled !== undefined) detail.mid360UdpEnabled = patch.mid360UdpEnabled;
    if (patch.cdcSerialEnabled !== undefined) detail.cdcSerialEnabled = patch.cdcSerialEnabled;
    if (patch.cameraMode !== undefined) detail.cameraMode = patch.cameraMode;
    if (Object.keys(detail).length > 0) {
      logUserAction('sensors.configure', detail);
    }

    if (options?.persist !== false) {
      this.persistAlgorithmPeripheralsPatch(patch);
    }

    const tracked: Array<{ key: SensorPeripheralKey; target: boolean; seq: number }> = [];
    const trackToggle = (key: SensorPeripheralKey, target: boolean | undefined) => {
      if (target === undefined) return;
      const action: SensorPendingAction = target ? 'mounting' : 'unmounting';
      const seq = ++this.sensorConfigSeq[key];
      tracked.push({ key, target, seq });
      useAppStore.getState().setSensorPending(key, action);
    };
    trackToggle('serial', patch.cdcSerialEnabled);
    trackToggle('camera', patch.enabled);
    trackToggle('mid360', patch.mid360UdpEnabled);

    if (!this.localEngine.isConnected()) {
      for (const item of tracked) {
        if (this.sensorConfigSeq[item.key] === item.seq) {
          useAppStore.getState().setSensorPending(item.key, null);
        }
      }
      return null;
    }

    let settledStatus: SensorsBridgeStatus | null = null;
    let failure: unknown = null;
    try {
      // WSL2 auto-mount / reverse USB-IP attach may take up to 25s on cold boot; use 30s timeout.
      settledStatus = await this.localEngine.sendRequest<
        Partial<SensorsBridgeStatus>,
        SensorsBridgeStatus
      >('sensors.configure', patch, 30_000);
      return settledStatus;
    } catch (err) {
      failure = err;
      offlineLogger.warn(
        'SENSORS',
        `sensors.configure failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    } finally {
      for (const item of tracked) {
        if (this.sensorConfigSeq[item.key] === item.seq) {
          useAppStore.getState().setSensorPending(item.key, null);
        }
      }
      if (options?.emitToasts && tracked.length > 0) {
        const st = useAppStore.getState();
        const t = createLanguageTranslator(st.language);
        const latestStatus = settledStatus ?? st.sensorsStatus;
        for (const item of tracked) {
          const toast = buildSensorToggleToast(item.key, item.target, latestStatus, failure, t);
          st.pushToast(toast.kind, toast.message, toast.durationMs, toast.dedupeKey);
        }
      }
    }
  }

  /**
   * Fire-and-forget VT13 control push (`mcu.vt13`) with exact C# `McuVt13Payload` mapping.
   * Uses `sendEnvelope` (no request ID or 5s timer allocation at 60-120 Hz).
   */
  sendVt13Input(vt: Vt13ControlState, mouse?: Vt13MouseInputOverride): boolean {
    if (!this.localEngine.isConnected()) return false;
    return this.localEngine.sendVt13(mapVt13ControlStateToPayload(vt, mouse));
  }

  /** Fire-and-forget 0x0206 hurt_data notification into active MCU HIL RefereeLink. */
  sendMcuTriggerHit(payload: McuTriggerHitPayload): boolean {
    if (!this.isMcuHilActive()) return false;
    return this.localEngine.sendMcuTriggerHit({
      armorId: Math.max(0, Math.min(15, Math.trunc(payload.armorId))),
      reason: Math.max(0, Math.min(15, Math.trunc(payload.reason ?? 0))),
      hitPosXMm: clampInt16(payload.hitPosXMm),
      hitPosYMm: clampInt16(payload.hitPosYMm),
    });
  }

  /** Fire-and-forget 0x0301 Custom UI graphics clear command into active MCU HIL RefereeLink. */
  sendMcuClearCustomUi(): boolean {
    if (!this.localEngine.isConnected()) return false;
    return this.localEngine.sendMcuClearCustomUi();
  }

  sendMid360Frame(frame: Uint8Array | Mid360FrameBatch): boolean {
    if (!this.localEngine.isConnected()) return false;
    return this.localEngine.sendMid360Frame(frame);
  }

  sendPlayerAction(action: string, amount?: number, robotId?: number): boolean {
    if (!this.localEngine.isConnected()) return false;
    const resolvedRobotId = robotId ?? useAppStore.getState().selectedRobotId;
    const spawnPose =
      action === 'return-to-spawn' && resolvedRobotId > 0
        ? this.resolveSpawnPoseFn?.(resolvedRobotId) ?? null
        : null;
    return this.localEngine.sendPlayerAction(action, amount, robotId, spawnPose);
  }

  sendRefereeCommand(action: string, targetId?: number, value?: number): boolean {
    if (!this.localEngine.isConnected()) return false;
    const normalized = action.trim().toLowerCase();
    const isSpawnReset =
      normalized === 'reset' ||
      normalized === 'reset_match' ||
      normalized === 'reset-match' ||
      normalized === 'reset_robot' ||
      normalized === 'reset-robot' ||
      normalized === 'teleport_spawn' ||
      normalized === 'teleport-spawn';
    const localRobotId = useAppStore.getState().selectedRobotId;
    const spawnRobotId =
      normalized === 'reset' || normalized === 'reset_match' || normalized === 'reset-match'
        ? localRobotId
        : (targetId ?? localRobotId);
    const spawnPose =
      isSpawnReset && spawnRobotId > 0
        ? this.resolveSpawnPoseFn?.(spawnRobotId) ?? null
        : null;
    return this.localEngine.sendRefereeCommand(action, targetId, value, spawnPose);
  }

  syncLogPolicyToEngine(override?: {
    level?: LogLevel;
    maxBytes?: number;
    retentionDays?: number;
  }): boolean {
    if (!this.localEngine.isConnected()) return false;
    return this.localEngine.setLogsPolicy({
      level: override?.level ?? offlineLogger.getLevel(),
      maxTotalBytes: override?.maxBytes ?? offlineLogger.getMaxBytes(),
      retentionDays: override?.retentionDays ?? offlineLogger.getRetentionDays(),
    });
  }

  async refreshLogStats(): Promise<void> {
    try {
      const stats = await offlineLogger.getStats();
      useAppStore.getState().setLogStats(stats);
    } catch {
      // ignore storage stats errors
    }
  }

  async exportDiagnosticLogs(options?: {
    autoDownload?: boolean;
    notifyToast?: boolean;
  }): Promise<{ sizeBytes: number; files: string[]; fileName: string } | null> {
    const autoDownload = options?.autoDownload ?? true;
    const notifyToast = options?.notifyToast ?? true;
    try {
      if (autoDownload) {
        logUserAction('logs.export', { localEngine: this.localEngine.isConnected() });
      }
      const engineLogs = this.localEngine.isConnected()
        ? await this.localEngine.requestLogsBundle().catch(() => undefined)
        : undefined;
      const res = await offlineLogger.exportDiagnosticBundle(engineLogs, { autoDownload });
      await this.refreshLogStats();
      if (notifyToast) {
        useAppStore
          .getState()
          .pushToast('success', `已导出诊断日志包：${res.fileName}`, 3600, 'logs:export');
      }
      return {
        sizeBytes: res.zipBytes.byteLength,
        files: res.includedFiles,
        fileName: res.fileName,
      };
    } catch (err) {
      if (notifyToast) {
        useAppStore
          .getState()
          .pushToast('error', `日志导出失败：${localizeRuntimeError(err, '请稍后重试')}`, 4200, 'logs:export');
      }
      return null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.syncScopeSubscription();
    this.scopeSubscribed = false;
    this.wasEngineConnected = false;
    this.knownReadyEnginePort = null;
    this.pendingReadyEndpointPort = null;
    this.pendingReadyDrainScheduled = false;
    this.reconnectAfterDisconnectScheduled = false;
    this.electronProbeCompletedOnce = false;
    this.gpuInfoSynced = false;
    this.bootElectronGpuPref = null;
    this.bootElectronAdapterId = null;
    this.appliedElectronGpuPref = null;
    this.appliedElectronAdapterId = null;
    this.activeHilKey = null;
    this.wslListFetchedForConnection = false;
    this.wslListResolvedForConnection = false;
    this.autoMountedVisionLidarKey = null;
    this.autoMountedSerialKey = null;
    this.parkedAudioByHandoff = false;
    this.openedShmKey = null;
    this.renderSwitchEpoch += 1;
    this.renderAbortController?.abort();
    this.renderAbortController = null;
    this.renderSwitchInFlight = false;
    this.intentionalRenderStop = false;
    this.pendingRenderStopPromise = null;
    this.manualUpdateCheckInFlight = false;
    this.lastAppliedCameraLiveRevision = 0;
    this.lastAppliedCameraLiveSignature = '';
    this.sensorConfigSeq = { serial: 0, camera: 0, mid360: 0 };
    useAppStore.getState().clearSensorsPending();
    useAppStore.getState().setRenderStarting(false);
    setDefaultRenderEngineTransport(null);
    this.clearRetryTimer();
    this.clearHandoffTimeoutTimer();
    this.clearMcuConfigDebounceTimer();
    for (const cancel of Array.from(this.activeEnsureCancels)) {
      cancel();
    }
    this.activeEnsureCancels.clear();
    const fns = this.cleanupFns.splice(0);
    for (const fn of fns) {
      try {
        fn();
      } catch {
        // ignore listener cleanup errors
      }
    }
    this.bound = false;
  }
}
