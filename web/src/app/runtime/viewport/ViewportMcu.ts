import type { RenderFrameState } from '@/contracts';
import type { InputAdapter } from '@/input';
import type { McuHilPosePayload, McuHilStatusPayload } from '@/net';
import { useAppStore } from '@/store';
import { getDesktopBridge } from '../../PlatformShellAdapter';
import type { SimMasterRuntime } from '../../SimMasterRuntime';
import { readUserPreferences } from '../../UserPreferencesStore';
import {
  canSendVt13Remote,
  computeVt13KeyBitmaskFromRecord,
  computeVt13MouseCounts,
  RELEASED_VT13_REMOTE_CONTROLS,
} from '../LocalEngineBridge';
import type { McuScopeBuffer } from '../ScopeSamples';

const defaultNowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Route the selected vehicle's HIL pose, world obstacles and VT13 input. */
export class ViewportMcu {
  private inputAdapter: InputAdapter | null = null;
  private unsubMcuHilPose: (() => void) | null = null;
  private unsubMcuHilStatus: (() => void) | null = null;
  private unsubMcuCaptureGuard: (() => void) | null = null;
  private lastVt13SendMs = 0;
  private lastForwardedNowMs = 0;
  private lastVt13Signature = '';
  private lastVt13DiscreteSignature = '';
  private pendingVt13MouseX = 0;
  private pendingVt13MouseY = 0;
  private pendingVt13MouseZ = 0;
  private mcuCaptureOverrideActive = false;
  private lastSentryUs = -1;

  constructor(
    private readonly runtime: Pick<SimMasterRuntime, 'session' | 'localEngine' | 'engineBridge' | 'sessionBridge'>,
    private readonly scope: Pick<McuScopeBuffer, 'push' | 'clear'>,
    private readonly nowFn: () => number = defaultNowMs,
  ) {}

  get driving(): boolean {
    return this.mcuCaptureOverrideActive;
  }

  bind(inputAdapter: InputAdapter): void {
    this.inputAdapter = inputAdapter;
    this.runtime.engineBridge?.setViewportVt13Bound?.(true);
    this.unsubMcuHilPose = this.runtime.localEngine?.onMcuHilPose?.((pose) => this.handleMcuHilPose(pose)) ?? null;
    this.unsubMcuHilStatus = this.runtime.localEngine?.onMcuHilStatus?.(status => this.syncPoseSource(status)) ?? null;
    this.unsubMcuCaptureGuard = useAppStore.subscribe((state, previous) => {
      if (state.selectedRobotId !== previous.selectedRobotId ||
          state.selectedProfileId !== previous.selectedProfileId || state.arenaId !== previous.arenaId || (previous.capabilities.localEngineConnected && !state.capabilities.localEngineConnected)) {
        this.clearLatestMcuHilPose();
      }
      this.syncMcuInputCapturePolicy();
      if (!this.mcuCaptureOverrideActive) return;

      const wasRemoteAllowed = canSendVt13Remote(previous);
      const isRemoteAllowed = canSendVt13Remote(state);
      if (wasRemoteAllowed && !isRemoteAllowed) {
        this.pendingVt13MouseX = this.pendingVt13MouseY = this.pendingVt13MouseZ = 0;
        this.lastVt13DiscreteSignature = '';
        this.flushVt13(this.resolveNowMs(), undefined, false, true);
        return;
      }

      if (previous.cameraMode <= 2 && state.cameraMode >= 3) {
        this.pendingVt13MouseX = this.pendingVt13MouseY = this.pendingVt13MouseZ = 0;
        this.lastVt13DiscreteSignature = '';
        // Leaving a driving camera releases viewport keyboard/mouse immediately while preserving
        // the virtual VT13 remote controls (sticks, wheel, Pause/Fn1/Fn2/Trigger, C/N/S, Power).
        if (Object.keys(state.vt13State.pressedKeys).length > 0) {
          state.patchVt13State({ pressedKeys: {} });
        } else {
          this.flushVt13(this.resolveNowMs(), undefined, false, true);
        }
        return;
      }

      if (state.vt13State !== previous.vt13State) {
        const isDrivingCam = state.cameraMode === 1 || state.cameraMode === 2;
        this.flushVt13(this.resolveNowMs(), undefined, isDrivingCam);
      }
    });
    this.syncMcuInputCapturePolicy();
    const existingPose = this.runtime.localEngine?.getLatestMcuHilPose?.();
    if (existingPose?.running) this.handleMcuHilPose(existingPose, true);
  }

