import {
  DEFAULT_WEB_CAPABILITIES, type ArenaId, type CameraMode, type ControlLeaseState,
  type EngineCapabilities, type RenderQualityConfig, type VenueId,
} from '@/contracts';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import { clamp } from '../math3d';
import { PhysicsBridge, type PhysicsBridgeOptions, type PhysicsErrorInfo } from '../physics/PhysicsBridge';
import type { RemoteRobotMotionTarget } from '../physics/KinematicFallbackWorld';
import type { RobotParameters } from '../types';
import type { SessionControlProviders } from './SessionDrive';

/** Physical assets and explicit test substitutes use the same options as the bridge. */
export interface WebLocalSessionOptions extends Omit<PhysicsBridgeOptions, 'assetUrlResolver'> {
  controlProviders?: Partial<SessionControlProviders>;
  /** Errors always reach the log and callback. Reporting to the UI defaults to the Worker setting. */
  reportPhysicsErrorsToStore?: boolean;
  autoRunLoop?: boolean;
  // Synchronous t=0 setup before the first asynchronous startArena.
  initialArenaId?: ArenaId;
  initialVenueId?: VenueId;
  initialProfileId?: string;
  initialRobotId?: number;
  initialCameraMode?: CameraMode;
  robotParameters?: Partial<RobotParameters>;
  renderQuality?: Partial<RenderQualityConfig>;
  rng?: () => number;
}

export interface StepFrameOptions {
  /** Override the measured local step duration for deterministic slow-host tests. */
  measuredStepMs?: number;
  /** Remote bodies always advance on the world clock. */
  remoteMotion?: readonly RemoteRobotMotionTarget[];
}

/** Browser scheduling and Worker diagnostics are kept outside the deterministic frame step. */
export class SessionRuntime {
  readonly physics: PhysicsBridge;
  readonly useWorker: boolean;
  private readonly reportToStore: boolean;
  private lastError: PhysicsErrorInfo | null = null;
  private rafHandle: number | null = null;

  constructor(options: WebLocalSessionOptions, currentArena: () => ArenaId) {
    const { assetBaseUrl, allowKinematicFallback, workerFactory, fetchImpl, onPhysicsError, onUnfoldBlocked } = options;
    this.useWorker = options.enableWasmWorker ?? true;
    this.reportToStore = options.reportPhysicsErrorsToStore ?? this.useWorker;
    this.physics = new PhysicsBridge({
      assetBaseUrl, allowKinematicFallback, workerFactory, fetchImpl, onUnfoldBlocked,
      enableWasmWorker: this.useWorker,
      onPhysicsError: error => {
        this.lastError = error;
        offlineLogger.error('PHYSICS', error.userMessage, {
          code: error.code, reason: error.reason, arenaId: error.arenaId ?? currentArena(),
        });
        this.publishError();
        onPhysicsError?.(error);
      },
    });
  }

  get error(): PhysicsErrorInfo | null {
    return this.lastError ?? this.physics.getPhysicsError();
  }

  clearError(): void {
    this.lastError = null;
    this.publishError();
  }

  private publishError(): void {
    if (!this.reportToStore) return;
    const error = this.lastError;
    try {
      const store = useAppStore.getState();
      store.setPhysicsError(error?.userMessage ?? null);
      if (error) store.pushToast('error', error.userMessage, 10000);
    } catch {
      // A headless store failure must not hide the original Worker error from its callback.
    }
  }

  start(step: (dt: number) => void): void {
    if (typeof requestAnimationFrame !== 'function') return;
    let previous = 0;
    const tick = (now: number) => {
      if (this.rafHandle === null) return;
      if (previous > 0) step(clamp((now - previous) / 1000, 0.001, 0.1));
      previous = now;
      if (this.rafHandle !== null) this.rafHandle = requestAnimationFrame(tick);
    };
    this.rafHandle = requestAnimationFrame(tick);
  }

  stop(): void {
    if (this.rafHandle !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.rafHandle);
    this.rafHandle = null;
  }
}

export function viewportAspect(): number {
  return typeof window !== 'undefined' && window.innerHeight > 0 && window.innerWidth > 0
    ? clamp(window.innerWidth / window.innerHeight, 0.5, 4)
    : 16 / 9;
}

export function browserCapabilities(): EngineCapabilities {
  return {
    ...DEFAULT_WEB_CAPABILITIES,
    hasWebGpu: typeof navigator !== 'undefined' && 'gpu' in navigator,
    isSecureContext: typeof window !== 'undefined' ? window.isSecureContext : true,
  };
}

export function browserControlLease(): ControlLeaseState {
  return {
    activeControllerClientId: 'web-local', activeControllerKind: 'browser', activeControllerLabel: 'Local Browser',
    isSelfActiveController: true, connectedClientsCount: 1, leaseEpoch: 1,
  };
}
