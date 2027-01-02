import type { CorePose6 } from '../coreIk';
import type { RefereeEngine2027 } from '../referee/RefereeEngine2027';

export type ArenaPropDeviceId = 'base' | 'station' | 'energy' | 'outpost' | 'core';
export type ArenaPropTeamSide = 'red' | 'blue';
export type ArenaPropSpinDir = 'stop' | 'ccw' | 'cw';
export type TeamPair<T> = [T, T];
export type PropMatchState = ReturnType<RefereeEngine2027['getArenaPropState']>;

export interface RefereeCommit {
  refereeAction: string;
  refereeValue: number;
}

export interface PropCommandResult extends Partial<RefereeCommit> {
  refereeCommits?: RefereeCommit[];
}

export interface ArenaPropUiSnapshot {
  manualOverrideMask: number;
  energySpec: 0 | 1;
  energyRunning: boolean;
  energyReverse: boolean;
  energyAngleRad: number;
  energyTeam: 'none' | 'red' | 'blue';
  difficulty: 0 | 1 | 2 | 3;
  base: TeamPair<{ hp: number; opening: number; offsetMm: number; moving: boolean }>;
  station: TeamPair<{ door: number; moving: boolean }>;
  outpost: TeamPair<{
    hp: number;
    owner: ArenaPropTeamSide;
    spinDir: ArenaPropSpinDir;
    speedRadS: number;
    angleRad: number;
    angularSpeedRadS: number;
  }>;
  energy: TeamPair<{
    stage: number;
    litMask: number;
    lockedMask: number;
    progress: number;
    inStepMode: boolean;
    canStep: boolean;
    awaitingResetStep: boolean;
    locked: boolean;
    stepCurrent: number;
    stepTotal: number;
  }>;
  core: TeamPair<{
    level: number;
    stage: number;
    targetDeg: number;
    residualMm: number;
    pose: CorePose6;
    turnDeg: number;
    shoulderDeg: number;
    elbowDeg: number;
    wristDeg: number;
    yawDeg: number;
    spinDeg: number;
    rollDeg: number;
    liftMm: number;
    pitchDeg: number;
    inStepMode: boolean;
    canStep: boolean;
    locked: boolean;
    stepCurrent: number;
    stepTotal: number;
  }>;
}

export type BuildingCommand =
  | { type: 'setBaseHp'; team: ArenaPropTeamSide; hp: number; commit?: boolean }
  | { type: 'setBaseOpening'; team: ArenaPropTeamSide; opening: number }
  | { type: 'setBaseOpenSmooth'; team: ArenaPropTeamSide; open: boolean }
  | { type: 'setBaseCrownOffsetMm'; team: ArenaPropTeamSide; offsetMm: number }
  | { type: 'setStationDoor'; team: ArenaPropTeamSide; door: number }
  | { type: 'setStationDoorSmooth'; team: ArenaPropTeamSide; open: boolean }
  | { type: 'setOutpostHp'; team: ArenaPropTeamSide; hp: number; commit?: boolean }
  | { type: 'setOutpostSpin'; team: ArenaPropTeamSide; spinDir: ArenaPropSpinDir }
  | { type: 'setOutpostBrakeSmooth'; team: ArenaPropTeamSide }
  | { type: 'setOutpostSpeed'; team: ArenaPropTeamSide; speedRadS: number }
  | { type: 'setOutpostAngle'; team: ArenaPropTeamSide; angleRad: number }
  | { type: 'setOutpostOwner'; team: ArenaPropTeamSide; owner: ArenaPropTeamSide };

export type EnergyCommand =
  | { type: 'setEnergySpec'; team: ArenaPropTeamSide; isLarge: boolean }
  | { type: 'setEnergyMotion'; team: ArenaPropTeamSide; spinDir: ArenaPropSpinDir }
  | { type: 'setEnergyTeam'; team: 'none' | ArenaPropTeamSide }
  | { type: 'setEnergyBlades'; team: ArenaPropTeamSide; litMask: number; lockedMask: number }
  | { type: 'energyStep'; team: ArenaPropTeamSide; isLarge?: boolean }
  | { type: 'energyAuto'; team: ArenaPropTeamSide; isLarge?: boolean };

export type CoreCommand =
  | { type: 'setCoreDifficulty'; difficulty: 0 | 1 | 2 | 3 }
  | { type: 'coreStep'; team: ArenaPropTeamSide; difficulty?: 0 | 1 | 2 | 3 }
  | { type: 'coreAuto'; team: ArenaPropTeamSide; difficulty?: 0 | 1 | 2 | 3 }
  | { type: 'setCoreTarget'; team: ArenaPropTeamSide; targetDeg: number }
  | { type: 'setCorePose'; team: ArenaPropTeamSide; index: 0 | 1 | 2 | 3 | 4 | 5; value: number }
  | {
      type: 'setCoreJoints';
      team: ArenaPropTeamSide;
      turnDeg?: number;
      joints?: Partial<
        Record<'shoulder' | 'elbow' | 'wrist' | 'yaw' | 'spin' | 'roll' | 'lift' | 'pitch', number>
      >;
    };

export type ArenaPropCommand =
  | { type: 'resetAll' }
  | { type: 'resetDevice'; device: ArenaPropDeviceId; team: ArenaPropTeamSide }
  | BuildingCommand
  | EnergyCommand
  | CoreCommand;
