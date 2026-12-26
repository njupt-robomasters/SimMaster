import type {
  ArenaId,
  CameraMode,
  MatchRobotSnapshot,
  MatchSnapshot,
  PeerConnectionPath,
  PlayerActionKind,
  RenderStats,
  SimPerformanceStats,
  TeamSide,
} from '@/contracts';
import type { PeerLinkBadge } from '@/ui/arena/room/meshTopologyAdapter';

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
  /** True when locally possessed robot received an incoming hit; false for outgoing shooter hits */
  incoming?: boolean;
  /** Incoming hit source kind */
  hitKind?: '17mm' | '42mm' | 'collision';
  /** Incoming damage direction relative to forward (rad, 0 = front, +pi/2 = right, pi = back, -pi/2 = left) */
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
  modules?: boolean;
  uwb?: boolean;
  marker?: boolean;
}

export type ModuleStatusState = 'online' | 'active' | 'offline' | 'fault';

export interface ModuleStatusItem11 {
  key: string;
  label: string;
  row: 0 | 1;
  state: ModuleStatusState;
  online: boolean;
}

export type OfficialBuffIconKind =
  | 'defense'
  | 'invincible'
  | 'vulnerability'
  | 'healing'
  | 'cooling'
  | 'reserve'
  | 'attack'
  | 'power'
  | 'rfid';

export interface OfficialBuffDisplayItem {
  id: string;
  icon: OfficialBuffIconKind;
  valueText: string;
  remainingSeconds: number;
  durationSeconds: number;
  detail: string;
  sustained?: boolean;
}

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

export interface ControlZoneDisplayItem {
  id: number; // 0=RedHighGround, 1=BlueHighGround, 2=CenterControlZone
  title: string;
  owner: 'red' | 'blue' | null;
  redProgressSec: number;
  blueProgressSec: number;
  redActive: boolean;
  blueActive: boolean;
  contested: boolean;
  statusText: string;
  progressSec: number;
  maxProgressSec: number;
}

export interface LargeRuneScoreState {
  /** 10-slot ring scores: group g uses [g*2, g*2+1]. 0=pending, -1=invalid/miss, 1..10=ring */
  rings: readonly number[];
  /** Number of completed groups (0..5) */
  groups: number;
  /** Minimum valid ring (1, 4, or 7 after consecutive large rune completions) */
  minimumRing: number;
  /** Remaining activation opportunities */
  opportunities?: number;
  /** Completed large rune activation count for this team */
  activatedCount?: number;
  /** Whether currently in blanking gap between groups */
  blanking?: boolean;
  /** Manual / no-timeout practice mode */
  noTimeout?: boolean;
}

export interface PenaltyScreenState {
  kind: 'yellow' | 'red';
  offenderLabel: string;
  robotName: string;
  penaltyPercent: number;
  remainingSeconds: number;
  yellowCards?: number;
  /** True when both teams receive a simultaneous yellow card (`双方黄牌`). */
  isDual?: boolean;
  /** Offending robotId (`> 0` for single-robot violation, `0` for dual yellow card). */
  offenderRobotId?: number;
  /** True when the viewed robot is the offending robot itself (`false` for teammate penalty or dual yellow). */
  isOffender?: boolean;
  /** True when the viewed robot is a teammate of the offending robot rather than the offender itself. */
  isTeammateOffender?: boolean;
}

export type HudMemberAction = 'toggle-admin' | 'transfer-host' | 'kick';

