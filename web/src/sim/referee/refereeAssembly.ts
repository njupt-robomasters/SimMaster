import {
  canActivateRobot, isHeavyId, MATCH_STAGE, oppositeTeam,
  type RefereeRuntimeState,
} from './refereeInternalTypes';

export function initialAssembly() {
  return { difficulty: 0, immunityUsed: 0, offCard: 0, inPosition: false, timeLeft: 0, escape: 0 };
}

export type AssemblyTask = ReturnType<typeof initialAssembly>;

export function startAssembly(state: RefereeRuntimeState, id: number, difficulty: number): boolean {
  const robot = state.robots.get(id);
  if (!robot || !isHeavyId(id) || !canActivateRobot(robot) || !(robot.activeZoneMask & 2) ||
      state.stage !== MATCH_STAGE.InProgress || state.rules.arenaId !== 'rmuc2027_7v7') return false;
  const team = state[robot.team];
  const other = state[oppositeTeam(robot.team)].assembly;
  if (!Number.isInteger(difficulty) || difficulty < 1 || difficulty > 4 ||
      difficulty > team.assemblyLevel + 1 || (difficulty === 4 && team.assemblyLevel === 4) ||
      state.matchElapsed + 1e-8 < (difficulty - 1) * 60 || team.assembly.difficulty ||
      other.difficulty === 4 || (difficulty === 4 && other.difficulty)) return false;
  team.assembly.escape = 0;
  team.assembly.difficulty = difficulty;
  state.sequence++;
  return true;
}

export function stopAssembly(task: AssemblyTask): void {
  Object.assign(task, initialAssembly(), { immunityUsed: task.immunityUsed });
}

export function readyAssembly(state: RefereeRuntimeState, id: number): void {
  const robot = state.robots.get(id);
  if (!robot || !isHeavyId(id) || state.stage !== MATCH_STAGE.InProgress) return;
  const task = state[robot.team].assembly;
  if (!task.difficulty || task.inPosition) return;
  task.inPosition = true;
  task.timeLeft = task.difficulty === 4 ? 45 : 0;
  state.sequence++;
}

export function cancelAssembly(state: RefereeRuntimeState, id: number): void {
  const robot = state.robots.get(id);
  if (!robot || !isHeavyId(id) || state.stage !== MATCH_STAGE.InProgress) return;
  stopAssembly(state[robot.team].assembly);
  state.sequence++;
}

export function advanceAssembly(state: RefereeRuntimeState, dt: number): void {
  for (const team of [state.red, state.blue]) {
    const task = team.assembly;
    task.escape = Math.max(0, task.escape - dt);
    if (!task.difficulty) continue;
    const robot = state.robots.get(team.team === 'red' ? 1 : 101);
    if (!robot) continue;
    if (robot.activeZoneMask & 2) task.immunityUsed = Math.min(45, task.immunityUsed + dt);
    task.offCard = robot.rfidMask & 2n ? 0 : task.offCard + dt;
    const timed = task.difficulty === 4 && task.inPosition;
    if (timed) task.timeLeft = Math.max(0, task.timeLeft - dt);
    if (task.offCard >= 15 - 1e-8 || (timed && task.timeLeft <= 1e-8)) stopAssembly(task);
  }
}
