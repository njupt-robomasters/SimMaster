import type { CameraMode, RenderFrameState } from './IRenderBackend';
import type { EngineCapabilities, ControlLeaseState, SessionMode } from './EngineCapabilities';

export type ArenaId = 'lab_flat' | 'rmul2027_1v1' | 'rmul2027_3v3' | 'rmuc2027_7v7';
export type VenueId = 'default_studio' | 'none';
export type TeamSide = 'red' | 'blue' | 'spectator';
export type ControlSource = 'direct' | 'mcu';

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
  boostCap: boolean;
  cameraMode: CameraMode;
  freeFlyUp: number;
  freeFlyFast: boolean;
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
  chassisPowerWatts: number;
  chassisPowerLimitWatts: number;
  superCapEnergyRatio: number; // 0..1
  chassisCutSeconds: number;
  overpowerRemainingSeconds: number;
  respawnRemainingSeconds: number;
  respawnTotalSeconds: number;
  invulnerableSeconds: number;
  weaknessRemainingSeconds: number;
  fireLockRemainingSeconds: number;
  isAlive: boolean;
  isOnline: boolean;
  isDisabled: boolean;
  isHeatLocked: boolean;
  isRedCardEjected: boolean;
  yellowCards: number;
  screenBlockSeconds?: number;
  inSupplyZone: boolean;
  damageDealt: number;
  kills: number;
  rfidMask1: number;
  rfidMask2: number;
  buffs: Array<{ kind: number; value: number; remainingSeconds: number; totalSeconds: number }>;
}

export interface MatchTerritorySnapshot {
  team: 'red' | 'blue';
  kind: number;
  fullOwner: 'red' | 'blue';
  temporaryOwner: 'none' | 'red' | 'blue';
  captureProgressSeconds: number;
  fullControlProgressSeconds: number;
  highGroundHolder: 'none' | 'red' | 'blue';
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

export interface MatchSnapshot {
  sequence: number;
  resetSequence: number;
  arenaId: ArenaId;
  stage: MatchStage;
  phaseRemainingSeconds: number;
  elapsedSeconds: number;
  redGold: number;
  blueGold: number;
  redBaseHp: number;
  blueBaseHp: number;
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
  rune: MatchRuneSnapshot;
  customUiGraphics: SightGraphicPrimitive[];
  muzzleSpeedMps: number;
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
  canTxRateHz: number;
  canRxRateHz: number;
  uartTxBytes: number;
  uartRxBytes: number;
  faultText: string | null;
}

export interface OscilloscopeSample {
  timestampS: number;
  values: Record<string, number>;
}

export interface SensorsBridgeStatus {
  enabled: boolean;
  usbipPort: number;
  usbipListening: boolean;
  cameraMode: 'uvc-mjpeg' | 'hikvision-u3v';
  cameraWidth: number;
  cameraHeight: number;
  cameraFps: number;
  cameraSource: 'threejs-stream' | 'simrender-shm';
  cameraBandwidthMbps: number;
  cdcSerialAttached: boolean;
  mid360UdpEnabled: boolean;
  mid360TargetHost: string;
  mid360TargetPort: number;
  mid360PointsPerSec: number;
  selectedWslDistro: string;
  availableWslDistros: string[];
  lastError: string | null;
}

export interface SimPerformanceStats {
  /** Authoritative world clock speed (always 1.0 in live multiplayer) */
  worldTimeScale: number;
  /** Local robot simulation speed ratio (< 1.0 only slows local robot, never the world!) */
  localRobotTimeScale: number;
  physicsStepMs: number;
  physicsHz: number;
  isLocalSlowdownActive: boolean;
  engineBackend: 'mujoco-wasm' | 'fallback-kinematic' | 'local-dotnet-mujoco';
}

export type PlayerActionKind =
  | 'buy-ammo'
  | 'buy-hp'
  | 'confirm-respawn'
  | 'buy-respawn'
  | 'remote-ammo'
  | 'trigger-power-rune'
  | 'upright-robot'
  | 'return-to-spawn'
  | 'toggle-chassis-priority'
  | 'toggle-weapon-priority';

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
