import type { MatchStage, PlayerActionKind } from '@/contracts';
import type { ArenaPropController } from '../ArenaPropController';
import type { PhysicsBridge } from '../physics/PhysicsBridge';
import { MATCH_STAGE, type RefereeEngine2027 } from '../referee/RefereeEngine2027';
import { isReservedAerialSeat } from '../referee/RuleSet2027';
import type { SessionAuthority } from './SessionAuthority';
import type { SessionCombat } from './SessionCombat';
import type { SessionDrive } from './SessionDrive';
import type { SessionFrames } from './SessionFrames';
import type { SessionProps } from './SessionProps';
import type { SessionRoster } from './SessionRoster';
import { SessionSignal } from './SessionSignal';
import type { SessionView } from './SessionView';

type CommandResult = 'applied' | 'ignored' | 'reset-match' | 'reset-robot' | 'start-match';

function clearOverride(props: ArenaPropController, action: string, id: number): void {
  switch (action) {
    case 'trigger-rune': props.clearEnergyOverrideForLiveRune(); break;
    case 'set-red-base-hp': props.clearManualOverride('red', 'base'); break;
    case 'set-blue-base-hp': props.clearManualOverride('blue', 'base'); break;
    case 'set-red-outpost-hp': props.clearManualOverride('red', 'outpost'); break;
    case 'set-blue-outpost-hp': props.clearManualOverride('blue', 'outpost'); break;
    case 'destroy-outpost': props.clearManualOverride(id === 2 || id >= 100 ? 'blue' : 'red', 'outpost'); break;
  }
}

/** Match-wide resets also affect transient systems. The session coordinates those effects after dispatch. */
function dispatchRefereeCommand(
  roster: SessionRoster, props: ArenaPropController, stage: () => MatchStage,
  action: string, id: number, value?: number,
): CommandResult {
  const { referee } = roster;
  if (action === 'set-robot-hp' || action === 'set_robot_hp') action = 'set-hp';
  switch (action) {
    case 'pause-toggle':
      if (stage() === MATCH_STAGE.Paused) referee.resume();
      else referee.pause();
      break;
    case 'trigger-rune-small':
    case 'trigger-rune-large':
      props.clearEnergyOverrideForLiveRune();
      referee.selectPracticeRune(id, action === 'trigger-rune-large');
      referee.triggerPowerRune(id);
      break;
    case 'teleport_spawn':
    case 'teleport-spawn':
    case 'force_login_robot':
    case 'force-login-robot': {
      const login = action === 'force_login_robot' || action === 'force-login-robot';
      if (login && isReservedAerialSeat(id)) return 'ignored';
      referee.applyCommand(action, id, value);
      roster.place(id, login);
      roster.syncPositions();
      break;
    }
    case 'reset_robot':
    case 'reset-robot':
      return 'reset-robot';
    case 'reset':
    case 'reset_match':
    case 'reset-match':
      return 'reset-match';
    default: {
      const wasInMatch = referee.isInMatch;
      referee.applyCommand(action, id, value);
      clearOverride(props, action, id);
      if (!wasInMatch && referee.isInMatch) return 'start-match';
    }
  }
  return 'applied';
}

/** Practice can revive immediately. During a match the timed respawn takes priority. */
function dispatchPlayerAction(
  referee: RefereeEngine2027, physics: Pick<PhysicsBridge, 'uprightRobot'>, props: ArenaPropController,
  id: number, action: PlayerActionKind, amount?: number,
): boolean {
  switch (action) {
    case 'buy-ammo': referee.buyAmmo(id, { amount }); break;
    case 'buy-hp': referee.buyRemoteHealth(id); break;
    case 'confirm-respawn':
      return referee.isPractice
        ? referee.respawnOutsideMatch(id) || referee.beginRespawn(id)
        : referee.beginRespawn(id) || referee.respawnOutsideMatch(id);
    case 'buy-respawn': return referee.buyRespawn(id).accepted;
    case 'remote-ammo': referee.buyAmmo(id, { remote: true, amount }); break;
    case 'trigger-power-rune':
      props.clearEnergyOverrideForLiveRune();
      referee.triggerPowerRune(id);
      break;
    case 'upright-robot': physics.uprightRobot(id); break;
    case 'toggle-chassis-priority': referee.toggleChassisPriority(id); break;
    case 'toggle-weapon-priority': referee.toggleWeaponPriority(id); break;
  }
  return false;
}

