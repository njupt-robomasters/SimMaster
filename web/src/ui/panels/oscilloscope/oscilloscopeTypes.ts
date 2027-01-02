export type ScopeTabId = 'waveform' | 'indicators';

export type ScopeCategoryId = 'referee' | 'motor' | 'battery' | 'capacitor';

export type ScopeWireType =
  | 'uint8'
  | 'uint16'
  | 'uint32'
  | 'uint64'
  | 'int16'
  | 'float32'
  | 'bitfield'
  | 'bool';

export type ScopeQuantizeRounding = 'round' | 'ceil' | 'trunc';

export interface ScopeCategoryDef {
  id: ScopeCategoryId;
  label: string;
}

export interface ScopePacketDef {
  /** Stable unique packet/group ID (e.g. `0x0001`, `0x0201`, `chassis_wheels`) */
  id: string;
  categoryId: ScopeCategoryId;
  /** Official hex command ID for referee packets (e.g. `0x0001`) */
  packetHex?: string;
  /** Official English packet or group name (e.g. `game_status`, `robot_status`) */
  englishName?: string;
  /** Official Chinese packet or group name (e.g. `比赛状态数据`) */
  zhName: string;
  /** Concise English packet or group title (e.g. `Game Status`) */
  enName?: string;
  /** Formatted 2nd-dropdown label: `中文名 (0xXXXX 英文名)` for referee packets */
  displayLabel: string;
  /** Cadence badge matching Native diagnostics (e.g. `周期 · 10 Hz`, `触发报文`) */
  cadenceLabel: string;
  /**
   * Discrete downlink frequency in Hz matching native `RefereeLink.cs` Schedule:
   * - Positive integer (`1`, `3`, `10`): periodic zero-order hold at `hz`.
   * - `0`: event-triggered packet (holds last transmitted value until event occurs).
   * - `undefined`: real-time continuous telemetry (motor / battery / capacitor).
   */
  hz?: number;
  /** Event-triggered packet indicator */
  triggered?: boolean;
}

export interface RefereeSignalDef {
  /** Stable unique signal key (e.g. `ref.0x0201.current_HP`) */
  id: string;
  categoryId: ScopeCategoryId;
  packetId: string;
  /** Official 2027 Referee English protocol field name (or telemetry key) */
  fieldName: string;
  /** Concise Chinese label shown in the picker and active channel list */
  zhLabel: string;
  /** Concise English label shown in `en-US` locale */
  enLabel?: string;
  /** Only referee packets have a command ID and a binary wire type. */
  packetCode?: string;
  wireType?: ScopeWireType;
  /** Optional rounding rule matching native `RefereeLink.Downlink.cs` (defaults to away-from-zero `'round'`) */
  quantizeRounding?: ScopeQuantizeRounding;
  /** Optional bitmask applied after integer quantization (e.g. 4-bit `0x0F`) */
  bitMask?: number;
  /** Optional bitfield upper clamp (e.g. 11-bit `2047`) */
  maxValue?: number;
  unit: string;
  precision: number;
  /** Optional aliases accepted when reading legacy OscilloscopeSample.values keys */
  legacySampleKeys?: readonly string[];
  /** Optional multiplier applied when reading a legacy key (e.g. supercap % -> buffer J) */
  legacyScale?: number;
}

export interface SelectedScopeChannel {
  signalId: string;
  visible: boolean;
  color: string;
}

export interface ResolvedScopeChannel extends SelectedScopeChannel {
  signal: RefereeSignalDef;
}

export type RobotMarkerCategory = 'referee' | 'actuators' | 'electronics';

export type RobotMarkerShape =
  | 'origin'
  | 'camera-fov'
  | 'lidar-360'
  | 'armor'
  | 'motor'
  | 'module';

export type RobotMarkerMountFrame = 'base' | 'gimbal-yaw' | 'gimbal-pitch';

export interface RobotMarkerPose6Dof {
  /** World or base-frame XYZ coordinates in meters (right-handed Z-up) */
  xyz: [number, number, number];
  /** Intrinsic Z-Y'-X'' Euler angles [roll, pitch, yaw] in degrees */
  rpyDeg: [number, number, number];
}

export interface RobotMarkerItem {
  id: string;
  category: RobotMarkerCategory;
  shape: RobotMarkerShape;
  /** Concise Chinese display name */
  label: string;
  /** Exact link or joint English identifier shown alongside Chinese label */
  link: string;
  /** Optional secondary subtitle */
  subtitle?: string;
  /** Physical parent link from manifest (e.g. `base_link`, `gimbal_yaw_link`, `gimbal_pitch_link`) */
  mountLink?: string;
  /** Kinematic frame governing live pose updates */
  mountFrame?: RobotMarkerMountFrame;
  /** Local offset in robot base frame (standing pose), MuJoCo right-handed Z-up meters */
  localXyz: [number, number, number];
  /** Local orientation [roll, pitch, yaw] in degrees relative to its kinematic frame */
  localRpyDeg?: [number, number, number];
  /** Outward unit normal in local base frame (for armor plates) */
  normalLocal?: [number, number, number];
  /** Armor plate dimensions [widthM, heightM] */
  plateSizeM?: [number, number];
  /** Joint rotation axis in local kinematic frame (for motors/actuators) */
  axisLocal?: [number, number, number];
  /** Vertical FOV in degrees (for camera-fov) */
  fovDeg?: number;
  /** Camera aspect ratio width / height (4/3 industrial, 16/9 FPV) */
  aspectRatio?: number;
  /** Vertical FOV bounds [minElevDeg, maxElevDeg] (for lidar-360, e.g. [-7, 52]) */
  lidarElevDeg?: [number, number];
  color: string;
}

export type Vec3Like = { x: number; y: number; z: number } | readonly [number, number, number];

export interface QuatLike {
  x: number;
  y: number;
  z: number;
  w: number;
}

export interface ProjectedRobotMarker {
  marker: RobotMarkerItem;
  worldXyz: [number, number, number];
  worldRpyDeg: [number, number, number];
  screenX: number;
  screenY: number;
  depthM: number;
  labelX: number;
  labelY: number;
  alignRight: boolean;
}
