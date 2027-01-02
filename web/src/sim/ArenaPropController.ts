import type { ArenaId, MatchSnapshot, RenderPropState } from '@/contracts';
import type { PropPoseStateMsg } from '@/net/ProtoCodec';
import type { RefereeEngine2027 } from './referee/RefereeEngine2027';
import {
  advanceBuildings,
  applyBuildingCommand,
  resetAllBuildingCommits,
  syncBuildings,
} from './props/buildingProps';
import { advanceCoreSide } from './props/coreMotion';
import { applyCoreCommand } from './props/coreProps';
import { advanceEnergyLights, advanceEnergyRotor, applyEnergyCommand, clearEnergyLights } from './props/energyProps';
import { TEAMS, teamIdx } from './props/propOverrides';
import { applyRenderPatch } from './props/propPatch';
import { decodePropCommands, exportPropStates } from './props/propProtocol';
import { buildPropUiSnapshot, buildRenderPropState } from './props/propSnapshots';
import { createPropState, isPropAnimating, resetDeviceState } from './props/propState';
import type {
  ArenaPropCommand,
  ArenaPropDeviceId,
  ArenaPropTeamSide,
  ArenaPropUiSnapshot,
  PropCommandResult,
  PropMatchState,
  RefereeCommit,
} from './props/propTypes';

export { DEFAULT_OUTPOST_ANGULAR_SPEED_RAD_S } from './props/buildingProps';
export { arenaPropCommandToProto } from './props/propProtocol';
export type {
  ArenaPropCommand,
  ArenaPropDeviceId,
  ArenaPropSpinDir,
  ArenaPropTeamSide,
  ArenaPropUiSnapshot,
} from './props/propTypes';

/** Coordinates RMUC 2027 field devices, referee authority and manual control. */
export class ArenaPropController {
  private props = createPropState();
  private propRevision = 0;

  constructor(private readonly rng: () => number = Math.random) {}

  getManualOverrideMask(): number {
    return this.props.overrides.mask;
  }

  hasManualOverride(team: ArenaPropTeamSide, device: ArenaPropDeviceId): boolean {
    return this.props.overrides.has(team, device);
  }

  clearManualOverride(team: ArenaPropTeamSide, device: ArenaPropDeviceId): void {
    this.props.overrides.clear(team, device);
  }

  /** Live activation takes over both faces without resetting the rotor phase. */
  clearEnergyOverrideForLiveRune(): void {
    for (const team of TEAMS) this.props.overrides.clear(team, 'energy');
    clearEnergyLights(this.props.energy);
  }

  resetAll(): void {
    this.props = createPropState();
  }

  matchReset(): void {
    this.resetAll();
  }

  resetDevice(device: ArenaPropDeviceId, team: ArenaPropTeamSide): void {
    resetDeviceState(this.props, device, team);
  }

  isAnimating(): boolean {
    return isPropAnimating(this.props);
  }

  /** The caller commits HP changes to the referee after applying a command. */
  applyCommand(cmd: ArenaPropCommand): PropCommandResult {
    const { buildings, energy, core, overrides } = this.props;
    switch (cmd.type) {
      case 'resetAll':
        this.resetAll();
        return { refereeCommits: resetAllBuildingCommits() };
      case 'resetDevice':
        return resetDeviceState(this.props, cmd.device, cmd.team);
      case 'setEnergySpec':
      case 'setEnergyMotion':
      case 'setEnergyTeam':
      case 'setEnergyBlades':
      case 'energyStep':
      case 'energyAuto':
        applyEnergyCommand(energy, overrides, cmd, this.rng);
        return {};
      case 'setCoreDifficulty':
      case 'setCoreTarget':
      case 'setCorePose':
      case 'setCoreJoints':
      case 'coreStep':
      case 'coreAuto':
        applyCoreCommand(core, overrides, cmd, this.rng);
        return {};
      default:
        return applyBuildingCommand(buildings, overrides, cmd);
    }
  }

  applyRenderPropPatch(patch: Partial<RenderPropState>): RefereeCommit[] {
    return applyRenderPatch(this.props, patch, (cmd) => this.applyCommand(cmd));
  }

  step(arenaId: ArenaId, worldDtSec: number, referee: RefereeEngine2027): void {
    if (arenaId !== 'rmuc2027_7v7' || worldDtSec <= 0 || !Number.isFinite(worldDtSec)) return;
    const snap = referee.getArenaPropState();
    const { buildings, energy, core, overrides } = this.props;
    syncBuildings(buildings, overrides, snap, referee, worldDtSec);
    advanceEnergyRotor(energy, overrides, snap, referee, worldDtSec);
    for (const s of [0, 1] as const) {
      advanceEnergyLights(energy.lights[s], worldDtSec);
      advanceBuildings(buildings, s, worldDtSec, referee);
      advanceCoreSide(core.arms[s], worldDtSec);
    }
  }

  getOutpostKinematicState(team: ArenaPropTeamSide): {
    angleRad: number;
    angularSpeedRadS: number;
    hp: number;
    owner: ArenaPropTeamSide;
  } {
    const o = this.props.buildings.outpost[teamIdx(team)];
    return {
      angleRad: o.angleRad,
      angularSpeedRadS: o.speedRadS * o.normalizedSpeed,
      hp: o.hp,
      owner: o.owner,
    };
  }

  getBaseKinematicState(team: ArenaPropTeamSide): { opening: number; hp: number; offsetMm: number } {
    const b = this.props.buildings.base[teamIdx(team)];
    return { opening: b.opening, hp: b.hp, offsetMm: b.offsetMm };
  }

  toRenderPropState(matchSnap: PropMatchState, referee: RefereeEngine2027): RenderPropState {
    return buildRenderPropState(this.props, matchSnap, referee);
  }

  getUiSnapshot(matchSnap: MatchSnapshot, referee: RefereeEngine2027): ArenaPropUiSnapshot {
    return buildPropUiSnapshot(this.props, this.toRenderPropState(matchSnap, referee));
  }

  exportPropStates(): PropPoseStateMsg[] {
    return exportPropStates(this.props, this.propRevision);
  }

  applyPropPoseState(prop: PropPoseStateMsg): PropCommandResult {
    if (!prop || typeof prop !== 'object') return {};
    if (typeof prop.revision === 'number' && Number.isFinite(prop.revision)) {
      this.propRevision = Math.max(this.propRevision, Math.round(prop.revision));
    } else {
      this.propRevision += 1;
    }

    const commits: RefereeCommit[] = [];
    for (const cmd of decodePropCommands(prop)) {
      const result = this.applyCommand(cmd);
      if (result.refereeCommits?.length) {
        commits.push(...result.refereeCommits);
      } else if (result.refereeAction !== undefined && result.refereeValue !== undefined) {
        commits.push({ refereeAction: result.refereeAction, refereeValue: result.refereeValue });
      }
    }
    if (commits.length === 0) return {};
    if (commits.length === 1) return commits[0];
    return { ...commits[commits.length - 1], refereeCommits: commits };
  }

  hydrateFromPropStates(states: readonly PropPoseStateMsg[]): RefereeCommit[] {
    const commits: RefereeCommit[] = [];
    this.resetAll();
    for (const p of states) {
      const result = this.applyPropPoseState(p);
      if (result.refereeCommits?.length) {
        commits.push(...result.refereeCommits);
      } else if (result.refereeAction !== undefined && result.refereeValue !== undefined) {
        commits.push({ refereeAction: result.refereeAction, refereeValue: result.refereeValue });
      }
    }
    return commits;
  }
}