  dispose(): void {
    this.unsubMcuHilPose?.(); this.unsubMcuHilPose = null;
    this.unsubMcuHilStatus?.(); this.unsubMcuHilStatus = null;
    this.unsubMcuCaptureGuard?.(); this.unsubMcuCaptureGuard = null;
    this.runtime.engineBridge?.setViewportVt13Bound?.(false);
    if (this.mcuCaptureOverrideActive) this.runtime.session.setControlSource('direct');
    this.lastVt13Signature = '';
    this.lastVt13DiscreteSignature = '';
    this.lastForwardedNowMs = 0;
    this.mcuCaptureOverrideActive = false;
    this.inputAdapter = null;
  }

  syncEnvironment(frame: RenderFrameState, selectedRobotId: number): void {
    if (!this.runtime.engineBridge.isMcuHilActive()) return;
    this.runtime.engineBridge.syncPropState(frame.props);
    const physBridge = this.runtime.session.getPhysicsBridge();
    const remoteRobots = frame.robots
      .filter((r) => r.robotId !== selectedRobotId && r.isAlive)
      .map((r) => {
        const obs = physBridge.buildRobotObstacle(r.robotId);
        return {
          robotId: r.robotId,
          position: obs?.position ?? r.position,
          orientation: obs?.orientation ?? r.orientation,
          ...(obs ? { radiusM: obs.radiusM, halfHeightM: obs.halfHeightM } : {}),
        };
      });
    this.runtime.engineBridge.syncRemotePoses(remoteRobots);
  }

  /** Clears any cached MCU HIL pose so stale RTF/pose never leaks across mode/robot switches. */
  clearLatestMcuHilPose(): void {
    this.scope.clear();
    this.lastSentryUs = -1;
    this.lastVt13Signature = '';
    this.lastVt13DiscreteSignature = '';
    this.lastVt13SendMs = 0;
    this.lastForwardedNowMs = 0;
    this.pendingVt13MouseX = 0;
    this.pendingVt13MouseY = 0;
    this.pendingVt13MouseZ = 0;
    this.runtime.session.clearMcuHilPose?.();
  }

  private resolveNowMs(): number {
    const now = this.nowFn();
    if (this.lastForwardedNowMs > 0 && Math.abs(now - this.lastForwardedNowMs) > 5000) {
      return this.lastForwardedNowMs;
    }
    return now;
  }

  private syncPoseSource(status?: McuHilStatusPayload | null): void {
    if (!status || !this.mcuCaptureOverrideActive) return;
    const st = useAppStore.getState();
    if (status.robotId !== st.selectedRobotId || status.profileId !== st.selectedProfileId || status.arenaId !== st.arenaId) return;
    if (!status.running) this.clearLatestMcuHilPose();
    else this.runtime.session.setMcuPoseSource(getDesktopBridge(), status.poseShm);
  }

  private syncMcuInputCapturePolicy(): void {
    const st = useAppStore.getState();
    if (!this.inputAdapter) return;
    const isMcuDriver = st.screen === 'arena' && st.controlSource === 'mcu' &&
      st.selectedTeam !== 'spectator' && st.selectedRobotId > 0;
    if (this.mcuCaptureOverrideActive !== isMcuDriver) {
      this.mcuCaptureOverrideActive = isMcuDriver;
      this.scope.clear();
      this.lastSentryUs = -1;
      this.runtime.session.setControlSource(isMcuDriver ? 'mcu' : 'direct');
      if (isMcuDriver) this.syncPoseSource(this.runtime.localEngine?.getSnapshot?.()?.mcuHilStatus);
      this.lastVt13Signature = '';
      this.lastVt13DiscreteSignature = '';
      const useOfficialKbMouse = readUserPreferences().playerPrefs?.uiPrefs?.keyboardControlSource !== 'custom';
      this.inputAdapter.setDriverContext({
        allowDirectDrive: (isMcuDriver || st.lobbyRules.allowDirectControl) && useOfficialKbMouse,
        isMcuMode: isMcuDriver,
      });
    }
  }

