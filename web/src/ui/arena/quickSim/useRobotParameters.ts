import { useState } from 'react';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import {
  patchUserPreferences,
  readUserPreferences,
  resolveHydratedDirectParams,
} from '@/app/UserPreferencesStore';
import { DEFAULT_ROBOT_PARAMETERS, type RobotParameters } from '@/sim/types';
import { LAUNCHER_FIELDS, resolveWeaponAmmoType } from '@/sim/launcherSettings';
import { useAppStore } from '@/store';
import type { RobotCatalogEntry } from '@/store/types';

const DEFAULT_MCU_SUPPLY_VOLTAGE_V = 25.2;
const DEFAULT_MCU_BATTERY_RESISTANCE_MOHM = 40;

type LauncherFields = (typeof LAUNCHER_FIELDS)[keyof typeof LAUNCHER_FIELDS];
type ElectricalConfig = Parameters<typeof simMasterRuntime.engineBridge.setMcuElectricalConfig>[0];
type PatchParameters = (patch: Partial<RobotParameters>) => void;

function electricalConfig(patch: Partial<RobotParameters>, launcher: LauncherFields): ElectricalConfig {
  const mcuLivePatch: ElectricalConfig = {};
  if (patch.wheelFriction !== undefined) mcuLivePatch.wheelFriction = patch.wheelFriction;
  if (patch.chassisUnlimitedPower !== undefined) {
    mcuLivePatch.chassisUnlimitedPower = patch.chassisUnlimitedPower;
  }
  if (patch.superCapEnabled !== undefined) mcuLivePatch.superCapEnabled = patch.superCapEnabled;
  if (patch[launcher.range] !== undefined) {
    mcuLivePatch.muzzleSpeedRangeMps = patch[launcher.range];
  }
  if (patch.dispersionDistanceM !== undefined) {
    mcuLivePatch.ballisticDispersionDistM = patch.dispersionDistanceM;
  }
  return mcuLivePatch;
}

function useMcuEnergy(patchParams: PatchParameters) {
  const [mcuSupplyVoltageV, setMcuSupplyVoltageV] = useState(() =>
    readUserPreferences().mcuSupplyVoltageV ??
      simMasterRuntime?.engineBridge?.getMcuSupplyVoltage?.() ??
      DEFAULT_MCU_SUPPLY_VOLTAGE_V,
  );
  const [mcuBatteryResistanceMilliOhm, setMcuBatteryResistanceMilliOhm] = useState(() =>
    readUserPreferences().mcuBatteryResistanceMOhm ??
      simMasterRuntime?.engineBridge?.getMcuBatteryResistanceMilliOhm?.() ??
      DEFAULT_MCU_BATTERY_RESISTANCE_MOHM,
  );

  const updateMcuSupplyVoltage = (nextVoltageV: number) => {
    setMcuSupplyVoltageV(nextVoltageV);
    patchUserPreferences({ mcuSupplyVoltageV: nextVoltageV });
    simMasterRuntime?.engineBridge?.setMcuSupplyVoltage?.(nextVoltageV);
  };

  const updateMcuBatteryResistance = (nextResistanceMilliOhm: number) => {
    const clamped = Math.max(0, Math.min(100, Math.round(nextResistanceMilliOhm)));
    setMcuBatteryResistanceMilliOhm(clamped);
    patchUserPreferences({ mcuBatteryResistanceMOhm: clamped });
    simMasterRuntime?.engineBridge?.setMcuElectricalConfig?.({
      batteryResistanceMilliOhm: clamped,
    });
  };

  const resetMcuEnergyParams = () => {
    setMcuSupplyVoltageV(DEFAULT_MCU_SUPPLY_VOLTAGE_V);
    setMcuBatteryResistanceMilliOhm(DEFAULT_MCU_BATTERY_RESISTANCE_MOHM);
    patchUserPreferences({
      mcuSupplyVoltageV: DEFAULT_MCU_SUPPLY_VOLTAGE_V,
      mcuBatteryResistanceMOhm: DEFAULT_MCU_BATTERY_RESISTANCE_MOHM,
    });
    simMasterRuntime?.engineBridge?.setMcuElectricalConfig?.({
      supplyVoltageV: DEFAULT_MCU_SUPPLY_VOLTAGE_V,
      batteryResistanceMilliOhm: DEFAULT_MCU_BATTERY_RESISTANCE_MOHM,
    });
    patchParams({
      wheelFriction: DEFAULT_ROBOT_PARAMETERS.wheelFriction,
      superCapEnabled: DEFAULT_ROBOT_PARAMETERS.superCapEnabled,
      chassisUnlimitedPower: DEFAULT_ROBOT_PARAMETERS.chassisUnlimitedPower,
    });
  };

  return {
    mcuSupplyVoltageV, mcuBatteryResistanceMilliOhm,
    updateMcuSupplyVoltage, updateMcuBatteryResistance, resetMcuEnergyParams,
  };
}

