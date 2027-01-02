import {
  DEFAULT_WEB_CAPABILITIES,
  type ClientKind, type ControlLeaseState, type EngineCapabilities, type EngineStatePushPayload,
  type EngineWelcomePayload, type GpuAdapterInfo, type McuBoardTelemetry, type McuHilPosePayload,
  type McuHilStatusPayload, type RenderProcessStatus, type SensorsBridgeStatus, type SensorsWslListResponse,
} from '@/contracts';
import { offlineLogger } from '@/logging';

export type LocalEngineConnectionStatus =
  | 'disconnected'
  | 'probing'
  | 'handshaking'
  | 'connected';

export interface LocalEngineSnapshot {
  status: LocalEngineConnectionStatus;
  connectedPort: number | null;
  engineVersion: string | null;
  engineApiVersion: number | null;
  hostMode: EngineWelcomePayload['hostMode'] | null;
  /** Only the authenticated browser loopback session reports registration. */
  protocolRegistered?: boolean;
  enginePid: number | null;
  osPlatform: 'windows' | 'linux' | 'macos' | null;
  systemUserName: string | null;
  capabilities: EngineCapabilities;
  lease: ControlLeaseState;
  gpus: GpuAdapterInfo[];
  render: RenderProcessStatus | null;
  sensors: SensorsBridgeStatus | null;
  mcuBoards: McuBoardTelemetry[];
  mcuHilStatus: McuHilStatusPayload | null;
  lastError: string | null;
}

const DEFAULT_CONTROL_LEASE: ControlLeaseState = {
  activeControllerClientId: null,
  activeControllerKind: null,
  activeControllerLabel: null,
  isSelfActiveController: false,
  connectedClientsCount: 0,
  leaseEpoch: 0,
};

function buildDefaultCapabilities(isElectronShell: boolean): EngineCapabilities {
  return {
    ...DEFAULT_WEB_CAPABILITIES,
    isElectronShell,
    hasWebGpu: typeof navigator !== 'undefined' && 'gpu' in navigator,
    isSecureContext: typeof window !== 'undefined' ? window.isSecureContext : true,
  };
}