  private handleMcuHilPose(pose: McuHilPosePayload, seed = false): void {
    if (!this.mcuCaptureOverrideActive) return;
    const st = useAppStore.getState();
    if (pose.robotId !== st.selectedRobotId || pose.profileId !== st.selectedProfileId || pose.arenaId !== st.arenaId) return;
    // A viewer joining mid-session may receive a pose before the first status.
    if (pose.backend && !st.lease.isSelfActiveController && !st.mcuRuntime.backend && pose.running) {
      st.setMcuRuntime({ backend: pose.backend });
    }
    // Telemetry can resume after a timeout without a new start/status envelope.
    if (!this.runtime.session.getMcuHilTelemetry()) {
      const status = this.runtime.localEngine?.getSnapshot?.()?.mcuHilStatus;
      if (status?.running) this.syncPoseSource(status);
    }
    if (st.openOverlays.oscilloscope && !seed) this.scope.push(pose);
    else this.scope.clear();
    if (pose.sentryCommands?.length && pose.running && pose.mcuTimeUs > this.lastSentryUs) {
      this.lastSentryUs = pose.mcuTimeUs;
      if (!seed && st.lease.isSelfActiveController && pose.robotId % 100 === 7 &&
          pose.sentryResetSequence === this.runtime.session.getLatestMatchSnapshot().resetSequence) {
        for (const command of pose.sentryCommands) {
          this.runtime.sessionBridge.sendSentryCommand(pose.robotId, command);
        }
      }
    }
    if (this.runtime.session.ingestMcuHilPose(pose, seed)) {
      const latestSnap = this.runtime.session.getLatestMatchSnapshot();
      st.setMatchSnapshot(latestSnap);
      this.runtime.engineBridge.syncRefereeSnapshot(latestSnap, true);
    }
  }

  forwardVt13(
    nowMs: number,
    input: ReturnType<InputAdapter['poll']>,
    isDrivingCam: boolean,
  ): void {
    this.lastForwardedNowMs = nowMs;
    this.flushVt13(nowMs, input, isDrivingCam);
  }

