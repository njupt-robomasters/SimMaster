import { describe, expect, it } from 'vitest';
import { RefereeEngine2027 } from '../RefereeEngine2027';
import { MatchWinReasonCode } from '../RuleSet2027';
import { getRobotDamageBreakdown } from '../refereeDamageAccounting';
import { MATCH_STAGE } from '../refereeInternalTypes';
import {
  advanceRefereeState,
  pauseMatchState,
  resumeMatchState,
  skipToStageState,
} from '../refereeLifecycle';
import {
  applyChassisOverpowerState,
  issueAllRedCardsState,
  issueDualYellowCardState,
  issueRedCardState,
  issueYellowCardState,
} from '../refereePenalties';
import { refreshFieldRewards } from '../refereeProgression';
import { onRobotDeathState } from '../refereeRespawn';
import {
  checkImmediateWinnerState,
  determineTimedWinnerState,
  issueForfeitState,
  settleMatchState,
} from '../refereeSettlement';
import { createRefereeRuntimeState } from '../refereeStateFactory';

function start(arena: 'rmuc2027_7v7' | 'rmul2027_1v1' | 'rmul2027_3v3' = 'rmuc2027_7v7') {
  const state = createRefereeRuntimeState(arena, () => 0);
  skipToStageState(state, MATCH_STAGE.InProgress);
  return state;
}