function subscribe<T>(listeners: Set<(value: T) => void>, listener: (value: T) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notify<T>(listeners: Set<(value: T) => void>, value: T): void {
  for (const listener of listeners) {
    try {
      listener(value);
    } catch (err) {
      offlineLogger.warn('net.engine', 'EngineState subscriber threw', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** Snapshot and live HIL telemetry. Pose updates do not republish the entire engine state. */
export class EngineState {
  private snapshot: LocalEngineSnapshot;
  private latestMcuHilPose: McuHilPosePayload | null = null;
  private readonly stateListeners = new Set<(snap: LocalEngineSnapshot) => void>();
  private readonly statePushListeners = new Set<(push: EngineStatePushPayload) => void>();
  private readonly mcuHilStatusListeners = new Set<(status: McuHilStatusPayload) => void>();
  private readonly mcuHilPoseListeners = new Set<(pose: McuHilPosePayload) => void>();

  constructor(
    private readonly clientKind: ClientKind,
    private readonly invalidateLease: () => void,
  ) {
    this.snapshot = this.disconnectedSnapshot(null);
  }

  private disconnectedSnapshot(lastError: string | null): LocalEngineSnapshot {
    return {
      status: 'disconnected',
      connectedPort: null,
      engineVersion: null,
      engineApiVersion: null,
      hostMode: null,
      protocolRegistered: undefined,
      enginePid: null,
      osPlatform: null,
      systemUserName: null,
      capabilities: buildDefaultCapabilities(this.clientKind === 'electron'),
      lease: { ...DEFAULT_CONTROL_LEASE },
      gpus: [],
      render: null,
      sensors: null,
      mcuBoards: [],
      mcuHilStatus: null,
      lastError,
    };
  }

  get status(): LocalEngineConnectionStatus {
    return this.snapshot.status;
  }

  get connectedPort(): number | null {
    return this.snapshot.connectedPort;
  }

  getSnapshot(): LocalEngineSnapshot {
    return {
      ...this.snapshot,
      capabilities: { ...this.snapshot.capabilities },
      lease: { ...this.snapshot.lease },
      gpus: [...this.snapshot.gpus],
      mcuBoards: [...this.snapshot.mcuBoards],
      mcuHilStatus: this.snapshot.mcuHilStatus
        ? { ...this.snapshot.mcuHilStatus, boards: [...this.snapshot.mcuHilStatus.boards] }
        : null,
    };
  }

  getLatestMcuHilPose(): McuHilPosePayload | null {
    return this.latestMcuHilPose;
  }

  clearLatestMcuHilPose(): void {
    this.latestMcuHilPose = null;
  }

  getCapabilities(): EngineCapabilities {
    return { ...this.snapshot.capabilities };
  }

  getControlLease(): ControlLeaseState {
    return { ...this.snapshot.lease };
  }

  subscribe(listener: (snap: LocalEngineSnapshot) => void): () => void {
    return subscribe(this.stateListeners, listener);
  }

  onStatePush(listener: (push: EngineStatePushPayload) => void): () => void {
    return subscribe(this.statePushListeners, listener);
  }

  onMcuHilStatus(listener: (status: McuHilStatusPayload) => void): () => void {
    return subscribe(this.mcuHilStatusListeners, listener);
  }

  onMcuHilPose(listener: (pose: McuHilPosePayload) => void): () => void {
    return subscribe(this.mcuHilPoseListeners, listener);
  }

  reportStatus(status: Exclude<LocalEngineConnectionStatus, 'connected'>, lastError: string | null): void {
    this.updateSnapshot({ status, lastError });
  }

  reportError(lastError: string): void {
    this.updateSnapshot({ lastError });
  }

  probeFailed(rangeDesc: string): void {
    this.updateSnapshot({
      status: 'disconnected',
      connectedPort: null,
      capabilities: buildDefaultCapabilities(this.clientKind === 'electron'),
      lease: { ...DEFAULT_CONTROL_LEASE },
      lastError: `No local SimMaster.Engine detected on ${rangeDesc}`,
    });
  }

  disconnect(): void {
    this.latestMcuHilPose = null;
    this.updateSnapshot(this.disconnectedSnapshot(this.snapshot.lastError));
  }

  applyLease(lease: ControlLeaseState): void {
    this.updateSnapshot({ lease });
  }

  applyWelcome(welcome: EngineWelcomePayload, port: number, protocolRegistered?: boolean): void {
    const mergedCaps: EngineCapabilities = {
      ...welcome.capabilities,
      localEngineConnected: true,
      isElectronShell: this.clientKind === 'electron' || welcome.capabilities.isElectronShell,
      hasWebGpu: typeof navigator !== 'undefined' && 'gpu' in navigator,
      isSecureContext: typeof window !== 'undefined' ? window.isSecureContext : true,
    };

    const systemUserName =
      typeof welcome.systemUserName === 'string' && welcome.systemUserName.trim().length > 0
        ? welcome.systemUserName.trim()
        : null;

    this.updateSnapshot({
      status: 'connected',
      connectedPort: port,
      engineVersion: welcome.engineVersion,
      engineApiVersion: welcome.engineApiVersion,
      hostMode: welcome.hostMode,
      protocolRegistered,
      enginePid: welcome.enginePid,
      osPlatform: welcome.osPlatform,
      systemUserName,
      capabilities: mergedCaps,
      lease: welcome.lease,
      gpus: Array.isArray(welcome.gpus) ? welcome.gpus : [],
      render: welcome.render ?? null,
      sensors: welcome.sensors ?? null,
      mcuBoards: Array.isArray(welcome.mcuBoards) ? welcome.mcuBoards : [],
      lastError: null,
    });
  }

  receive(type: string, payload: unknown): void {
    switch (type) {
      case 'control.leaseChanged':
        if (payload && typeof payload === 'object') {
          this.applyLease(payload as ControlLeaseState);
        }
        break;
      case 'engine.statePush':
        this.applyStatePush(payload as EngineStatePushPayload);
        break;
      case 'mcu.hilStatus':
        this.applyMcuHilStatus(payload as McuHilStatusPayload);
        break;
      case 'mcu.hilPose':
        this.applyMcuHilPose(payload as McuHilPosePayload);
        break;
      case 'mcu.telemetry': {
        const telemetry = payload as { boards?: McuBoardTelemetry[] } | null;
        if (telemetry && Array.isArray(telemetry.boards)) {
          this.applyStatePush({ mcuBoards: telemetry.boards });
        }
        break;
      }
      case 'sensors.status': {
        if (payload && typeof payload === 'object') {
          this.applyStatePush({ sensors: payload as SensorsBridgeStatus });
        }
        break;
      }
      case 'sensors.wslList': {
        const wsl = payload as SensorsWslListResponse | null;
        if (wsl && Array.isArray(wsl.distros) && this.snapshot.sensors) {
          const selectedDistro =
            typeof wsl.selectedDistro === 'string' && wsl.selectedDistro.trim().length > 0
              ? wsl.selectedDistro.trim()
              : this.snapshot.sensors.selectedWslDistro || wsl.distros[0] || '';
          this.applyStatePush({
            sensors: {
              ...this.snapshot.sensors,
              availableWslDistros: [...wsl.distros],
              selectedWslDistro: selectedDistro,
            },
          });
        }
        break;
      }
      case 'render.status': {
        if (payload && typeof payload === 'object') {
          this.applyStatePush({ render: payload as RenderProcessStatus });
        }
        break;
      }
      default:
        break;
    }
  }

  private applyStatePush(push: EngineStatePushPayload | null | undefined): void {
    if (!push || typeof push !== 'object') return;
    // A correlated render.status is also a state push. Only its caller receives the capability.
    if (push.render && 'ticket' in push.render) {
      const { ticket, ...render } = push.render;
      push = { ...push, render };
    }
    const nextSystemUserName =
      typeof push.systemUserName === 'string' && push.systemUserName.trim().length > 0
        ? push.systemUserName.trim()
        : undefined;
    this.updateSnapshot({
      ...(push.mcuBoards ? { mcuBoards: push.mcuBoards } : {}),
      ...(push.sensors ? { sensors: push.sensors } : {}),
      ...(push.render ? { render: push.render } : {}),
      ...(nextSystemUserName ? { systemUserName: nextSystemUserName } : {}),
    });
    notify(this.statePushListeners, push);
  }

  private applyMcuHilStatus(status: McuHilStatusPayload | null | undefined): void {
    if (!status || typeof status !== 'object') return;
    const pose = this.latestMcuHilPose;
    const sameSeat = pose && status.arenaId === pose.arenaId &&
      status.profileId === pose.profileId && status.robotId === pose.robotId &&
      (!pose.backend || status.backend === pose.backend);
    if (status.phase === 'starting' || (!status.running && sameSeat)) {
      this.latestMcuHilPose = null;
    }
    const boards = Array.isArray(status.boards) ? status.boards : undefined;
    this.updateSnapshot({
      mcuHilStatus: status,
      ...(boards ? { mcuBoards: boards } : {}),
    });
    notify(this.mcuHilStatusListeners, status);
  }

  private applyMcuHilPose(pose: McuHilPosePayload | null | undefined): void {
    if (!pose || typeof pose !== 'object') return;
    if (pose.running === false) return;
    // Reject poses delayed across HIL stop, backend switch startup, or seat/vehicle changes.
    const active = this.snapshot.mcuHilStatus;
    if (active && (
      !active.running ||
      active.phase === 'starting' ||
      active.arenaId !== pose.arenaId ||
      active.profileId !== pose.profileId ||
      active.robotId !== pose.robotId ||
      (pose.backend && active.backend !== pose.backend)
    )) {
      return;
    }
    this.latestMcuHilPose = pose;
    if (Array.isArray(pose.boards)) {
      this.snapshot = { ...this.snapshot, mcuBoards: pose.boards };
    }
    notify(this.mcuHilPoseListeners, pose);
  }

  private updateSnapshot(patch: Partial<LocalEngineSnapshot>): void {
    if (patch.lease && (!patch.lease.isSelfActiveController || patch.lease.leaseEpoch !== this.snapshot.lease.leaseEpoch)) {
      this.invalidateLease();
    }
    this.snapshot = { ...this.snapshot, ...patch };
    notify(this.stateListeners, this.getSnapshot());
  }
}
