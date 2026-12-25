/**
 * Pure data-driven 3D render abstraction layer (`IRenderBackend`).
 * Business/HUD/Sim layers MUST ONLY push `RenderFrameState` here and NEVER touch
 * Three.js, SimRender, or future wgpu internals directly.
 */

export type RenderBackendId =
  | 'three-webgpu'
  | 'three-webgl2'
  | 'simrender-shm'
  | 'wgpu-native'; // Reserved slot for future native/WebAssembly wgpu backend

export type GpuPreference = 'auto' | 'high-performance' | 'low-power';

export type QualityPreset = 'low' | 'medium' | 'high' | 'ultra';

export type CameraMode = 1 | 2 | 3 | 4 | 5; // 1=TPV, 2=FPV, 3=Orbit, 4=TacticalTop, 5=FreeFly

export type IspProfile = 'clean' | 'fpv-link' | 'hikvision-low-exp';

export interface GpuAdapterInfo {
  id: string;
  name: string;
  vendor: string;
  kind: 'discrete' | 'integrated' | 'software' | 'unknown';
  isActive?: boolean;
}

export interface CameraImagingPreset {
  /** Exposure compensation in EV (-6.0 .. +3.0). Low exposure for aimbot e.g. -3.5 EV */
  exposureEv: number;
  contrast: number;
  saturation: number;
  gamma: number;
  bloomStrength: number;
  ispProfile: IspProfile;
}

export interface RenderQualityConfig {
  preset: QualityPreset;
  renderScale: number; // 0.5 .. 1.5
  shadows: boolean;
  msaa: boolean;
  planarReflections: boolean;
  bloom: boolean;
  rayTracing: boolean; // Honored by SimRender / future wgpu; Three.js uses deterministic PBR + soft shadows
  maxFps: number; // 0 = uncapped
  gpuPreference: GpuPreference;
  selectedAdapterId: string | null;
  /** Main viewport imaging preset (shares base quality & lighting with aimbot camera) */
  mainImaging: CameraImagingPreset;
  /** Aimbot industrial camera imaging preset (shares base quality, independent exposure/ISP) */
  aimbotImaging: CameraImagingPreset;
  /** 1-click toggle to preview the industrial aimbot camera (Hikvision view) in main viewport */
  previewAimbotCamera: boolean;
  showOverheadHealthBars: boolean;
}

export const DEFAULT_RENDER_QUALITY: RenderQualityConfig = {
  preset: 'high',
  renderScale: 1.0,
  shadows: true,
  msaa: true,
  planarReflections: true,
  bloom: true,
  rayTracing: false,
  maxFps: 120,
  gpuPreference: 'high-performance',
  selectedAdapterId: null,
  mainImaging: {
    exposureEv: 0.0,
    contrast: 1.04,
    saturation: 1.0,
    gamma: 1.0,
    bloomStrength: 0.35,
    ispProfile: 'clean',
  },
  aimbotImaging: {
    exposureEv: -3.2,
    contrast: 1.25,
    saturation: 1.15,
    gamma: 0.95,
    bloomStrength: 0.15,
    ispProfile: 'hikvision-low-exp',
  },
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

export interface RenderProjectileState {
  id: number;
  ammoType: '17mm' | '42mm';
  position: Vec3Tuple;
  velocity: Vec3Tuple;
  isResting: boolean;
}

export interface RenderPropState {
  redBaseOpening: number; // 0..1
  blueBaseOpening: number;
  redBaseHp: number;
  blueBaseHp: number;
  redOutpostAngleRad: number;
  blueOutpostAngleRad: number;
  redOutpostHp: number;
  blueOutpostHp: number;
  redOutpostOwner: 'red' | 'blue';
  blueOutpostOwner: 'red' | 'blue';
  powerRuneAngleRad: number;
  powerRuneLitMask: number;
  powerRuneLockedMask: number;
  powerRuneTeam: 'none' | 'red' | 'blue';
  stationDoorOpenRed: number;
  stationDoorOpenBlue: number;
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
  mainCamera: RenderCameraPose;
  /** Optional secondary industrial aimbot camera pose (robot gimbal mount) */
  industrialCamera?: RenderCameraPose;
  robots: RenderRobotState[];
  projectiles: RenderProjectileState[];
  props: RenderPropState;
  quality: RenderQualityConfig;
}

export interface IndustrialCameraConfig {
  enabled: boolean;
  width: number;
  height: number;
  targetFps: number;
  codec: 'mjpeg' | 'h264' | 'rgba';
  jpegQuality: number; // 0.5..0.95
  exposureEv: number;
}

export interface IndustrialFramePacket {
  seq: number;
  timestampNs: bigint;
  width: number;
  height: number;
  codec: 'mjpeg' | 'h264' | 'rgba';
  payload: Uint8Array;
}

export interface RenderStats {
  backendId: RenderBackendId;
  /** Short badge label shown at top-right, e.g. "WebGPU", "WebGL2", "SimRender · D3D12" */
  backendBadge: string;
  gpuName: string;
  fps: number;
  frameTimeMs: number;
  drawCalls: number;
  triangles: number;
  activeArenaId: string;
}

export interface IIndustrialCameraSource {
  configure(config: IndustrialCameraConfig): void;
  subscribe(listener: (packet: IndustrialFramePacket) => void): () => void;
  getBandwidthMbps(): number;
}

export interface IRenderBackend {
  readonly id: RenderBackendId;
  init(canvas: HTMLCanvasElement, quality: RenderQualityConfig): Promise<void>;
  loadArena(arenaId: string, venueId: string): Promise<void>;
  ensureRobotModel(profileId: string): Promise<void>;
  setQuality(quality: RenderQualityConfig): void;
  resize(width: number, height: number, dpr: number): void;
  render(frame: RenderFrameState): void;
  getIndustrialCameraSource(): IIndustrialCameraSource | null;
  getStats(): RenderStats;
  dispose(): void;
}
