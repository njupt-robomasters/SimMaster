import {
  emitRefereeEvent, isHeavyId, isRobotAlive, MATCH_STAGE,
  type RefereeRuntimeState,
} from './refereeInternalTypes';
import { refreshHeavyAttributes, tryInstallLauncher } from './refereeHeavyLauncher';
import { updateHealingRate } from './refereeSupply';
import { stopAssembly } from './refereeAssembly';

const FIRST_REWARDS = [0, 40, 20, 20, 40] as const;
const REPEAT_REWARDS = [0, 4, 8, 12] as const;

/** Consume an adjudicated core task, never a visual animation or a practice demo. */
export function completeAssemblyState(state: RefereeRuntimeState, robotId: number, difficulty: number): boolean {
  const robot = state.robots.get(robotId);
  if (state.rules.arenaId !== 'rmuc2027_7v7' || state.stage !== MATCH_STAGE.InProgress ||
      !robot || !isHeavyId(robot.id) || !robot.isOnline || !isRobotAlive(robot)) return false;
  const team = state[robot.team];
  if (team.assembly.difficulty !== difficulty || !team.assembly.inPosition) return false;
  stopAssembly(team.assembly);
  if (difficulty > team.assemblyLevel) {
    team.assemblyLevel = difficulty;
    team.assembly.immunityUsed = 0;
    team.assemblyIncome += FIRST_REWARDS[difficulty];
    tryInstallLauncher(state, robot);
    refreshHeavyAttributes(state, robot);
    updateHealingRate(state, robot);
  } else {
    team.assemblyIncome += REPEAT_REWARDS[difficulty];
  }
  state.sequence++;
  return true;
}

/** 6:59 is the first second of RMUC. Its 5:59 payment is due after 60 s, not 61 s. */
export function advancePeriodicGoldState(state: RefereeRuntimeState, step: number): void {
  const league = state.rules.arenaId === 'rmul2027_3v3';
  if (!league && state.rules.arenaId !== 'rmuc2027_7v7') return;
  const minute = Math.floor((state.matchElapsed + 1e-8) / 60);
  if (minute * 60 > state.matchElapsed - step + 1e-8 && minute * 60 < state.rules.matchSeconds) {
    const amount = league ? (minute > 2 ? 300 : 200) : (minute === 6 ? 300 : 100);
    state.red.gold += amount;
    state.blue.gold += amount;
    emitRefereeEvent(state, 'periodic_gold', `获得 ${amount} 金币`, 'info', 0);
  }
  if (league) return;
  for (const team of [state.red, state.blue]) {
    if (team.assemblyIncome <= 0) continue;
    team.assemblyClock += step;
    if (team.assemblyClock < 10 - 1e-8) continue;
    team.assemblyClock = Math.max(0, team.assemblyClock - 10);
    team.gold += team.assemblyIncome;
  }
}

export function awardDisadvantageCompensationState(state: RefereeRuntimeState): void {
  if (state.rules.arenaId !== 'rmul2027_3v3') return;
  const diff = Math.abs(state.red.control - state.blue.control);
  const thresholds = diff >= 400 ? 2 : diff >= 200 ? 1 : 0;
  const trailing = state.red.control < state.blue.control ? state.red : state.blue;
  while (trailing.compensationSteps < thresholds) {
    const deficit = trailing.compensationSteps === 0 ? 200 : 400;
    trailing.gold += 200;
    trailing.compensationSteps++;
    emitRefereeEvent(
      state, 'comeback_bonus',
      `${trailing.team === 'red' ? '红方' : '蓝方'}控制度落后 ${deficit}，获得 200 金币`,
      'info', trailing.team === 'red' ? 1 : 2,
    );
  }
}
