import type { McuBackend } from './EngineCapabilities';
import type { QuatTuple, Vec3Tuple } from './IRenderBackend';
import type { McuBoardTelemetry, SightGraphicPrimitive } from './ISimulationSession';

export interface McuStartHilPayload {
  poseShmVersion?: number;
  backend?: McuBackend | null;
  gdbEnabled?: boolean | null;
  gdbPort?: number | null;
  tclPort?: number | null;
  arenaId?: string | null;
  profileId?: string | null;
  robotId?: number | null;
  boardId?: string | null;
  firmwarePath?: string | null;
  mips?: number | null;
  wheelFriction?: number | null;
  supplyVoltage?: number | null;
  batteryResistanceMilliOhm?: number | null;
  publishHz?: number | null;
  spawnPosition?: Vec3Tuple | null;
  spawnYawRad?: number | null;
  chassisUnlimitedPower?: boolean | null;
  superCapEnabled?: boolean | null;
  muzzleSpeedRangeMps?: number | null;
  ballisticDispersionDistM?: number | null;
}

export interface McuScopeSubscribePayload {
  enabled: boolean;
}

export interface McuUpdateConfigPayload {
  wheelFriction?: number | null;
  supplyVoltage?: number | null;
  batteryResistanceMilliOhm?: number | null;
  chassisUnlimitedPower?: boolean | null;
  superCapEnabled?: boolean | null;
  muzzleSpeedRangeMps?: number | null;
  ballisticDispersionDistM?: number | null;
}

export interface McuStopHilPayload {
  reason?: string | null;
}

export interface McuLoadFirmwarePayload {
  profileId?: string | null;
  boardId: string;
  firmwarePath: string;
  mips?: number | null;
}

export interface McuResetBoardPayload {
  boardId: string;
  action?: string | null;
}

export interface McuOpenOcdTogglePayload {
  enabled: boolean;
  boardId?: string | null;
  gdbPort?: number | null;
  tclPort?: number | null;
}

export interface McuVt13Payload {
  mode?: number;
  leftX?: number;
  leftY?: number;
  rightX?: number;
  rightY?: number;
  wheel?: number;
  pause?: boolean;
  fn1?: boolean;
  fn2?: boolean;
  trigger?: boolean;
  mouseX?: number;
  mouseY?: number;
  mouseZ?: number;
  mouseLeft?: boolean;
  mouseRight?: boolean;
  mouseMiddle?: boolean;
  keys?: number;
  disconnected?: boolean;
}

export interface McuTelemetryEventPayload {
  boards: McuBoardTelemetry[];
}

export interface McuMotorTelemetry {
  name: string;
  boardId: string;
  canBus: string;
  online: boolean;
  powered: boolean;
  angleRad: number;
  speedRadS: number;
  torqueNm: number;
  targetTorqueNm: number;
  commandHz: number;
  feedbackHz: number;
}

export interface HilShotEvent {
  speedMps: number;
  origin: Vec3Tuple;
  velocity: Vec3Tuple;
}

export interface McuTriggerHitPayload {
  armorId: number;
  reason?: number;
  hitPosXMm?: number;
  hitPosYMm?: number;
}

export type McuClearCustomUiPayload = Record<string, never>;

export interface McuEnergyTelemetry {
  powerW: number;
  bufferJ: number;
  capacitorJ: number;
  capacityJ: number;
  thrustScale: number;
  cutSeconds: number;
  capacitorEnabled: boolean;
  limitEnabled: boolean;
  limitW: number;
}

export interface McuBatteryTelemetry {
  openCircuitV: number;
  resistanceMilliOhm: number;
  voltageV: number;
  currentA: number;
  dropV: number;
  powerW: number;
}

export interface McuCapacitorTelemetry {
  connected: boolean;
  converterEnabled: boolean;
  busVoltageV: number;
  busCurrentA: number;
  outputCurrentA: number;
  terminalV: number;
  openCircuitV: number;
  currentA: number;
  energyJ: number;
  capacityJ: number;
  virtualBufferJ: number;
  targetPowerW: number;
}

export interface McuScopeSample {
  mcuTimeUs: number;
  /** Complete referee UART/CAN frames since the preceding 10 ms sample, in wire order. */
  refereeFrames?: number[][];
  refereeResetSequence?: number;
  position: Vec3Tuple;
  orientation: QuatTuple;
  linearVelocity: Vec3Tuple;
  angularVelocity: Vec3Tuple;
  gimbalYawRad: number;
  gimbalPitchRad: number;
  motors: McuMotorTelemetry[];
  energy: McuEnergyTelemetry;
  battery: McuBatteryTelemetry;
  capacitor: McuCapacitorTelemetry;
  launcherRateHz: number;
  lastShotSpeedMps?: number | null;
  shotCount: number;
}

export interface McuHilPosePayload {
  phase?: McuHilStatusPayload['phase'];
  rtf?: number;
  loadPct?: number;
  hostCpuPct?: number;
  cpuUsagePct?: number;
  gdbEnabled?: boolean;
  gdbBoardId?: string | null;
  gdbPort?: number;
  backend?: McuBackend | null;
  scopeSamples?: McuScopeSample[] | null;
  /** Validated 0x0301 / 0x0120 uplinks, consumed only by the active controller. */
  sentryCommands?: number[];
  sentryResetSequence?: number;
  running: boolean;
  robotId: number;
  profileId: string;
  arenaId: string;
  simTimeSec: number;
  mcuTimeUs: number;
  localRobotTimeScale: number;
  position: Vec3Tuple;
  orientation: QuatTuple;
  linearVelocity: Vec3Tuple;
  angularVelocity: Vec3Tuple;
  gimbalYawRad: number;
  gimbalPitchRad: number;
  joints: Record<string, number>;
  isGrounded: boolean;
  physicsStepMs: number;
  cpuLoadPct: number;
  systemCpuPct?: number;
  memoryMb: number;
  circuitBreakerTrips: number;
  boards: McuBoardTelemetry[];
  motors?: McuMotorTelemetry[] | null;
  shots?: HilShotEvent[] | null;
  error?: string | null;
  customUiGraphics?: SightGraphicPrimitive[] | null;
  energy?: McuEnergyTelemetry | null;
  battery?: McuBatteryTelemetry | null;
  capacitor?: McuCapacitorTelemetry | null;
  launcherSpeedMps?: number | null;
  launcherRateHz?: number | null;
  lastShotSpeedMps?: number | null;
}

export interface McuPoseShmDescriptor {
  name: string;
  version: number;
  joints: string[];
}

export interface McuPoseBridge {
  openMcuPoseShm?(descriptor: McuPoseShmDescriptor): boolean;
  pollMcuPoseShm?(): Float64Array | null;
  closeMcuPoseShm?(): void;
}

export interface McuHilStatusPayload {
  poseShm?: McuPoseShmDescriptor | null;
  running: boolean;
  arenaId: string;
  profileId: string;
  robotId: number;
  localRobotTimeScale: number;
  publishHz: number;
  backend: McuBackend | null;
  phase?: 'idle' | 'starting' | 'running' | 'stopping' | 'error';
  cpuLoadPct?: number;
  loadPct?: number;
  hostCpuPct?: number;
  cpuUsagePct?: number;
  rtf?: number;
  gdbEnabled?: boolean;
  gdbBoardId?: string | null;
  gdbPort?: number;
  tclPort?: number;
  propJointCount: number;
  activeRemoteCount: number;
  systemCpuPct?: number;
  boards: McuBoardTelemetry[];
  error?: string | null;
}
