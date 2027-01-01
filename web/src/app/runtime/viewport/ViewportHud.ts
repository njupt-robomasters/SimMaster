import type { RenderFrameState, RenderStats, SimPerformanceStats } from '@/contracts';
import type { InputAdapter } from '@/input';
import { RobotManifestRegistry, yawFromQuat as yawFromQuatZUp, type WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import { DirectScopeEvents } from '../DirectScopeEvents';
import { collectScopeSamples, type McuScopeBuffer } from '../ScopeSamples';

/** Publish the 25 Hz HUD and drain the independent 100 Hz scope samples together. */
export class ViewportHud {
  private readonly directScope = new DirectScopeEvents();
  private readonly manifestRegistry = new RobotManifestRegistry();
  private lastSpectatorFollowTarget: boolean | null = null;

  constructor(
    private readonly session: WebLocalSession,
    private readonly scope: Pick<McuScopeBuffer, 'drain' | 'clear'>,
  ) {}

  reset(): void {
    this.directScope.clear();
    this.lastSpectatorFollowTarget = null;
  }

  sync(
    nowMs: number, frame: RenderFrameState, renderStats: RenderStats | undefined,
    inputAdapter: InputAdapter | null, isMcuDriver: boolean,
  ): void {
    const st = useAppStore.getState();
    const snap = this.session.getLatestMatchSnapshot();
    const perf = this.session.getPerformanceStats();
    const activeHilPose = isMcuDriver ? this.session.getMcuHilTelemetry() : null;
    let effectivePerf: SimPerformanceStats;
    let mcuRuntime = st.mcuRuntime;
    if (isMcuDriver) {
      if (activeHilPose) {
        const rtf = Number.isFinite(activeHilPose.localRobotTimeScale)
          ? Math.max(0, activeHilPose.localRobotTimeScale)
          : 0;
        const loadPct = Number.isFinite(activeHilPose.cpuLoadPct)
          ? activeHilPose.cpuLoadPct
          : -1;
        const { systemCpuPct } = activeHilPose;
        effectivePerf = {
          ...perf,
          localRobotTimeScale: rtf,
          physicsStepMs: Number.isFinite(activeHilPose.physicsStepMs)
            ? activeHilPose.physicsStepMs
            : perf.physicsStepMs,
          physicsHz: 1000,
          isLocalSlowdownActive: rtf > 0 && rtf < 0.95,
          engineBackend: 'local-native-mujoco',
        };
        const cpu = typeof systemCpuPct === 'number' && Number.isFinite(systemCpuPct)
          ? systemCpuPct : mcuRuntime.systemCpuPct;
        if (mcuRuntime.phase !== 'running' || mcuRuntime.rtf !== rtf || mcuRuntime.loadPct !== loadPct ||
            mcuRuntime.systemCpuPct !== cpu || mcuRuntime.error !== null) {
          mcuRuntime = { ...mcuRuntime, phase: 'running', rtf, loadPct, systemCpuPct: cpu, error: null };
        }
      } else {
        if (st.mcuRuntime.phase === 'running') {
          mcuRuntime = { ...mcuRuntime, phase: 'starting', rtf: 0, loadPct: -1, systemCpuPct: -1, error: null };
        }
        effectivePerf = {
          ...perf,
          localRobotTimeScale: 0,
          isLocalSlowdownActive: false,
        };
      }
    } else {
      effectivePerf = perf;
    }
    const poses = frame.robots.map((r) => ({
      robotId: r.robotId, team: r.team, x: r.position.x, y: r.position.y,
      yawRad: yawFromQuatZUp(r.orientation), gimbalYawRad: r.gimbalYawRad, isAlive: r.isAlive, isLocalPlayer: r.isLocalPlayer,
    }));
    const minimapRobots = poses.length === st.minimapRobots.length && poses.every((p, i) => {
      const previous = st.minimapRobots[i];
      return p.robotId === previous.robotId && p.team === previous.team && p.x === previous.x && p.y === previous.y &&
        p.yawRad === previous.yawRad && p.gimbalYawRad === previous.gimbalYawRad &&
        p.isAlive === previous.isAlive && p.isLocalPlayer === previous.isLocalPlayer;
    }) ? st.minimapRobots : poses;
    // Publish a coherent display tick. No backend selection or scope subscription changes here.
    useAppStore.setState({
      matchSnapshot: snap, perfStats: effectivePerf, renderStats: renderStats ?? st.renderStats, minimapRobots, mcuRuntime,
    });

    const isSpectatorNow = st.selectedTeam === 'spectator' || st.selectedRobotId <= 0;
    if (isSpectatorNow) {
      const sessionCamMode = this.session.getCameraStateMachine().currentMode;
      const sessionObsId = this.session.getObservedRobotId();
      if (st.cameraMode !== sessionCamMode) {
        st.setCameraMode(sessionCamMode);
        inputAdapter?.setCameraMode?.(sessionCamMode);
      }
      const hasSpectatorFollowTarget =
        sessionObsId > 0 && (sessionCamMode === 1 || sessionCamMode === 2);
      if (this.lastSpectatorFollowTarget !== hasSpectatorFollowTarget) {
        this.lastSpectatorFollowTarget = hasSpectatorFollowTarget;
        inputAdapter?.setDriverContext?.({ hasSpectatorFollowTarget });
      }
    } else {
      this.lastSpectatorFollowTarget = null;
    }

    const selfMatch = !isSpectatorNow && st.openOverlays.oscilloscope
      ? snap.robots.find((r) => r.robotId === st.selectedRobotId)
      : undefined;
    if (!selfMatch || isMcuDriver) this.directScope.clear();
    if (selfMatch) {
      const pending = isMcuDriver ? this.scope.drain() : [null];
      if (pending.length) {
        const selfPose = minimapRobots.find((p) => p.robotId === st.selectedRobotId);
        st.pushOscilloscopeSamples(collectScopeSamples({
          pending, session: this.session, manifestRegistry: this.manifestRegistry,
          local: isMcuDriver ? st.robotCatalog.find(robot => robot.profileId === selfMatch.profileId)?.local : undefined,
          selfMatch, selfYawRad: selfPose?.yawRad ?? 0, frame, snap, effectivePerf, nowMs,
          previous: st.oscilloscopeSamples.at(-1),
          events: isMcuDriver ? undefined : this.directScope.sample(this.session, snap.arenaId, selfMatch.robotId, snap.resetSequence),
        }));
      }
    } else {
      this.scope.clear();
    }
  }
}
