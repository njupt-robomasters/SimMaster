import { useState } from 'react';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { useAppStore } from '@/store';

export function useSensorBridge(sensorsUnlocked: boolean) {
  const sensorsStatus = useAppStore((s) => s.sensorsStatus);
  const sensorsPending = useAppStore((s) => s.sensorsPending);
  const commands = useAppStore((s) => s.commands);
  const patchSensorsStatus = useAppStore((s) => s.patchSensorsStatus);
  const [refreshingWslDistros, setRefreshingWslDistros] = useState(false);

  const engineOsPlatform = simMasterRuntime?.localEngine?.getSnapshot?.()?.osPlatform;
  const showWslRow =
    engineOsPlatform != null
      ? engineOsPlatform === 'windows' || sensorsStatus.availableWslDistros.length > 0
      : undefined;

  const handleRefreshWslDistros = async () => {
    if (refreshingWslDistros) return;
    setRefreshingWslDistros(true);
    try {
      await simMasterRuntime?.engineBridge?.refreshWslDistros?.();
    } finally {
      setRefreshingWslDistros(false);
    }
  };

  const updateSensors = (patch: Partial<typeof sensorsStatus>) => {
    if (!sensorsUnlocked) return;
    const isTogglePatch =
      patch.enabled !== undefined ||
      patch.cdcSerialEnabled !== undefined ||
      patch.mid360UdpEnabled !== undefined;
    if (!isTogglePatch) {
      patchSensorsStatus(patch);
    }
    if (!commands.updateSensorsConfig) {
      if (isTogglePatch) patchSensorsStatus(patch);
      return;
    }
    return commands.updateSensorsConfig(patch);
  };

  return {
    sensorsStatus,
    pendingTransitions: sensorsPending,
    unlocked: sensorsUnlocked,
    showWslRow,
    refreshingWslDistros,
    onConfigure: updateSensors,
    onRefreshWslDistros: () => void handleRefreshWslDistros(),
  };
}