describe('2027 power cuts and cards', () => {
  it('cuts only the chassis for five seconds without damage or combat', () => {
    const state = start();
    const robot = state.robots.get(3)!;
    expect(applyChassisOverpowerState(state, robot.id)).toBe(true);
    expect(robot).toMatchObject({
      hp: 200, chassisCutSeconds: 5, overpowerRemainingSeconds: 5, lastCombatActionTime: null,
    });
    expect(getRobotDamageBreakdown(robot).overpower).toBe(0);
    expect(state.red.firstDamageTime).toBeNull();
    expect(applyChassisOverpowerState(state, robot.id)).toBe(false);
  });

  it('keeps power cuts independent from the sentry card timer', () => {
    const state = start();
    const robot = state.robots.get(7)!;
    issueYellowCardState(state, 7);
    expect(robot).toMatchObject({ hp: 340, chassisCutSeconds: 2, screenBlockSeconds: 0 });
    expect(applyChassisOverpowerState(state, 7)).toBe(true);
    expect(robot).toMatchObject({ chassisCutSeconds: 5, overpowerRemainingSeconds: 5 });
    advanceRefereeState(state, 5);
    expect(robot).toMatchObject({ chassisCutSeconds: 0, overpowerRemainingSeconds: 0 });
  });

  it.each([[29.99, 110], [30, 140]])('checks a second warning after %s seconds', (seconds, hp) => {
    const state = start('rmul2027_1v1');
    issueYellowCardState(state, 3);
    advanceRefereeState(state, seconds);
    issueYellowCardState(state, 3);
    expect(state.robots.get(3)).toMatchObject({ hp, yellowWindowSeconds: 30, screenBlockSeconds: 5 });
    expect(state.red.warning).toEqual({ level: 2, offendingRobotId: 3, count: 2 });
  });

  it('does not reset the combat clock or add damage at the yellow-card floor', () => {
    const state = start('rmul2027_1v1');
    const robot = state.robots.get(3)!;
    robot.hp = 2;
    issueYellowCardState(state, 3);
    advanceRefereeState(state, 7);
    issueYellowCardState(state, 3);
    expect(state.blue.damageDealt).toBe(1);
    expect(robot).toMatchObject({ hp: 1, lastCombatActionTime: 0 });
    expect(getRobotDamageBreakdown(robot).penalty).toBe(1);
  });

  it('excludes offline teammates and seats already at zero HP from a single yellow', () => {
    const state = start();
    const offline = state.robots.get(4)!;
    offline.isOnline = false;
    const dead = state.robots.get(7)!;
    dead.hp = 0;
    issueYellowCardState(state, 3);
    expect(offline).toMatchObject({ hp: 200, screenBlockSeconds: 0 });
    expect(dead).toMatchObject({ hp: 0, screenBlockSeconds: 0 });
    expect(state.blue.damageDealt).toBe(50);
    expect(state.robots.get(103)!.experience).toBe(100);
  });

  it('credits actual HP loss once, including living teammates on the third yellow', () => {
    const state = start();
    const offender = state.robots.get(3)!;
    const teammate = state.robots.get(4)!;
    state.matchElapsed = 11;
    state.fieldClockSeconds = 40;
    issueYellowCardState(state, 3);
    expect(offender).toMatchObject({ hp: 170, screenBlockSeconds: 5, yellowCards: 1 });
    issueYellowCardState(state, 3);
    expect(offender).toMatchObject({ hp: 110, screenBlockSeconds: 10, yellowCards: 2 });
    issueYellowCardState(state, 3);
    expect(teammate).toMatchObject({ hp: 170, screenBlockSeconds: 6, lastCombatActionTime: 40 });
    expect(offender).toMatchObject({ hp: 0, ejected: true, yellowCards: 3, respawnRemaining: 0 });
    expect(getRobotDamageBreakdown(offender).penalty).toBe(200);
    expect(getRobotDamageBreakdown(teammate).penalty).toBe(30);
    expect(state.red.firstDamageTime).toBe(11);
    expect(state.red.warning).toEqual({ level: 3, offendingRobotId: 3, count: 1 });
    expect(state.blue.damageDealt).toBe(200 + 3 * (20 + 10 + 20));
    expect(state.robots.get(103)!.experience).toBe(725);
    expect(state.robots.get(104)!.damageDealt).toBe(0);
    expect(issueYellowCardState(state, 3)).toBe(false);
  });

  it('uses the first actual deduction as the 1v1 tiebreaker', () => {
    const state = start('rmul2027_1v1');
    issueYellowCardState(state, 3);
    state.matchElapsed = 0.25;
    issueYellowCardState(state, 103);
    expect(determineTimedWinnerState(state)).toBe('blue');
    expect(state.winReason).toBe(MatchWinReasonCode.EarlierFirstDamage);
    expect(state.red.firstDamageTime).toBe(0);
    expect(state.blue.firstDamageTime).toBe(0.25);
  });

  it('charges the 3v3 death cost on ejection without leaving a respawn', () => {
    const state = start('rmul2027_3v3');
    state.red.control = 9;
    state.robots.get(3)!.activeZoneMask = 1 << 11;
    refreshFieldRewards(state);
    expect(state.controlZones[0].redActive).toBe(true);
    issueRedCardState(state, 3);
    expect(state.red.control).toBe(0);
    expect(state.winner).toBe('blue');
    expect(state.winReason).toBe(MatchWinReasonCode.VpZero);
    expect(state.robots.get(3)).toMatchObject({ respawnRemaining: 0, respawnTotal: 0 });
    expect(state.controlZones[0].redActive).toBe(false);
    expect(state.pendingEvents.at(-1)?.code).toBe('match_end');
    expect(issueRedCardState(state, 103)).toBe(false);
  });

  it('does not charge a second 3v3 death when ejecting a destroyed robot', () => {
    const state = start('rmul2027_3v3');
    const robot = state.robots.get(3)!;
    onRobotDeathState(state, robot, null);
    expect(state.red.control).toBe(590);
    expect(issueRedCardState(state, 3)).toBe(true);
    expect(state.red.control).toBe(590);
    expect(state.blue.damageDealt).toBe(0);
    expect(robot).toMatchObject({ ejected: true, respawnRemaining: 0, respawnTotal: 0 });
    expect(state.pendingEvents.filter((event) => event.code === 'robot_destroyed')).toHaveLength(1);
  });

  it('awards 3v3 compensation only for the final control gap of a red-card decision', () => {
    const batch = start('rmul2027_3v3');
    batch.red.control = 410;
    issueAllRedCardsState(batch);
    expect(batch.red).toMatchObject({ control: 380, compensationSteps: 0, gold: 200 });
    expect(batch.blue.control).toBe(570);
    const single = start('rmul2027_3v3');
    single.red.control = 410;
    issueRedCardState(single, 3);
    expect(single.red).toMatchObject({ control: 400, compensationSteps: 1, gold: 400 });
  });

  it('cancels a heavy robot’s temporary escape power on ejection', () => {
    const state = start();
    const heavy = state.robots.get(1)!;
    state.red.assembly.difficulty = 1;
    onRobotDeathState(state, heavy, null);
    expect(state.red.assembly.escape).toBe(15);
    issueRedCardState(state, 1);
    expect(state.red.assembly.escape).toBe(0);
    expect(heavy).toMatchObject({ ejected: true, hp: 0, respawnRemaining: 0 });
  });

  it('does not charge unoccupied seats, reserved slots, or a robot already at 1 HP', () => {
    const state = start();
    state.robots.get(3)!.hp = 1;
    state.robots.get(4)!.participated = false;
    expect(issueDualYellowCardState(state)).toBe(true);
    expect(state.robots.get(3)).toMatchObject({ hp: 1, lastCombatActionTime: null, screenBlockSeconds: 2 });
    expect(state.robots.get(4)).toMatchObject({ hp: 200, screenBlockSeconds: 0 });
    expect(state.robots.get(6)).toMatchObject({ hp: 200, screenBlockSeconds: 0 });
    expect(state.blue.damageDealt).toBe(40);
  });

  it('deducts bilateral yellows simultaneously before either side can level up', () => {
    const state = start();
    for (const robot of state.robots.values()) {
      if (robot.id === 3 || robot.id === 103) robot.experience = 540;
      else robot.isOnline = false;
    }
    issueDualYellowCardState(state);
    for (const team of [state.red, state.blue]) {
      expect(team.damageDealt).toBe(10);
      expect(team.warning).toEqual({ level: 1, offendingRobotId: 0, count: 1 });
    }
    issueDualYellowCardState(state);
    for (const robotId of [3, 103]) {
      expect(state.robots.get(robotId)).toMatchObject({
        yellowCards: 0, screenBlockSeconds: 4, hp: 204, maxHp: 225, experience: 624,
      });
    }
    expect(state.blue.warning).toEqual({ level: 1, offendingRobotId: 0, count: 2 });
    expect(state.red.damageDealt).toBe(21);
    expect(state.blue.damageDealt).toBe(21);
  });

  it('defers a red card issued during paused self-check through the countdown', () => {
    const state = createRefereeRuntimeState('rmul2027_1v1', () => 0);
    skipToStageState(state, MATCH_STAGE.SelfCheck);
    pauseMatchState(state);
    expect(issueRedCardState(state, 3)).toBe(true);
    expect(issueRedCardState(state, 3)).toBe(false);
    expect(state.robots.get(3)).toMatchObject({ pendingRedCard: true, ejected: false, hp: 200 });
    resumeMatchState(state);
    advanceRefereeState(state, 19);
    expect(state.stage).toBe(MATCH_STAGE.Countdown5s);
    expect(state.red.warning).toBeNull();
    expect(state.blue.damageDealt).toBe(0);
    advanceRefereeState(state, 1);
    expect(state.robots.get(3)).toMatchObject({ pendingRedCard: false, ejected: true, hp: 0 });
    expect(state.red.warning).toEqual({ level: 3, offendingRobotId: 3, count: 1 });
    expect(state.blue.damageDealt).toBe(200);
    expect(state).toMatchObject({ winner: 'blue', blueScore: 1, matchElapsed: 0 });
  });

  it('queues the third yellow during self-check and charges the red just once at kickoff', () => {
    const state = createRefereeRuntimeState('rmul2027_3v3', () => 0);
    skipToStageState(state, MATCH_STAGE.SelfCheck);
    for (let i = 0; i < 3; i++) issueYellowCardState(state, 3);
    expect(state.red.warning).toEqual({ level: 2, offendingRobotId: 3, count: 3 });
    expect(state.robots.get(3)).toMatchObject({ pendingRedCard: true, ejected: false });
    expect(state.robots.get(7)!.screenBlockSeconds).toBe(6);
    expect(state.blue.damageDealt).toBe(0);
    skipToStageState(state, MATCH_STAGE.InProgress);
    expect(state.red.control).toBe(590);
    expect(state.blue.damageDealt).toBe(350);
    expect(issueRedCardState(state, 3)).toBe(false);
    expect(state.red.warning).toEqual({ level: 3, offendingRobotId: 3, count: 1 });
  });

  it('keeps preparation ejections out of match damage and death awards', () => {
    const state = createRefereeRuntimeState('rmul2027_3v3', () => 0);
    skipToStageState(state, MATCH_STAGE.Preparation);
    expect(issueRedCardState(state, 3)).toBe(true);
    expect(state.robots.get(3)).toMatchObject({ ejected: true, hp: 0, pendingRedCard: false });
    skipToStageState(state, MATCH_STAGE.InProgress);
    expect(state.robots.get(3)).toMatchObject({ ejected: true, hp: 0 });
    expect(state.red.control).toBe(600);
    expect(state.blue.damageDealt).toBe(0);
    expect(state.red.firstDamageTime).toBeNull();
  });

  it.each(['rmul2027_1v1', 'rmul2027_3v3'] as const)('settles simultaneous losses only once in %s', (arena) => {
    const state = start(arena);
    if (arena === 'rmul2027_3v3') state.red.control = state.blue.control = 10;
    expect(issueAllRedCardsState(state)).toBe(true);
    expect(Array.from(state.robots.values()).every((robot) => robot.ejected)).toBe(true);
    expect(state).toMatchObject({
      stage: MATCH_STAGE.Settlement, winner: null, winReason: MatchWinReasonCode.Draw,
      redScore: 0, blueScore: 0,
    });
    expect(state.pendingEvents.filter((event) => event.code === 'match_end')).toHaveLength(1);
  });
});

