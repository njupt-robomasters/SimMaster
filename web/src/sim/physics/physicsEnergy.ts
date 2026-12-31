import type { PhysicsRobotState, RobotManifest, RobotParameters } from '../types';
import { ChassisEnergy2027 } from '../referee/ChassisEnergy2027';
import type { WorkerStateResponse } from './mujocoWorkerTypes';

export interface LocalChassisEnergySnapshot {
  powerW: number;
  bufferJ: number;
  capacitorJ: number;
  capacityJ: number;
  capacitorRatio: number;
  cutSeconds: number;
  capacitorEnabled: boolean;
  limitEnabled: boolean;
  limitW: number;
}

export interface DrivePower {
  limitW: number;
  externalCutSeconds: number;
  drivePowered: boolean;
  gimbalPowered: boolean;
  refereeDead: boolean;
  limitEnabled: boolean;
}

export function initialDrivePower(manifest?: RobotManifest, limitEnabled = true): DrivePower {
  return {
    limitW: manifest?.directDrive.powerLimit?.maxPowerW ?? 80,
    externalCutSeconds: 0,
    drivePowered: true,
    gimbalPowered: true,
    refereeDead: false,
    limitEnabled,
  };
}

function finiteOr(v: number, fallback: number): number {
  return Number.isFinite(v) ? v : fallback;
}

function bufferEnergy(value: number): number {
  const capacity = ChassisEnergy2027.BUFFER_CAPACITY_J;
  return Math.max(0, Math.min(capacity, finiteOr(value, capacity)));
}

function remainingCut(drive: DrivePower, cut: number): number {
  return Math.max(drive.externalCutSeconds, Math.max(0, finiteOr(cut, 0)));
}

export function workerEnergyTelemetry(
  ws: WorkerStateResponse,
  drive: DrivePower,
  parameters: RobotParameters,
): LocalChassisEnergySnapshot {
  const limitEnabled = !parameters.chassisUnlimitedPower && drive.limitEnabled;
  const capacityJ = Math.max(0, finiteOr(ws.superCapCapacityJ, ChassisEnergy2027.IDEAL_CAP_CAPACITY_J));
  const capacitorJ = Math.max(0, Math.min(capacityJ, finiteOr(ws.superCapEnergyJ, capacityJ)));
  const capacitorRatio =
    capacityJ > 0
      ? Math.max(0, Math.min(1, finiteOr(ws.superCapEnergyRatio, capacitorJ / capacityJ)))
      : 1;
  const limitW =
    Number.isFinite(ws.powerLimitW) && ws.powerLimitW > 0
      ? ws.powerLimitW
      : drive.limitW;
  return {
    powerW: Math.max(0, finiteOr(ws.chassisPowerWatts, 0)),
    bufferJ: bufferEnergy(ws.bufferEnergyJ),
    capacitorJ,
    capacityJ,
    capacitorRatio,
    cutSeconds: remainingCut(drive, ws.chassisCutSeconds),
    capacitorEnabled: parameters.superCapEnabled,
    limitEnabled,
    limitW: Math.max(1, finiteOr(limitW, 80)),
  };
}

export function kinematicEnergyTelemetry(
  state: PhysicsRobotState,
  drive: DrivePower,
  parameters: RobotParameters,
): LocalChassisEnergySnapshot {
  const capacityJ = ChassisEnergy2027.IDEAL_CAP_CAPACITY_J;
  const capacitorRatio = Math.max(0, Math.min(1, finiteOr(state.superCapEnergyRatio, 1)));
  return {
    powerW: Math.max(0, finiteOr(state.chassisPowerWatts, 0)),
    bufferJ: bufferEnergy(state.bufferEnergyJ),
    capacitorJ: capacitorRatio * capacityJ,
    capacityJ,
    capacitorRatio,
    cutSeconds: remainingCut(drive, state.chassisCutSeconds),
    capacitorEnabled: parameters.superCapEnabled,
    limitEnabled: drive.limitEnabled && !parameters.chassisUnlimitedPower,
    limitW: Math.max(1, finiteOr(drive.limitW, 80)),
  };
}

export function applyWorkerEnergy(
  state: PhysicsRobotState,
  ws: WorkerStateResponse,
  drive: DrivePower,
): PhysicsRobotState {
  return {
    ...state,
    chassisPowerWatts: Math.max(0, finiteOr(ws.chassisPowerWatts, 0)),
    superCapEnergyRatio: Math.max(0, Math.min(1, finiteOr(ws.superCapEnergyRatio, 1))),
    bufferEnergyJ: bufferEnergy(ws.bufferEnergyJ),
    chassisCutSeconds: remainingCut(drive, ws.chassisCutSeconds),
  };
}