export interface ArenaHudMemberInfo {
  robotId: number;
  peerId?: string;
  publicPlayerId?: string;
  displayName: string;
  isOnline: boolean;
  isOwner?: boolean;
  isActingHost?: boolean;
  isHost?: boolean;
  canTransferHost?: boolean;
  isAdmin?: boolean;
  isSelf?: boolean;
  connectionPath?: PeerConnectionPath;
  rttMs?: number;
  linkBadge?: PeerLinkBadge;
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
  /** Optional explicit aimbot industrial camera exposure time in milliseconds */
  aimbotExposureMs?: number;
  /** Auto-aim target lock visualization state */
  autoAimLock?: AutoAimLockState;
  /** Recent hitmarker confirmation / damage indicator */
  hitMarker?: HitMarkerState | null;
  /** Pressed key codes (e.g. 'KeyW', 'Space', 'ShiftLeft', 'KeyF') */
  activeKeys?: ReadonlySet<string> | Readonly<Record<string, boolean>>;
  /** Live mouse button state */
  mouseInput?: MouseInputDisplayState;
  /** Recent global referee/system notifications (SYS feed) */
  notices?: readonly HudNoticeEntry[];
  /** Optional robot inter-comm / warning events (BOT feed) */
  robotNotices?: readonly HudNoticeEntry[];
  /** Optional live member directory mapped by robotId */
  membersByRobotId?: ReadonlyMap<number, ArenaHudMemberInfo>;
  /** Optional override for Power Rune F-key hold progress (0..1) */
  powerRuneHoldProgress?: number;
  /** Optional Large Power Rune 5-group hit ring table state */
  largeRuneDetails?: LargeRuneScoreState | null;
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
  /** Optional chassis buffer energy override in Joules (0..60 J) */
  bufferEnergyJ?: number;
  /** Optional supercapacitor capacity override in Joules (default 2000 J) */
  superCapCapacityJ?: number;
  /** Optional module link status override */
  moduleLinks?: Partial<HudTelemetryLinks>;
  /** Whether the local client is currently in direct control */
  isLocalController?: boolean;
  /** Whether the local user has Host/Admin referee & scoreboard-edit privileges (defaults to true in solo/local) */
  canManageRoom?: boolean;
  /** Whether the session is currently in a multiplayer room (defaults to false) */
  isMultiplayer?: boolean;
  /** Whether the bottom-right minimap is expanded (`true`) or collapsed into its compact toggle bar (`false`). Never hides rightDockSlot/HudConsole. */
  showMinimap?: boolean;
  /** Bidirectional sync callback invoked whenever the minimap collapse/expand control is clicked. */
  onShowMinimapChange?: (show: boolean) => void;
  /** Whether to render OfficialMouseInputStrip beneath minimap when no rightDockBottomSlot is given (default true) */
  showMouseStrip?: boolean;
  /** Whether to render top-right render backend/FPS/RTT capsule (default true; set false when GlobalTopChromeView owns top-right) */
  showTopRightStats?: boolean;
  /** Whether minimap panel is initially collapsed */
  defaultMinimapCollapsed?: boolean;
  /** Whether top scoreboard bar is initially collapsed */
  defaultTopBarCollapsed?: boolean;
  /** Optional penalty screen override (yellow 5s block / red card ejection) */
  penaltyState?: PenaltyScreenState | null;
  /** Optional 3V3 control zones override */
  controlZones?: readonly ControlZoneDisplayItem[];
  /** Optional outpost rebuild counts */
  redOutpostRebuilds?: number;
  blueOutpostRebuilds?: number;
  /** Force settlement stage for preview/testing */
  settlementStageOverride?: 1 | 2;
  /** Callbacks */
  onPlayerAction?: (action: PlayerActionKind, amount?: number) => void;
  onRefereeAction?: (action: string, targetRobotId?: number, value?: number) => void;
  onScoreEdit?: (target: ScoreboardEditTarget, value: number, extraValue?: number) => void;
  onMemberAction?: (action: HudMemberAction, robotId: number, peerId?: string) => void;
  onSelectPracticeRune?: (isLarge: boolean) => void;
  onAttachRobot?: (robotId: number) => void;
  onMinimapPing?: (worldX: number, worldY: number, arenaId: ArenaId) => void;
  onTacticalMove?: (worldX: number, worldY: number, arenaId: ArenaId) => void;
  onSupplyModalChange?: (mode: SupplyModalMode) => void;
  onQuickKeyAction?: (code: string) => void;
  onRematch?: () => void;
  onReturnToLobby?: () => void;
  onCloseSettlement?: () => void;
  onToggleAimbotPreview?: () => void;
  /** Extra top-left content slot (e.g. room capsule or settings trigger) */
  topLeftSlot?: React.ReactNode;
  /** Extra bottom-right dock slot above minimap (e.g. HudConsole) */
  rightDockSlot?: React.ReactNode;
  /** Extra bottom-right dock slot below minimap (e.g. external OfficialMouseInputStrip) */
  rightDockBottomSlot?: React.ReactNode;
  /** Helper to resolve self snapshot directly when needed */
  resolveRobotSnapshot?: (robotId: number) => MatchRobotSnapshot | undefined;
}
