import type {
  ControlLeaseState,
  EngineCapabilities,
  EngineHostMode,
  SensorsBridgeStatus,
  Vec3Tuple,
} from '@/contracts';
import type { LocalEngineClient } from '@/net';
import type { RobotParameters } from '@/sim/types';
import type { DesktopUpdateState } from '@/store/types';
import { platformShellAdapter, type PlatformShellAdapter } from '../PlatformShellAdapter';

export interface EngineWelcomeContext {
  readonly capabilities: EngineCapabilities;
  readonly lease: ControlLeaseState;
  readonly hostMode: EngineHostMode;
  readonly sensors?: SensorsBridgeStatus;
  readonly protocolRegistered?: boolean;
  readonly connectedPort: number | null;
}

/** Uniform lifecycle contract implemented by every LocalEngineBridge sub-service. */
export interface EngineServiceLifecycle {
  onConnected?(welcome: EngineWelcomeContext): void;
  onDisconnected?(wasPreviouslyConnected: boolean): void;
  onControlGained?(capabilities: EngineCapabilities): void;
  dispose?(): void;
}

const HANDOFF_DETECT_TIMEOUT_MS = 6000;
export type EmbeddedEndpoint = { port?: number; ready?: boolean; running?: boolean; token?: string };
export type ExtendedDesktopBridge = {
  notifyRendererReady?: () => void;
  getEngineEndpoint?: () => Promise<EmbeddedEndpoint>;
  onEngineEndpoint?: (cb: (ep: EmbeddedEndpoint) => void) => () => void;
  getUpdateState?: () => Promise<DesktopUpdateState | null>;
  checkForUpdates?: () => Promise<DesktopUpdateState | null>;
  downloadAndInstallUpdate?: () => Promise<{ ok: boolean; error?: string; state?: DesktopUpdateState }>;
  openManualDownload?: (url?: string) => Promise<{ ok: boolean; url?: string }>;
  onUpdateState?: (cb: (state: DesktopUpdateState) => void) => () => void;
};

function defaultTriggerProtocolUri(uri: string): void {
  if (typeof document === 'undefined' || !document.body) return;
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/jsdom/i.test(ua)) return;
  const anchor = document.createElement('a');
  anchor.href = uri;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
  }
}

export type McuStartPose = { position: Vec3Tuple; yawRad: number };

export interface LocalEngineBridgeOptions {
  localEngine: LocalEngineClient;
  shell?: PlatformShellAdapter;
  waitForInitialViewport?: () => Promise<void>;
  onDeepLinkJoinCode?: (roomCode: string) => void;
  /** Invoked when pure Web parks into Desktop to shut down active multiplayer, lobby discovery & solo simulation. */
  onParkWebSession?: () => void;
  /** Capture the local seat's live position and heading before a same-profile MCU restart. */
  resolveLivePose?: (robotId: number) => McuStartPose | null;
  /** Optional resolver for the active robot's configured starting formation spawn pose. */
  resolveSpawnPose?: (robotId: number) => { position: Vec3Tuple; yawRad: number } | null;
  /** Active seat's spread settings. Nominal speed never overrides a hardware discharge. */
  resolveLauncherSpread?: (robotId: number, profileId: string) =>
    Pick<RobotParameters, 'projectileSpeedRangeMps' | 'dispersionDistanceM'>;
  /** Optional version override for testing low-version detection. */
  appVersion?: string;
  /** Optional handoff detection timeout override (defaults to 6000ms). */
  handoffTimeoutMs?: number;
  /** Optional custom protocol launcher hook for deterministic testing. */
  triggerProtocolUri?: (uri: string) => void;
}

export class EngineContext {
  readonly localEngine: LocalEngineClient;
  readonly shell: PlatformShellAdapter;
  readonly waitForInitialViewport?: () => Promise<void>;
  readonly onDeepLinkJoinCode?: (roomCode: string) => void;
  readonly onParkWebSession?: () => void;
  readonly resolveLivePoseFn?: LocalEngineBridgeOptions['resolveLivePose'];
  readonly resolveSpawnPoseFn?: (robotId: number) => { position: Vec3Tuple; yawRad: number } | null;
  readonly resolveLauncherSpread?: LocalEngineBridgeOptions['resolveLauncherSpread'];
  readonly appVersionOverride?: string;
  readonly handoffTimeoutMs: number;
  readonly triggerProtocolUriFn: (uri: string) => void;
  engineConnectionSeq = 0;
  disposed = false;

  constructor(options: LocalEngineBridgeOptions) {
    this.localEngine = options.localEngine;
    this.shell = options.shell ?? platformShellAdapter;
    this.waitForInitialViewport = options.waitForInitialViewport;
    this.onDeepLinkJoinCode = options.onDeepLinkJoinCode;
    this.onParkWebSession = options.onParkWebSession;
    this.resolveLivePoseFn = options.resolveLivePose;
    this.resolveSpawnPoseFn = options.resolveSpawnPose;
    this.resolveLauncherSpread = options.resolveLauncherSpread;
    this.appVersionOverride = options.appVersion;
    this.handoffTimeoutMs = options.handoffTimeoutMs ?? HANDOFF_DETECT_TIMEOUT_MS;
    this.triggerProtocolUriFn = options.triggerProtocolUri ?? defaultTriggerProtocolUri;
  }
}
