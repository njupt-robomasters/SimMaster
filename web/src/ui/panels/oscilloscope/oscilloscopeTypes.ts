export type ScopeTabId = 'waveform' | 'indicators';

export type RefereeSignalCategoryId =
  | 'robot_status'
  | 'power_heat'
  | 'projectile_economy'
  | 'match_buff'
  | 'motor_chassis';

export interface RefereeSignalCategory {
  id: RefereeSignalCategoryId;
  label: string;
  packetTag: string;
}

export interface RefereeSignalSubgroup {
  id: string;
  categoryId: RefereeSignalCategoryId;
  label: string;
}

export interface RefereeSignalDef {
  /** Stable unique signal key (e.g. `ref.0x0201.current_HP`) */
  id: string;
  categoryId: RefereeSignalCategoryId;
  subgroupId: string;
  /** Official 2027 Referee English protocol field name (or motor telemetry field) */
  fieldName: string;
  /** Concise Chinese label shown alongside the official English field name */
  zhLabel: string;
  packetCode: string;
  unit: string;
  precision: number;
  defaultColor: string;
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

export type RobotMarkerCategory = 'sensor' | 'gimbal' | 'motor' | 'weapon' | 'armor';

export interface RobotMarkerItem {
  id: string;
  category: RobotMarkerCategory;
  label: string;
  subtitle: string;
  link: string;
  /** Local offset in robot base frame, MuJoCo right-handed Z-up meters */
  localXyz: [number, number, number];
  color: string;
}

export type Vec3Like = { x: number; y: number; z: number } | readonly [number, number, number];

export interface ProjectedRobotMarker {
  marker: RobotMarkerItem;
  worldXyz: [number, number, number];
  screenX: number;
  screenY: number;
  depthM: number;
  labelX: number;
  labelY: number;
  alignRight: boolean;
}
