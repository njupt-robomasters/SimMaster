import { useState } from 'react';
import { isMobileArena } from '@/mobileArena';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import {
  patchUserPreferences,
  readUserPreferences,
  resolveHydratedDirectParams,
} from '@/app/UserPreferencesStore';
import { DEFAULT_ROBOT_PARAMETERS, type RobotParameters } from '@/sim/types';
import { LAUNCHER_FIELDS, resolveWeaponAmmoType } from '@/sim/launcherSettings';
import { robotParameterPatch, type RobotParameterPatch } from '@/sim/robotParameterPatch';
import { useAppStore } from '@/store';
import type { RobotCatalogEntry } from '@/store/types';

const DEFAULT_MCU_SUPPLY_VOLTAGE_V = 25.2;
const DEFAULT_MCU_BATTERY_RESISTANCE_MOHM = 40;

type PatchParameters = (patch: RobotParameterPatch) => void;

export function useMcuEnergy(patchParams: PatchParameters) {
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

/** Keep both launcher profiles local across seat and control mode changes. */
export function useRobotParameters({ activeRobot, selectedRobotId, onDirectParamsChange }: RobotParameterOptions) {
  const ammoType = resolveWeaponAmmoType(selectedRobotId, activeRobot);
  const launcher = LAUNCHER_FIELDS[ammoType];
  const updateRobotParams = useAppStore((s) => s.commands.updateRobotParams);
  const [params, setParams] = useState<RobotParameters>(() =>
    resolveHydratedDirectParams(readUserPreferences().directControlParams),
  );

  const patchParams: PatchParameters = (patch) => {
    const next = { ...params, ...patch };
    setParams(next);
    patchUserPreferences({ directControlParams: next });
    // The registered command owns the MCU write. Standalone panels have no command bus.
    if (!updateRobotParams && !isMobileArena()) {
      const { electrical } = robotParameterPatch(patch, ammoType);
      if (electrical) simMasterRuntime.engineBridge.setMcuElectricalConfig(electrical);
    }
    void (onDirectParamsChange ?? updateRobotParams)?.(patch);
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

  return {
    params, launcher, patchParams,
    resetDriveParams, resetLauncherParams, resetAimParams, resetMcuSpreadParams,
  };
}