describe('2027 adjudication', () => {
  it('publishes a forfeit separately from a manual decision through the command API', () => {
    const engine = new RefereeEngine2027('rmuc2027_7v7');
    engine.executeRefereeCommand('forfeit', 2);
    expect(engine.getSnapshot()).toMatchObject({
      winnerTeam: 1, redControl: 1680, blueControl: 0, elapsedSeconds: 420,
      winReasonCode: MatchWinReasonCode.ManualDecision,
      blueWarning: { level: 4, offendingRobotId: 0, count: 1 },
    });
    engine.abortMatch('red');
    expect(engine.getSnapshot().blueWarning).toBeUndefined();
    expect(engine.getSnapshot().redScore).toBe(1);
    expect(engine.drainEvents().map((event) => event.code)).toEqual(['match_forfeit_blue', 'match_end']);
  });

  it('applies an inherited self-check ejection once and continues team warning counts', () => {
    const deputy = new RefereeEngine2027('rmul2027_3v3');
    deputy.skipToStage(MATCH_STAGE.SelfCheck);
    deputy.hydrateFromMatchTick({
      red: { dualYellowCards: 2, warning: { level: 1, offendingRobotId: 0, count: 2 } },
      robots: [{ robotId: 3, pendingRedCard: true }],
    });
    expect(deputy.getRobotSnapshot(3)?.pendingRedCard).toBe(true);
    expect(deputy.getSnapshot().redWarning).toEqual({ level: 1, offendingRobotId: 0, count: 2 });
    deputy.skipToStage(MATCH_STAGE.InProgress);
    expect(deputy.getRobotSnapshot(3)).toMatchObject({
      isRedCardEjected: true, pendingRedCard: false, damageBreakdown: { penalty: 350 },
    });
    expect(deputy.getSnapshot()).toMatchObject({
      redControl: 590, redWarning: { level: 3, offendingRobotId: 3, count: 1 },
    });
    deputy.executeRefereeCommand('yellow-both');
    expect(deputy.getSnapshot().redWarning).toEqual({ level: 1, offendingRobotId: 0, count: 3 });
  });

  it.each([
    ['rmuc2027_7v7', 420, 1680],
    ['rmul2027_3v3', 300, 600],
    ['rmul2027_1v1', 120, 0],
  ] as const)('replaces warmup stats with the prescribed pre-play result for %s', (arena, duration, control) => {
    const state = createRefereeRuntimeState(arena, () => 0);
    skipToStageState(state, MATCH_STAGE.Preparation);
    issueYellowCardState(state, 3);
    state.red.baseHp = 0;
    state.blue.baseHp = 0;
    state.blue.damageDealt = 5;
    state.red.control = 12;
    state.robots.get(103)!.hp = 10;
    pauseMatchState(state);
    expect(issueForfeitState(state, 'red')).toBe(true);
    expect(state).toMatchObject({
      stage: MATCH_STAGE.Settlement, winner: 'blue', winReason: MatchWinReasonCode.ManualDecision,
      blueScore: 1, redScore: 0, matchElapsed: duration, matchRemaining: 0, phaseRemaining: 0,
      aborted: false,
    });
    expect(state.red).toMatchObject({
      control: 0, damageDealt: 0, baseHp: state.rules.baseHp,
      warning: { level: 4, offendingRobotId: 0, count: 1 },
    });
    expect(state.blue).toMatchObject({ control, damageDealt: 0, baseHp: state.rules.baseHp });
    for (const robot of state.robots.values()) {
      const defeated = arena === 'rmul2027_1v1' && robot.team === 'red';
      expect(robot.hp).toBe(defeated ? 0 : robot.maxHp);
      expect(getRobotDamageBreakdown(robot).penalty).toBe(0);
    }
    expect(state.pendingEvents.at(-1)?.code).toBe('match_forfeit_red');
    expect(issueForfeitState(state, 'red')).toBe(false);
    expect(state.blueScore).toBe(1);
    expect(state.pendingEvents.filter((event) => event.code === 'match_forfeit_red')).toHaveLength(1);
  });

  it.each([
    'rmuc2027_7v7', 'rmul2027_3v3', 'rmul2027_1v1',
  ] as const)('keeps actual HP, damage and time on a mid-match forfeit in %s', (arena) => {
    const state = start(arena);
    advanceRefereeState(state, 1.5);
    issueYellowCardState(state, 103);
    if (arena !== 'rmul2027_1v1') {
      state.red.control = 142;
      state.blue.control = 82;
    }
    if (arena === 'rmuc2027_7v7') state.blue.baseHp = 7512;
    const blueBase = state.blue.baseHp;
    const hp = state.robots.get(103)!.hp;
    const score = state.red.damageDealt;
    pauseMatchState(state);
    expect(issueForfeitState(state, 'blue')).toBe(true);
    expect(state.winner).toBe('red');
    expect(state.matchElapsed).toBeCloseTo(1.5);
    expect(state.matchRemaining).toBeCloseTo(state.rules.matchSeconds - 1.5);
    expect(state.robots.get(103)!.hp).toBe(hp);
    expect(state.blue.baseHp).toBe(blueBase);
    expect(state.red.damageDealt).toBe(score);
    expect(state.red.control).toBe(arena === 'rmul2027_1v1' ? 0 : 142);
    expect(state.blue.control).toBe(arena === 'rmuc2027_7v7' ? 82 : 0);
    expect(state.pendingEvents.at(-1)?.code).toBe('match_forfeit_blue');
  });

  it('corrects a finished round without modifying points from earlier rounds', () => {
    const state = start('rmul2027_3v3');
    state.redScore = 2;
    state.blueScore = 1;
    state.red.control = 405;
    state.blue.control = 358;
    state.matchElapsed = 300;
    state.matchRemaining = 0;
    settleMatchState(state, 'red', MatchWinReasonCode.HigherVp);
    expect(state).toMatchObject({ redScore: 3, blueScore: 1 });
    expect(issueForfeitState(state, 'red')).toBe(true);
    expect(state).toMatchObject({ redScore: 2, blueScore: 2, winner: 'blue', matchElapsed: 300 });
    expect(state.red.control).toBe(0);
    expect(state.blue.control).toBe(358);
    settleMatchState(state, 'blue', MatchWinReasonCode.ManualDecision);
    expect(state.red.warning).toBeNull();
    expect(state.pendingEvents.at(-1)?.code).toBe('match_end');
    expect(state.blueScore).toBe(2);
    settleMatchState(state, null, MatchWinReasonCode.Aborted);
    expect(state).toMatchObject({ redScore: 2, blueScore: 1, winner: null, aborted: true });
  });

  it('rejects match forfeits on a free-roam field', () => {
    const state = createRefereeRuntimeState('lab_flat', () => 0);
    expect(issueForfeitState(state, 'blue')).toBe(false);
    expect(state.stage).toBe(MATCH_STAGE.NotStarted);
  });

  it('compares only living competitors after control and team damage tie', () => {
    const state = start();
    state.blue.baseHp -= 2500;
    state.robots.get(106)!.hp = 0;
    expect(determineTimedWinnerState(state)).toBeNull();
    expect(state.winReason).toBe(MatchWinReasonCode.Draw);
    const red = state.robots.get(4)!;
    red.isOnline = false;
    expect(determineTimedWinnerState(state)).toBe('blue');
    red.isOnline = true;
    red.participated = false;
    expect(determineTimedWinnerState(state)).toBe('blue');
    expect(state.winReason).toBe(MatchWinReasonCode.HigherLivingHp);
    state.red.damageDealt = 1;
    expect(determineTimedWinnerState(state)).toBe('red');
    expect(state.winReason).toBe(MatchWinReasonCode.HigherDamage);
    state.blue.control = 1;
    expect(determineTimedWinnerState(state)).toBe('blue');
    expect(state.winReason).toBe(MatchWinReasonCode.HigherControl);
    state.blue.baseHp = 0;
    expect(checkImmediateWinnerState(state)).toBe(true);
    expect(state).toMatchObject({ winner: 'red', winReason: MatchWinReasonCode.BaseDestroyed });
  });

  it('uses shots and first shot time only when both duel robots are at full health', () => {
    const state = start('rmul2027_1v1');
    state.red.ammoFired = 12;
    state.blue.ammoFired = 11;
    state.red.firstShotTime = 12;
    state.blue.firstShotTime = 11;
    expect(determineTimedWinnerState(state)).toBe('red');
    expect(state.winReason).toBe(MatchWinReasonCode.HigherAmmoFired);
    state.blue.ammoFired++;
    expect(determineTimedWinnerState(state)).toBe('blue');
    expect(state.winReason).toBe(MatchWinReasonCode.EarlierFirstShot);
    issueDualYellowCardState(state);
    expect(determineTimedWinnerState(state)).toBeNull();
    expect(state.winReason).toBe(MatchWinReasonCode.Draw);
  });
});
