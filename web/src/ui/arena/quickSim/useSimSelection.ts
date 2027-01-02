import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { MatchStage, type ControlSource, type EngineCapabilities } from '@/contracts';
import { useI18n } from '@/i18n';
import { supportsRobotMcu, useAppStore } from '@/store';
import { invokeLocalClientWakeup, notifyDesktopClientDownload } from '@/ui/settings/graphicsPresetUtils';

export function useRobotProfile(controlSource: ControlSource, profileIdOverride?: string) {
  const screen = useAppStore((s) => s.screen);
  const robotCatalog = useAppStore((s) => s.robotCatalog);
  const storeProfileId = useAppStore((s) => s.selectedProfileId);
  const selectedProfileId = profileIdOverride ?? storeProfileId;
  const selectedTeam = useAppStore((s) => s.selectedTeam);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const matchStage = useAppStore((s) => s.matchSnapshot?.stage);
  const commands = useAppStore((s) => s.commands);

  const setSelectedProfileId = useAppStore((s) => s.setSelectedProfileId);
  const isLoggedInRobot = selectedTeam !== 'spectator' && selectedRobotId > 0;
  const activeRobot = robotCatalog.find((r) => r.profileId === selectedProfileId) ?? robotCatalog[0];
  const isVehicleSwitchLocked =
    matchStage === MatchStage.InProgress ||
    matchStage === MatchStage.Paused;

  const handleProfileChange = (nextProfileId: string) => {
    if (isVehicleSwitchLocked || nextProfileId === selectedProfileId) return;
    if (screen !== 'arena' || !isLoggedInRobot) {
      setSelectedProfileId(nextProfileId);
      return;
    }

    const session = simMasterRuntime?.session;
    const stage = session?.getRefereeEngine?.()?.currentStage ?? matchStage ?? MatchStage.NotStarted;
    if (stage === MatchStage.InProgress || stage === MatchStage.Paused) return;

    if (commands.switchPlayerRobot) {
      void commands.switchPlayerRobot({
        team: selectedTeam,
        robotId: selectedRobotId,
        profileId: nextProfileId,
        controlSource,
      });
      return;
    }

    setSelectedProfileId(nextProfileId);
    simMasterRuntime?.multiplayer?.selectVehicle?.(nextProfileId, selectedRobotId);
    void session?.setLocalPlayerSeat?.(selectedRobotId, nextProfileId).then(() => {
      const latest = session.getLatestMatchSnapshot();
      if (latest) useAppStore.getState().setMatchSnapshot(latest);
    });
  };

  return {
    robotCatalog, activeRobot, selectedProfileId, selectedRobotId,
    isLoggedInRobot, isVehicleSwitchLocked, handleProfileChange,
  };
}

export function useControlMode(
  controlSourceOverride?: ControlSource,
  capabilitiesOverride?: Partial<EngineCapabilities>,
  profileIdOverride?: string,
) {
  const { t, language } = useI18n();
  const storeControlSource = useAppStore((s) => s.controlSource);
  const hasLocal = useAppStore(s => supportsRobotMcu(
    s.robotCatalog.find(robot => robot.profileId === (profileIdOverride ?? s.selectedProfileId)),
  ));
  const controlSource = hasLocal ? controlSourceOverride ?? storeControlSource : 'direct';
  const storeCapabilities = useAppStore((s) => s.capabilities);
  const capabilities = capabilitiesOverride
    ? { ...storeCapabilities, ...capabilitiesOverride }
    : storeCapabilities;
  const commands = useAppStore((s) => s.commands);

  const setControlSource = useAppStore((s) => s.setControlSource);
  const pushToast = useAppStore((s) => s.pushToast);

  const mcuUnlocked = capabilities.availableMcuBackends.length > 0;
  const electronEngineConnecting = Boolean(
    capabilities.isElectronShell && !capabilities.localEngineConnected,
  );
  const mcuClickable = mcuUnlocked || electronEngineConnecting;
  // Browsers keep the desktop handoff. A connecting shell can still retry.
  const showModeSelector = hasLocal && (mcuClickable || !capabilities.isElectronShell);
  const handleWakeup = () => invokeLocalClientWakeup(commands, pushToast, language === 'en-US');
  const handleDownload = () => notifyDesktopClientDownload(pushToast, language === 'en-US', commands);

  function selectMcu() {
    if (!hasLocal) return;
    if (mcuUnlocked) {
      setControlSource('mcu');
      return;
    }
    if (electronEngineConnecting) {
      pushToast('info', t('mcu.Connecting'), 3000, 'mcu:hil-status');
      void simMasterRuntime?.engineBridge
        ?.ensureElectronEngineConnected?.(8000)
        .then((connected) => {
          const latest = useAppStore.getState();
          if (connected && latest.capabilities.availableMcuBackends.length > 0) {
            latest.setControlSource('mcu');
          } else {
            latest.pushToast(
              'warning',
              t('mcu.EngineUnavailable'),
              3200,
              'mcu:hil-status',
            );
          }
        });
    }
  }

  return {
    controlSource, capabilities, selectDirect: () => setControlSource('direct'), selectMcu,
    mcuClickable, electronEngineConnecting, showModeSelector,
    requiresDesktop: !mcuUnlocked && !capabilities.isElectronShell,
    handleWakeup, handleDownload,
  };
}
