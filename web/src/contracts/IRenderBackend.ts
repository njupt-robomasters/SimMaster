/**
 * Pure data-driven 3D render abstraction layer (`IRenderBackend`).
 * Business/HUD/Sim layers MUST ONLY push `RenderFrameState` here and NEVER touch
 * Three.js, native render, or future wgpu internals directly.
 */

export type RenderBackendId =
  | 'three-webgpu'
  | 'three-webgl2'
  | 'render-shm'
  | 'wgpu-native'; // Reserved slot for future native/WebAssembly wgpu backend

export type GpuPreference = 'auto' | 'high-performance' | 'low-power';

/** Preserve native hardware identity as text. Numeric desktop IDs may exceed JS integer precision. */
export function isNativeAdapterId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (/^vulkan:[0-9a-f]{32}$/.test(value)) return true;
  const decimal = /^(?:dxgi|metal):([1-9][0-9]{0,19})$/.exec(value)?.[1];
  return !!decimal && (decimal.length < 20 || decimal <= '18446744073709551615');
}

export type QualityPreset = 'low' | 'medium' | 'high' | 'ultra';

export type CameraMode = 1 | 2 | 3 | 4 | 5; // 1=FPV, 2=TPV, 3=Broadcast, 4=TopDown, 5=FreeFly

export type RobotPlateFinish = 'carbon' | 'matte' | 'green' | 'amber';

export type RobotCncFinish = 'anodized' | 'raw';

export type IspProfile = 'clean' | 'fpv-link' | 'hikvision-low-exp' | 'custom';

export interface GpuAdapterInfo {
  id: string;
  name: string;
  vendor: string;
  kind: 'discrete' | 'integrated' | 'software' | 'unknown';
  isActive?: boolean;
  hwRtCapable?: boolean;
}

export interface CameraImagingPreset {
  /** Auto exposure toggle (true for Broadcast / FPV auto-EV, false for manual shutter+gain / Hikvision) */
  autoExposure?: boolean;
  /** Exposure compensation in EV (-3.0 .. +3.0 in AE, or equivalent EV in manual). Low exposure for aimbot e.g. -3.0 EV */
  exposureEv: number;
  /** Real industrial camera exposure time in milliseconds (0.1 .. 30.0 ms). */
  exposureMs?: number;
  /** Sensor analog/digital gain in dB (0.0 .. 24.0 dB). */
  gainDb?: number;
  /** Linear white balance temperature shift (-0.30 .. +0.30). */
  temperature?: number;
  /** Linear white balance green/magenta tint shift (-0.20 .. +0.20). */
  tint?: number;
  contrast: number;
  saturation: number;
  gamma: number;
  bloomStrength: number;
  /** Peak-channel HDR bloom extraction threshold (0.10 .. 4.00). */
  bloomThreshold?: number;
  ispProfile: IspProfile;
}

/** Standard Hikvision industrial camera exposure conversion (16.0 ms, 0 dB ≈ 0 EV; 2.0 ms, 0 dB = -3.0 EV). */
export function exposureMsToEv(exposureMs: number, gainDb = 0): number {
  const safeMs = Number.isFinite(exposureMs)
    ? Math.min(30.0, Math.max(0.1, exposureMs))
    : 2.0;
  const safeGainDb = Number.isFinite(gainDb)
    ? Math.min(24.0, Math.max(0.0, gainDb))
    : 0.0;
  return Number((Math.log2(safeMs / 16.0) + safeGainDb / 6.0206).toFixed(3));
}

/** Inverse conversion from exposure EV to Hikvision industrial camera milliseconds (clamped [0.1, 30.0]). */
export function exposureEvToMs(exposureEv: number): number {
  const safeEv = Number.isFinite(exposureEv) ? exposureEv : -3.0;
  const clampedMs = Math.min(30.0, Math.max(0.1, 16.0 * Math.pow(2, safeEv)));
  return Number(clampedMs.toFixed(2));
}

export interface RobotAppearanceConfig {
  /** Optional procedural robot plate surface finish (defaults to carbon weave) */
  plateFinish?: RobotPlateFinish;
  /** Optional procedural robot CNC metal finish (defaults to dark anodized) */
  cncFinish?: RobotCncFinish;
}

