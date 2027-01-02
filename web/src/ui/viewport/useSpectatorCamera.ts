import { useCallback, useEffect, useRef, useState } from 'react';
import { formatCameraModeName } from '@/app/ArenaViewportController';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import type { CameraMode } from '@/contracts';
import { isCameraModeAllowed } from '@/contracts/CameraPermissions';
import { createLanguageTranslator } from '@/i18n';
import type { InputAdapter } from '@/input';
import { useAppStore } from '@/store';
import { getRobotFullLabel } from '@/ui/hud/hudUtils';
import { isRobotOnlineForSpectator } from './playerView';

type Members = ReadonlyMap<number, { isOnline: boolean }>;

export function useSpectatorCamera(isSpectator: boolean, membersByRobotId: Members) {
  const inputRef = useRef<InputAdapter | null>(null);
  const cameraMode = useAppStore((s) => s.cameraMode);
  const assistInfoEnhanced = useAppStore((s) => s.lobbyRules.assistInfoEnhanced);
  const [spectatorObservedRobotId, setSpectatorObservedRobotId] = useState<number>(0);
  const membersByRobotIdRef = useRef(membersByRobotId);
  membersByRobotIdRef.current = membersByRobotId;

  const handleSelectCameraMode = useCallback((mode: CameraMode, silent = false) => {
    const st = useAppStore.getState();
    const curSpectator = st.selectedTeam === 'spectator' || st.selectedRobotId <= 0;
    const hasSpectatorTarget = curSpectator && mode <= 2 && isRobotOnlineForSpectator(
      st.matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot(),
      simMasterRuntime.session.getObservedRobotId(), membersByRobotIdRef.current,
    );
    if (!isCameraModeAllowed(mode, {
      isSpectator: curSpectator, hasSpectatorTarget, allowExtraCameras: st.lobbyRules.assistInfoEnhanced,
    })) {
      if (curSpectator) inputRef.current?.setDriverContext({ hasSpectatorFollowTarget: false });
      inputRef.current?.setCameraMode(curSpectator ? (st.cameraMode >= 3 ? st.cameraMode : 3) : 1);
      return;
    }
    if (curSpectator && mode >= 3) {
      simMasterRuntime.session.setObservedRobotId(0);
      setSpectatorObservedRobotId(0);
      inputRef.current?.setDriverContext({ hasSpectatorFollowTarget: false });
    }
    inputRef.current?.setCameraMode(mode);
    simMasterRuntime.session.setCameraMode(mode);
    st.setCameraMode(mode);
    if (!silent) {
      const t = createLanguageTranslator(st.language);
      st.pushToast('info', t('web.camera.switchedTo', formatCameraModeName(mode, st.language)), 2000, 'camera:mode');
    }
  }, []);

  const cycleSpectatorTarget = useCallback(() => {
    const st = useAppStore.getState();
    const curSpectator = st.selectedTeam === 'spectator' || st.selectedRobotId <= 0;
    if (!curSpectator) return; // Official client: Tab never cycles targets when logged in
    if (simMasterRuntime.session.cycleSpectatorTarget()) {
      const obs = simMasterRuntime.session.getObservedRobotId();
      const nextMode = simMasterRuntime.session.getCameraStateMachine().currentMode as CameraMode;
      setSpectatorObservedRobotId(obs);
      inputRef.current?.setDriverContext({ hasSpectatorFollowTarget: obs > 0 });
      inputRef.current?.setCameraMode(nextMode);
      st.setCameraMode(nextMode);
      const t = createLanguageTranslator(st.language);
      st.pushToast('info', t('web.camera.spectatorTarget', getRobotFullLabel(obs, st.language)), 2200, 'camera:spectator-target');
    }
  }, []);

  const attachRobot = useCallback((id: number) => {
    const st = useAppStore.getState();
    const snapNow = st.matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot();
    if (!isRobotOnlineForSpectator(snapNow, id, membersByRobotIdRef.current)) {
      return;
    }
    simMasterRuntime.session.setObservedRobotId(id);
    setSpectatorObservedRobotId(id);
    inputRef.current?.setDriverContext({ hasSpectatorFollowTarget: true });
    handleSelectCameraMode(1, true);
    const t = createLanguageTranslator(st.language);
    st.pushToast('info', t('web.camera.spectatorTarget', getRobotFullLabel(id, st.language)), 2200, 'camera:spectator-target');
  }, [handleSelectCameraMode]);

  const effectiveSpectatorObsId = isSpectator
    ? spectatorObservedRobotId || simMasterRuntime.session.getObservedRobotId()
    : 0;
  // Primitive boolean selector: 0 re-renders on 25 Hz matchSnapshot ticks unless online status flips.
  const observedRobotOnline = useAppStore((s) => {
    if (!isSpectator || (cameraMode !== 1 && cameraMode !== 2) || effectiveSpectatorObsId <= 0) {
      return false;
    }
    const snap = s.matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot();
    return isRobotOnlineForSpectator(snap, effectiveSpectatorObsId, membersByRobotId);
  });
  const hasValidSpectatorTarget = Boolean(
    isSpectator && (cameraMode === 1 || cameraMode === 2) && effectiveSpectatorObsId > 0 && observedRobotOnline,
  );

  useEffect(() => {
    if (!isSpectator) {
      if (spectatorObservedRobotId !== 0) setSpectatorObservedRobotId(0);
      if (!isCameraModeAllowed(cameraMode, { isSpectator, hasSpectatorTarget: false, allowExtraCameras: assistInfoEnhanced })) {
        handleSelectCameraMode(1, true);
      }
      return;
    }
    if (cameraMode === 3 || cameraMode === 4 || cameraMode === 5) {
      if (spectatorObservedRobotId !== 0) setSpectatorObservedRobotId(0);
      if (simMasterRuntime.session.getObservedRobotId() !== 0) {
        simMasterRuntime.session.setObservedRobotId(0);
      }
      return;
    }
    if (!observedRobotOnline) {
      if (spectatorObservedRobotId !== 0) setSpectatorObservedRobotId(0);
      simMasterRuntime.session.setObservedRobotId(0);
      inputRef.current?.setDriverContext({ hasSpectatorFollowTarget: false });
      inputRef.current?.setCameraMode(3);
      simMasterRuntime.session.setCameraMode(3);
      useAppStore.getState().setCameraMode(3);
    } else if (spectatorObservedRobotId !== effectiveSpectatorObsId) {
      setSpectatorObservedRobotId(effectiveSpectatorObsId);
    }
  }, [
    isSpectator, cameraMode, observedRobotOnline, spectatorObservedRobotId,
    effectiveSpectatorObsId, assistInfoEnhanced, handleSelectCameraMode,
  ]);

  return {
    cameraMode,
    inputRef,
    handleSelectCameraMode,
    cycleSpectatorTarget,
    attachRobot,
    setSpectatorObservedRobotId,
    hasValidSpectatorTarget,
    spectatorAttachedRobotId: hasValidSpectatorTarget ? effectiveSpectatorObsId : null,
  };
}