export interface RobotParameterOptions {
  activeRobot?: RobotCatalogEntry;
  selectedRobotId: number;
  onDirectParamsChange?: PatchParameters;
}

/** The selection, room overrides and personal defaults all survive a change of control mode. */
export function useRobotParameters({ activeRobot, selectedRobotId, onDirectParamsChange }: RobotParameterOptions) {
  const launcher = LAUNCHER_FIELDS[resolveWeaponAmmoType(selectedRobotId, activeRobot)];
  const followHostRobotParams = useAppStore((s) => s.lobbyRules.followHostRobotParams);
  const commands = useAppStore((s) => s.commands);
  const [personalParams, setPersonalParams] = useState<RobotParameters>(() =>
    resolveHydratedDirectParams(readUserPreferences().directControlParams),
  );
  const roomParams = useAppStore((s) => s.roomRobotParameters);
  const selfMember = useAppStore((s) => s.roomMembers.find((m) => m.uid === s.identity?.publicPlayerId));
  const hostUid = useAppStore((s) => s.hostUid);
  const followsHost = Boolean(roomParams && followHostRobotParams && selfMember?.uid !== hostUid);
  const readOnlyParams = followsHost && !selfMember?.isAdmin;
  const params = roomParams ? { ...personalParams, ...roomParams } : personalParams;

  const patchParams = (patch: Partial<RobotParameters>) => {
    if (readOnlyParams) return;
    if (!followsHost) {
      const next = { ...personalParams, ...patch };
      setPersonalParams(next);
      patchUserPreferences({ directControlParams: next });
      const mcuLivePatch = electricalConfig(patch, launcher);
      if (Object.keys(mcuLivePatch).length > 0) {
        simMasterRuntime?.engineBridge?.setMcuElectricalConfig?.(mcuLivePatch);
      }
    }
    if (onDirectParamsChange) {
      onDirectParamsChange(patch);
    } else {
      void commands.updateRobotParams?.(patch);
    }
  };

  const resetDriveParams = () => {
    patchParams({
      directControlMoveSpeedMps: DEFAULT_ROBOT_PARAMETERS.directControlMoveSpeedMps,
      directControlSpinRateRadS: DEFAULT_ROBOT_PARAMETERS.directControlSpinRateRadS,
      directControlMoveAccelMps2: DEFAULT_ROBOT_PARAMETERS.directControlMoveAccelMps2,
      directControlSpinAccelRadS2: DEFAULT_ROBOT_PARAMETERS.directControlSpinAccelRadS2,
      jumpHeightM: DEFAULT_ROBOT_PARAMETERS.jumpHeightM,
      wheelFriction: DEFAULT_ROBOT_PARAMETERS.wheelFriction,
      superCapEnabled: DEFAULT_ROBOT_PARAMETERS.superCapEnabled,
      chassisUnlimitedPower: DEFAULT_ROBOT_PARAMETERS.chassisUnlimitedPower,
    });
  };

  const resetLauncherParams = () => {
    patchParams({
      [launcher.speed]: DEFAULT_ROBOT_PARAMETERS[launcher.speed],
      directControlFireRateHz: DEFAULT_ROBOT_PARAMETERS.directControlFireRateHz,
      [launcher.range]: DEFAULT_ROBOT_PARAMETERS[launcher.range],
      dispersionDistanceM: DEFAULT_ROBOT_PARAMETERS.dispersionDistanceM,
      directControlHeatProtectionEnabled: DEFAULT_ROBOT_PARAMETERS.directControlHeatProtectionEnabled,
    });
  };

  const resetAimParams = () => {
    patchParams({
      autoAimMode: DEFAULT_ROBOT_PARAMETERS.autoAimMode,
      autoAimFovDeg: DEFAULT_ROBOT_PARAMETERS.autoAimFovDeg,
    });
  };

  const resetMcuSpreadParams = () => {
    patchParams({
      [launcher.range]: DEFAULT_ROBOT_PARAMETERS[launcher.range],
      dispersionDistanceM: DEFAULT_ROBOT_PARAMETERS.dispersionDistanceM,
    });
  };

  const energy = useMcuEnergy(patchParams);
  return {
    params, launcher, readOnlyParams, patchParams, energy,
    resetDriveParams, resetLauncherParams, resetAimParams, resetMcuSpreadParams,
  };
}