export interface RenderQualityConfig {
  preset: QualityPreset;
  renderScale: number; // 0.5 .. 1.5
  shadows: boolean;
  msaa: boolean;
  planarReflections: boolean;
  /** Software simulated ray-tracing upgrade on Three.js (WebGPU & WebGL2): roughness-aware soft floor reflections, grazing Fresnel sheen, higher-res soft contact shadows & GI bounce */
  simulatedRayTracing?: boolean;
  bloom: boolean;
  rayTracing: boolean; // Honored by native render / future wgpu hardware ray tracing
  maxFps: number; // 0 = uncapped
  /** Browser/Chromium power hint, independent of the native adapter. */
  gpuPreference: GpuPreference;
  /** Stable DXGI LUID, Vulkan device UUID or Metal registry ID. Null requests automatic selection. */
  selectedAdapterId: string | null;
  /** Main viewport imaging preset (shares base quality & lighting with aimbot camera) */
  mainImaging: CameraImagingPreset;
  /** Aimbot industrial camera imaging preset (shares base quality, independent exposure/ISP) */
  aimbotImaging: CameraImagingPreset;
  /** Industrial aimbot camera exposure time in milliseconds (0.1 .. 30.0 ms, synced with aimbotImaging.exposureEv) */
  aimbotExposureMs?: number;
  /** Toggle to preview the industrial aimbot camera (Hikvision view) in main viewport */
  previewAimbotCamera: boolean;
  showOverheadHealthBars: boolean;
  /** Optional vertical camera field-of-view in degrees (45..105, defaults to 68) */
  cameraFovDeg?: number;
}

export const DEFAULT_RENDER_QUALITY: RenderQualityConfig = {
  preset: 'high',
  renderScale: 1.0,
  shadows: true,
  msaa: true,
  planarReflections: true,
  simulatedRayTracing: false,
  bloom: true,
  rayTracing: false,
  maxFps: 60,
  gpuPreference: 'high-performance',
  selectedAdapterId: null,
  mainImaging: {
    autoExposure: true,
    exposureEv: 0.065,
    exposureMs: 10.0,
    gainDb: 0.0,
    temperature: -0.029,
    tint: 0.012,
    gamma: 1.03,
    contrast: 1.035,
    saturation: 1.08,
    bloomStrength: 0.085,
    bloomThreshold: 2.55,
    ispProfile: 'clean',
  },
  aimbotImaging: {
    autoExposure: false,
    exposureEv: -3.0,
    exposureMs: 2.0,
    gainDb: 0.0,
    temperature: 0.0,
    tint: 0.0,
    gamma: 1.0,
    contrast: 1.0,
    saturation: 1.0,
    bloomStrength: 0.035,
    bloomThreshold: 2.55,
    ispProfile: 'hikvision-low-exp',
  },
  aimbotExposureMs: 2.0,
  previewAimbotCamera: false,
  showOverheadHealthBars: true,
};

/** 2027 LI01 mutually exclusive tail LED indicator states */
export const enum RobotLedState {
  Normal = 0,
  Buff = 1,
  Invulnerable = 2,
  CriticalOffline = 3,
  Off = 4,
  Warning = 5,
  Healing = 6,
  Respawning = 7,
  Penalty = 8,
}

export interface Vec3Tuple {
  x: number;
  y: number;
  z: number;
}

export interface QuatTuple {
  x: number;
  y: number;
  z: number;
  w: number;
}

export interface RenderRobotState {
  robotId: number; // 2027 official ID (1..11 red, 101..111 blue)
  team: 'red' | 'blue';
  profileId: string; // e.g. 'wheel_leg', 'tunnel_sentry'
  stickerNumber: number; // 1,2,3,4,5,7
  /** World pose in MuJoCo right-handed Z-up meters */
  position: Vec3Tuple;
  orientation: QuatTuple;
  /** Named joint angles (rad) or slides (m) matching robot.json syncJoints */
  joints: Record<string, number>;
  gimbalYawRad: number;
  gimbalPitchRad: number;
  hp: number;
  maxHp: number;
  hpRatio: number;
  respawnProgress: number; // 0..1
  ledState: RobotLedState;
  isLocalPlayer: boolean;
  isAlive: boolean;
  /** True if the robot visual asset is still streaming -> render lightweight wireframe placeholder */
  isPlaceholder?: boolean;
}