  private flushVt13(
    nowMs: number,
    input: ReturnType<InputAdapter['poll']> | undefined,
    isDrivingCam: boolean,
    force = false,
  ): void {
    const st = useAppStore.getState();
    if (!this.runtime.localEngine?.isConnected?.() || !st.lease.isSelfActiveController) return;
    const adapter = this.inputAdapter;
    const canUseRemote = canSendVt13Remote(st);
    const canDriveKbMouse =
      canUseRemote && isDrivingCam && adapter !== null && adapter.canDriveRobot() && !adapter.isSuspended();
    if (!canDriveKbMouse) this.pendingVt13MouseX = this.pendingVt13MouseY = this.pendingVt13MouseZ = 0;

    let mouseX = 0;
    let mouseY = 0;
    let mouseZ = 0;
    if (canDriveKbMouse && input) {
      const effRadPerPx = Math.max(1e-6, adapter.getEffectiveMouseSensitivityRadPerPx());
      const sensitivitySlider = adapter.getOfficialSensitivitySlider();
      const rawDxPx =
        typeof input.mouseDxPx === 'number' && Number.isFinite(input.mouseDxPx)
          ? input.mouseDxPx
          : input.gimbalYawDeltaRad / effRadPerPx;
      // Note: PointerCaptureController negates dyPx into gimbalPitchDeltaRad (mouse-up -> +pitch),
      // so fallback conversion back to screen dyPx (+down) negates gimbalPitchDeltaRad once.
      const rawDyPx =
        typeof input.mouseDyPx === 'number' && Number.isFinite(input.mouseDyPx)
          ? input.mouseDyPx
          : -input.gimbalPitchDeltaRad / effRadPerPx;
      const counts = computeVt13MouseCounts(rawDxPx, rawDyPx, input.wheelDelta ?? 0, sensitivitySlider);
      mouseX = counts.mouseX;
      mouseY = counts.mouseY;
      mouseZ = counts.mouseZ;
    }

    const buttons = adapter ? adapter.getMouseButtons() : { left: false, middle: false, right: false };
    const leftSuppressed = Boolean(adapter?.getPointerButtonState().isLeftSuppressedUntilRelease);
    const rightSuppressed = Boolean(adapter?.getPointerButtonState().isRightSuppressedUntilRelease);
    const effectiveLeft = canDriveKbMouse && buttons.left && !leftSuppressed;
    const effectiveRight = canDriveKbMouse && buttons.right && !rightSuppressed;
    const effectiveMiddle = canDriveKbMouse && buttons.middle;
    const keysMask = canDriveKbMouse ? adapter.getVt13KeyboardMask() : 0;

    const vt = !canUseRemote
      ? { ...st.vt13State, ...RELEASED_VT13_REMOTE_CONTROLS }
      : canDriveKbMouse
        ? st.vt13State
        : { ...st.vt13State, pressedKeys: {} };
    const effectiveKeysMask = canDriveKbMouse
      ? (keysMask | computeVt13KeyBitmaskFromRecord(vt.pressedKeys)) & 0xffff
      : 0;
    const discreteSig = `${vt.modeSwitch}|${vt.pause ? 1 : 0}${vt.fn1 ? 1 : 0}${vt.fn2 ? 1 : 0}${vt.trigger ? 1 : 0}${vt.power ? 1 : 0}|${effectiveLeft ? 1 : 0}${effectiveRight ? 1 : 0}${effectiveMiddle ? 1 : 0}|${effectiveKeysMask}`;
    const sig = `${discreteSig}|${vt.leftX}|${vt.leftY}|${vt.rightX}|${vt.rightY}|${vt.wheel}`;
    this.pendingVt13MouseX = Math.max(-32768, Math.min(32767, this.pendingVt13MouseX + mouseX));
    this.pendingVt13MouseY = Math.max(-32768, Math.min(32767, this.pendingVt13MouseY + mouseY));
    this.pendingVt13MouseZ = Math.max(-32768, Math.min(32767, this.pendingVt13MouseZ + mouseZ));

    const hasMotion = this.pendingVt13MouseX !== 0 || this.pendingVt13MouseY !== 0 || this.pendingVt13MouseZ !== 0;
    const discreteChanged = discreteSig !== this.lastVt13DiscreteSignature;
    const elapsedMs = nowMs >= this.lastVt13SendMs ? nowMs - this.lastVt13SendMs : 0;
    // Align continuous VT13 frames to official 14 ms (~71.4 Hz) link rate and 33 ms (~30 Hz) idle heartbeat;
    // discrete button/key/switch edges flush immediately so clicks and key taps add zero latency.
    if (!force && !discreteChanged) {
      if (hasMotion || sig !== this.lastVt13Signature) {
        if (elapsedMs < 14) return;
      } else if (elapsedMs < 33) {
        return;
      }
    }
    const sendMouseX = this.pendingVt13MouseX;
    const sendMouseY = this.pendingVt13MouseY;
    const sendMouseZ = this.pendingVt13MouseZ;
    this.pendingVt13MouseX = 0;
    this.pendingVt13MouseY = 0;
    this.pendingVt13MouseZ = 0;
    this.lastVt13DiscreteSignature = discreteSig;
    this.lastVt13Signature = sig;
    this.lastVt13SendMs = nowMs;
    this.runtime.engineBridge.sendVt13Input(vt, {
      mouseX: sendMouseX,
      mouseY: sendMouseY,
      mouseZ: sendMouseZ,
      mouseLeft: effectiveLeft,
      mouseRight: effectiveRight,
      mouseMiddle: effectiveMiddle,
      keysMask,
    });
  }
}