/** Commands and timed stage transitions apply the same match reset and power rules. */
export class SessionMatch {
  readonly reset = new SessionSignal<[number]>();
  powerRuneHeld = false;
  onlineSeats: (() => ReadonlySet<number> | null) | null = null;

  constructor(
    private readonly roster: SessionRoster,
    private readonly authority: SessionAuthority,
    private readonly props: SessionProps,
    private readonly frames: SessionFrames,
    private readonly physics: Pick<PhysicsBridge, 'uprightRobot'>,
    private readonly drive: Pick<SessionDrive, 'syncRails'>,
    private readonly view: Pick<SessionView, 'clearEdges' | 'reconcile'>,
    private readonly combat: Pick<SessionCombat, 'resetMatch' | 'rounds'>,
  ) {}

  private resetField(): void {
    this.combat.resetMatch();
    this.powerRuneHeld = false;
    this.props.resetMatch();
  }

  private respawnMatch(): void {
    this.resetField();
    this.view.clearEdges();
    this.roster.respawnOnline();
    this.frames.publish();
  }

  applyRemoteReset(sequence: number): void {
    this.authority.acceptReset(this.roster.referee, sequence);
    this.respawnMatch();
    this.props.notify();
  }

  selectPracticeRune(large: boolean): void {
    const { localRobotId, referee } = this.roster;
    this.props.controller.clearEnergyOverrideForLiveRune();
    referee.selectPracticeRune(localRobotId > 0 ? localRobotId : 3, large);
    this.frames.publish();
    this.props.notify();
  }

  playerAction(action: PlayerActionKind, amount?: number): void {
    const { localRobotId, isSpectator, referee } = this.roster;
    if (this.authority.blocked || isSpectator || localRobotId <= 0) return;
    const revived = dispatchPlayerAction(referee, this.physics, this.props.controller, localRobotId, action, amount);
    if (action === 'trigger-power-rune') {
      this.frames.refreshRender();
      this.props.notify();
    }
    if (revived) {
      this.roster.syncPositions();
      this.drive.syncRails(localRobotId);
      this.frames.publish();
    } else this.frames.refreshMatch();
  }

  refereeCommand(action: string, targetId?: number, value?: number): void {
    if (this.authority.blocked) return;
    const id = targetId ?? (this.roster.localRobotId > 0 ? this.roster.localRobotId : 3);
    const result = dispatchRefereeCommand(this.roster, this.props.controller,
      () => this.frames.latestMatch.stage, action, id, value);
    if (result === 'ignored') return;
    if (result === 'reset-robot') {
      this.combat.rounds.forgetSpeed(id);
      this.roster.resetRobot(id);
    } else if (result === 'reset-match') {
      const sequence = this.roster.resetMatch(this.onlineSeats?.() ?? null);
      this.respawnMatch();
      this.reset.emit(sequence);
    } else if (result === 'start-match') this.resetField();
    this.drive.syncRails();
    this.roster.syncColliders();
    this.view.reconcile();
    this.frames.publish();
    this.props.notify();
  }

  advance(stage: MatchStage, worldDtSec: number): void {
    const { localRobotId, referee, arenaId } = this.roster;
    const props = this.props.controller;
    if (!this.authority.blocked) {
      this.roster.syncPositions();
      if (localRobotId > 0 && referee.updatePowerRuneHold(localRobotId, this.powerRuneHeld, worldDtSec)) {
        props.clearEnergyOverrideForLiveRune();
      }
      referee.advance(worldDtSec);
    }
    if (stage !== MATCH_STAGE.InProgress && referee.currentStage === MATCH_STAGE.InProgress) this.resetField();
    props.step(arenaId, worldDtSec, referee);
  }
}