/** Per-view floor display limits. Never bound live simulation, damage or network state. */
export const RESTING_PROJECTILE_BUDGET = { 17: 768, 42: 256 } as const;

export interface RenderProjectileState {
  id: number;
  /** Simulated time since launch at this position. Zero is the muzzle, before any flight. */
  ageSeconds: number;
  caliberMm: 17 | 42;
  /** UV phosphor for 17 mm and translucent luminous 42 mm ammunition. */
  luminous: boolean;
  position: Vec3Tuple;
  velocity: Vec3Tuple;
  isResting: boolean;
}

/** Off, own team, opposing team, green, white. */
type CoreLightColor = 0 | 1 | 2 | 3 | 4;
export type CoreLightColors = readonly [scale: CoreLightColor, strips: CoreLightColor, mark: CoreLightColor];

export interface RenderPropState {
  redBaseOpening: number; // 0..1
  blueBaseOpening: number;
  redBaseHp: number;
  blueBaseHp: number;
  redOutpostAngleRad: number;
  blueOutpostAngleRad: number;
  /** Instantaneous signed speed, including the coast-down interval after a referee stop. */
  redOutpostAngularSpeedRadS?: number;
  blueOutpostAngularSpeedRadS?: number;
  redOutpostSpinning?: boolean;
  blueOutpostSpinning?: boolean;
  redOutpostHp: number;
  blueOutpostHp: number;
  redOutpostOwner: 'red' | 'blue';
  blueOutpostOwner: 'red' | 'blue';
  powerRuneAngleRad: number;
  powerRuneDirection?: -1 | 0 | 1;
  powerRuneLitMask: number;
  powerRuneLockedMask: number;
  powerRuneTeam: 'none' | 'red' | 'blue';
  stationDoorOpenRed: number;
  stationDoorOpenBlue: number;
  /** Optional vertical base crown offset in millimeters (matching native RenderPropState) */
  redBaseCrownOffsetMm?: number;
  blueBaseCrownOffsetMm?: number;
  /** Optional 6-DOF tech core joints (degrees for revolute, mm for lift) */
  redCoreTurnDeg?: number;
  blueCoreTurnDeg?: number;
  redCoreJoints?: Partial<
    Record<'shoulder' | 'elbow' | 'wrist' | 'yaw' | 'spin' | 'roll' | 'lift' | 'pitch', number>
  >;
  blueCoreJoints?: Partial<
    Record<'shoulder' | 'elbow' | 'wrist' | 'yaw' | 'spin' | 'roll' | 'lift' | 'pitch', number>
  >;
  /** Optional Tech Core assembly stage (0..8), level (0..4), and target roll angle (deg) */
  redCoreStage?: number;
  blueCoreStage?: number;
  redCoreLevel?: number;
  blueCoreLevel?: number;
  redCoreTargetDeg?: number;
  blueCoreTargetDeg?: number;
  /** [X, Y, Z, yaw, pitch, roll], in mm and degrees. The joint angles are already solved. */
  redCorePose?: readonly number[];
  blueCorePose?: readonly number[];
  redCoreColor?: CoreLightColors;
  blueCoreColor?: CoreLightColors;
  /** Optional power rune large mode & hit progress (0..5) */
  powerRuneLargeMode?: boolean;
  powerRuneProgress?: number;
  /** Optional independent per-team Power Rune visual states (RMUC §5.6.3 simultaneous Red & Blue activation) */
  redPowerRuneStage?: number;
  redPowerRuneLitMask?: number;
  redPowerRuneLockedMask?: number;
  redPowerRuneLargeMode?: boolean;
  redPowerRuneProgress?: number;
  bluePowerRuneStage?: number;
  bluePowerRuneLitMask?: number;
  bluePowerRuneLockedMask?: number;
  bluePowerRuneLargeMode?: boolean;
  bluePowerRuneProgress?: number;
}

export interface RenderCameraPose {
  /** World eye position in Z-up meters */
  position: Vec3Tuple;
  /** World look target in Z-up meters */
  target: Vec3Tuple;
  /** World up vector in Z-up */
  up: Vec3Tuple;
  fovDeg: number;
  nearM: number;
  farM: number;
}

