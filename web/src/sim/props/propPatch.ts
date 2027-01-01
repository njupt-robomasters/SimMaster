import type { RenderPropState } from '@/contracts';
import { TEAMS, teamIdx } from './propOverrides';
import type { PropState } from './propState';
import type { ArenaPropCommand, PropCommandResult, RefereeCommit } from './propTypes';

type Dispatch = (cmd: ArenaPropCommand) => PropCommandResult;

function patchEnergy(
  { energy, overrides }: PropState,
  patch: Partial<RenderPropState>,
  dispatch: Dispatch,
): void {
  const targetTeam = patch.powerRuneTeam === 'blue' ? 'blue' : 'red';
  if (typeof patch.powerRuneLargeMode === 'boolean') {
    dispatch({ type: 'setEnergySpec', team: targetTeam, isLarge: patch.powerRuneLargeMode });
  }
  if (typeof patch.powerRuneAngleRad === 'number') {
    energy.angleRad = patch.powerRuneAngleRad;
    energy.running = false;
    overrides.mark(targetTeam, 'energy');
  }
  if (patch.powerRuneTeam === 'none') {
    dispatch({ type: 'setEnergyTeam', team: 'none' });
    return;
  }

  const { powerRuneLitMask: lit, powerRuneLockedMask: locked } = patch;
  if (patch.powerRuneTeam === undefined && typeof lit !== 'number' && typeof locked !== 'number') return;
  const team = (patch.powerRuneTeam ?? energy.activeTeam) === 'blue' ? 'blue' : 'red';
  const cur = energy.lights[teamIdx(team)];
  dispatch({
    type: 'setEnergyBlades',
    team,
    litMask: typeof lit === 'number' ? lit : cur.custom ? cur.customLitMask : cur.mask | cur.completed,
    lockedMask: typeof locked === 'number' ? locked
      : cur.custom ? cur.customLockedMask : cur.stage === 2 ? 0x1f : cur.completed,
  });
}

/** Translate only the supplied fields. Return HP commits in base, outpost and team order. */
export function applyRenderPatch(
  state: PropState,
  patch: Partial<RenderPropState>,
  dispatch: Dispatch,
): RefereeCommit[] {
  const commits: RefereeCommit[] = [];
  function collect({ refereeAction, refereeValue }: PropCommandResult) {
    if (refereeAction !== undefined && refereeValue !== undefined) {
      commits.push({ refereeAction, refereeValue });
    }
  }
  for (const team of TEAMS) {
    const hp = patch[`${team}BaseHp`];
    const opening = patch[`${team}BaseOpening`];
    const offsetMm = patch[`${team}BaseCrownOffsetMm`];
    if (typeof hp === 'number') collect(dispatch({ type: 'setBaseHp', team, hp, commit: true }));
    if (typeof opening === 'number') dispatch({ type: 'setBaseOpening', team, opening });
    if (typeof offsetMm === 'number') dispatch({ type: 'setBaseCrownOffsetMm', team, offsetMm });
  }
  for (const team of TEAMS) {
    const hp = patch[`${team}OutpostHp`];
    const owner = patch[`${team}OutpostOwner`];
    const angleRad = patch[`${team}OutpostAngleRad`];
    const door = team === 'red' ? patch.stationDoorOpenRed : patch.stationDoorOpenBlue;
    if (typeof hp === 'number') collect(dispatch({ type: 'setOutpostHp', team, hp, commit: true }));
    if (owner === 'red' || owner === 'blue') dispatch({ type: 'setOutpostOwner', team, owner });
    if (typeof angleRad === 'number') dispatch({ type: 'setOutpostAngle', team, angleRad });
    if (typeof door === 'number') dispatch({ type: 'setStationDoor', team, door });
  }
  patchEnergy(state, patch, dispatch);
  for (const team of TEAMS) {
    const targetDeg = patch[`${team}CoreTargetDeg`];
    const turnDeg = patch[`${team}CoreTurnDeg`];
    const joints = patch[`${team}CoreJoints`];
    if (typeof targetDeg === 'number') dispatch({ type: 'setCoreTarget', team, targetDeg });
    if (typeof turnDeg === 'number' || joints !== undefined) {
      dispatch({ type: 'setCoreJoints', team, turnDeg, joints });
    }
  }
  return commits;
}
