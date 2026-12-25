import type {
  ArenaId,
  CameraMode,
  MatchRobotSnapshot,
  MatchSnapshot,
  PlayerActionKind,
  RenderStats,
  SimPerformanceStats,
  TeamSide,
} from '@/contracts';

export type HudNoticeTone = 'info' | 'success' | 'warning' | 'error';

export interface HudNoticeEntry {
  id: number | string;
  timestamp24h: string;
  message: string;
  tone: HudNoticeTone;
}

export interface MouseInputDisplayState {
  left: boolean;
  middle: boolean;
  right: boolean;
  connected?: boolean;
  triggerLabel?: string;
  controlLabel?: string;
}

export interface MinimapRobotPose {
  robotId: number;
  team: 'red' | 'blue';
  x: number; // MuJoCo Z-up meters
  y: number; // MuJoCo Z-up meters
  yawRad: number; // Z-up chassis yaw (rad, 0 = +X, CCW toward +Y)
  gimbalYawRad?: number;
  isAlive: boolean;
  isLocalPlayer?: boolean;
}

export interface MinimapPing {
  id: number;
  x: number; // MuJoCo Z-up meters
  y: number; // MuJoCo Z-up meters
  team: TeamSide;
  label?: string;
  createdAtMs: number;
  ttlMs?: number;
}

export interface AutoAimLockState {
  locked: boolean;
  targetRobotId?: number;
  distanceM?: number;
  /** Normalized offset relative to viewport center (-0.5..0.5) */
  offsetXNorm?: number;
  offsetYNorm?: number;
  /** Bracket radius in virtual 1920x1080 pixels */
  bracketSizePx?: number;
}

export interface HitMarkerState {
  /** Monotonic timestamp (ms) when hit occurred */
  timestampMs: number;
  isKill?: boolean;
  /** Incoming damage direction relative to forward (rad, 0 = front) */
  relativeAngleRad?: number;
}

export interface PendingDeliveryState {
  kind: 'ammo' | 'hp';
  remainingSeconds: number;
  totalSeconds: number;
  amount: number;
}

export type SupplyModalMode = 'none' | 'ammo' | 'hp' | 'respawn';

export interface HudTelemetryLinks {
  robot: boolean;
  radio: boolean;
  video: boolean;
  customClient: boolean;
  rfid: boolean;
  chassis: boolean;
  gimbal: boolean;
  shooter: boolean;
  power: boolean;
  heatOk: boolean;
}

export interface ArenaHudMemberInfo {
  robotId: number;
  displayName: string;
  isOnline: boolean;
  isHost?: boolean;
  isAdmin?: boolean;
  rttMs?: number;
}

export interface ArenaHudRootProps {
  snapshot: MatchSnapshot;
  viewerTeam: TeamSide;
  localRobotId: number | null;
  attachedRobotId?: number | null;
  cameraMode: CameraMode;
  renderStats: RenderStats;
  perf: SimPerformanceStats;
  /** Average/local network round-trip latency in ms */
  rttMs?: number;
  /** 0=official, 1=team, 2=all */
  minimapVisibility: number;
  /** Optional enemy robot IDs currently revealed by radar/official spotting */
  spottedRobotIds?: ReadonlySet<number>;
  /** Live Z-up robot poses for minimap rendering */
  minimapRobots?: readonly MinimapRobotPose[];
  /** Self camera/observer Z-up position & yaw for minimap frustum cone */
  observerPose?: { x: number; y: number; yawRad: number };
  /** Active tactical pings on minimap */
  minimapPings?: readonly MinimapPing[];
  /** Show crosshair/reticle in FPV */
  showCrosshair?: boolean;
  /** Low-exposure industrial aimbot camera preview state */
  previewAimbotCamera?: boolean;
  /** Aimbot camera exposure compensation readout (EV) */
  aimbotExposureEv?: number;
  /** Auto-aim target lock visualization state */
  autoAimLock?: AutoAimLockState;
  /** Recent hitmarker confirmation / damage indicator */
  hitMarker?: HitMarkerState | null;
  /** Pressed key codes (e.g. 'KeyW', 'Space', 'ShiftLeft', 'KeyF') */
  activeKeys?: ReadonlySet<string> | Readonly<Record<string, boolean>>;
  /** Live mouse button state */
  mouseInput?: MouseInputDisplayState;
  /** Recent global referee/system notifications */
  notices?: readonly HudNoticeEntry[];
  /** Optional live member directory mapped by robotId */
  membersByRobotId?: ReadonlyMap<number, ArenaHudMemberInfo>;
  /** Optional override for Power Rune F-key hold progress (0..1) */
  powerRuneHoldProgress?: number;
  /** Optional active resupply delivery countdown */
  pendingDelivery?: PendingDeliveryState | null;
  /** Active O / H / F1 modal */
  activeSupplyModal?: SupplyModalMode;
  /** Team shared 17mm ammo purchase quota total (default 1000) */
  teamAmmoQuotaTotal?: number;
  /** Team shared 17mm ammo purchased so far */
  teamAmmoQuotaUsed?: number;
  /** Out-of-combat remaining seconds override (seconds) */
  outOfCombatSeconds?: number;
  /** Optional module link status override */
  moduleLinks?: Partial<HudTelemetryLinks>;
  /** Whether the local client is currently in direct control */
  isLocalController?: boolean;
  /** Whether minimap panel is initially collapsed */
  defaultMinimapCollapsed?: boolean;
  /** Whether top scoreboard bar is initially collapsed */
  defaultTopBarCollapsed?: boolean;
  /** Force settlement stage for preview/testing */
  settlementStageOverride?: 1 | 2;
  /** Callbacks */
  onPlayerAction?: (action: PlayerActionKind, amount?: number) => void;
  onAttachRobot?: (robotId: number) => void;
  onMinimapPing?: (worldX: number, worldY: number, arenaId: ArenaId) => void;
  onSupplyModalChange?: (mode: SupplyModalMode) => void;
  onQuickKeyAction?: (code: string) => void;
  onRematch?: () => void;
  onReturnToLobby?: () => void;
  onToggleAimbotPreview?: () => void;
  /** Extra top-left content slot (e.g. room capsule or settings trigger) */
  topLeftSlot?: React.ReactNode;
  /** Extra bottom-right dock slot above/beside minimap (e.g. referee controls) */
  rightDockSlot?: React.ReactNode;
  /** Helper to resolve self snapshot directly when needed */
  resolveRobotSnapshot?: (robotId: number) => MatchRobotSnapshot | undefined;
}