export interface RenderFrameState {
  timestampMs: number;
  arenaId: string;
  venueId: string;
  cameraMode: CameraMode;
  /** Robot used for camera mounts, including a spectator target. Grants no local control. */
  viewedRobotId?: number;
  mainCamera: RenderCameraPose;
  /** Optional secondary industrial aimbot camera pose (robot gimbal mount) */
  industrialCamera?: RenderCameraPose;
  robots: RenderRobotState[];
  projectiles: readonly RenderProjectileState[];
  props: RenderPropState;
  quality: RenderQualityConfig;
}

export interface IndustrialCameraConfig {
  enabled: boolean;
  width: number;
  height: number;
  targetFps: number;
  codec: 'mjpeg' | 'h264' | 'rgba' | 'bayer_rg8';
  jpegQuality: number; // 0.5..0.95
  exposureEv: number;
  /** When true in raw ('rgba' / 'bayer_rg8') mode, subscribers consume packet.payload synchronously (zero per-frame clone). */
  reusePayloadBuffer?: boolean;
}

export interface IndustrialFramePacket {
  seq: number;
  timestampNs: bigint;
  width: number;
  height: number;
  codec: 'mjpeg' | 'h264' | 'rgba' | 'bayer_rg8';
  payload: Uint8Array;
}

export interface RenderStats {
  backendId: RenderBackendId;
  /** Short badge label shown at top-right, e.g. "WebGPU", "WebGL2", "Render · D3D12" */
  backendBadge: string;
  gpuName: string;
  /** API that reported this context’s adapter, when exposed by the driver. */
  gpuSource?: string;
  fps: number;
  /** Frame-to-frame interval in ms (e.g. ~16.67 ms at 60 FPS). */
  frameTimeMs: number;
  /** Real GPU utilization percentage (0..100) from native/desktop telemetry when available. */
  gpuUtilizationPct?: number | null;
  /** Real measured per-frame render work duration in ms (distinct from frame-to-frame interval). */
  renderWorkMs?: number | null;
  drawCalls: number;
  triangles: number;
  activeArenaId: string;
}

export interface IIndustrialCameraSource {
  configure(config: IndustrialCameraConfig): void;
  /** Sources that receive a complete SMIC packet may lend its validated bytes to a synchronous consumer. */
  subscribe(listener: (packet: IndustrialFramePacket, smic?: Uint8Array) => void): () => void;
  getBandwidthMbps(): number;
}

/** Fraction of arena asset decode and assembly work completed, before shader compilation. */
export type RobotModelProgress = (phase: 'loading' | 'decoding' | 'ready' | 'failed') => void;

export type ArenaDecodeProgress = (fraction01: number, currentFile: string) => void;

export interface IRenderBackend {
  readonly id: RenderBackendId;
  init(canvas: HTMLCanvasElement, quality: RenderQualityConfig): Promise<void>;
  loadArena(arenaId: string, venueId: string, onDecode?: ArenaDecodeProgress): Promise<void>;
  ensureRobotModel(profileId: string, onProgress?: RobotModelProgress): Promise<void>;
  /** Retire the previous package and its pending decode when a profile is replaced. */
  invalidateRobotModel?(profileId: string): void;
  setRobotAppearance?(appearance: RobotAppearanceConfig): void;
  /** Prepare expensive targets offscreen. Commit with setQuality at the next draw. */
  prepareQuality?(quality: RenderQualityConfig, signal: AbortSignal): Promise<void>;
  setQuality(quality: RenderQualityConfig): void;
  resize(width: number, height: number, dpr: number): void;
  render(frame: RenderFrameState): void;
  /** Asynchronous presenters must confirm that this surface contains a valid frame. */
  hasPresentedFrame?(): boolean;
  /** A newer asset root permanently superseded this instance. Its last image is display-only. */
  isSuperseded?(): boolean;
  /** The last image can no longer be shown, even while waiting for a new camera frame. */
  isPresentationLost?(): boolean;
  /** Signals a terminal fault on this instance. Never fired for intentional disposal. */
  onDeviceLost?(listener: (error: Error) => void): () => void;
  getIndustrialCameraSource(): IIndustrialCameraSource | null;
  getStats(): RenderStats;
  dispose(): void;
}
