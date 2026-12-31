import { describe, expect, it } from 'vitest';
import { RuneStage } from '../RuleSet2027';
import { RefereeEngine2027 } from '../RefereeEngine2027';
import { applyRobotDamageState } from '../refereeCombatAndEconomy';
import {
  getRobotDamageBreakdown,
  recordRobotDamageSource,
  resetRobotDamageBreakdown,
  restoreRobotDamageBreakdown,
} from '../refereeDamageAccounting';
import { MATCH_STAGE } from '../refereeInternalTypes';
import { advanceRefereeState, skipToStageState } from '../refereeLifecycle';
import { addExperienceState, creditDamageState, creditKillExperience } from '../refereeProgression';
import { createRefereeRuntimeState } from '../refereeStateFactory';

function match() {
  const state = createRefereeRuntimeState('rmuc2027_7v7', () => 0);
  skipToStageState(state, MATCH_STAGE.InProgress);
  return state;
}

describe('RMUC 2027 table 5-15 experience', () => {
  it('does not bank experience above the current assembly cap', () => {
    const state = match();
    const robot = state.robots.get(3)!;
    robot.hp = 128;
    addExperienceState(state, robot, 4000);
    expect(robot).toMatchObject({ level: 5, experience: 2200, maxHp: 300, hp: 228 });
    expect(addExperienceState(state, robot, 550)).toBe(0);
    state.red.assemblyLevel = 2;
    expect(addExperienceState(state, robot, 2000)).toBe(1100);
    expect(robot).toMatchObject({ level: 7, experience: 3300 });
    state.red.assemblyLevel = 3;
    expect(addExperienceState(state, robot, 2000)).toBe(1700);
    expect(robot).toMatchObject({ level: 10, experience: 5000 });
  });

  it('falls back to opposing infantry for friendly damage', () => {
    const state = match();
    creditDamageState(state, state.robots.get(3)!, 'red', 20, 80, '17mm');
    expect(state.robots.get(3)!.experience).toBe(0);
    expect(state.robots.get(103)!.experience).toBe(40);
    expect(state.robots.get(104)!.experience).toBe(40);
    creditKillExperience(state, state.robots.get(3)!, state.robots.get(4)!, '17mm');
    expect(state.robots.get(3)!.experience).toBe(0);
    expect(state.robots.get(103)!.experience).toBe(65);
    expect(state.robots.get(104)!.experience).toBe(65);
  });

  it('does not award 42 mm damage and kills to 17 mm infantry', () => {
    const state = match();
    const hero = state.robots.get(1)!;
    creditDamageState(state, hero, 'blue', 200, 800, '42mm');
    creditKillExperience(state, hero, state.robots.get(103)!, '42mm');
    expect(state.red.damageDealt).toBe(200);
    expect(hero.damageDealt).toBe(200);
    expect(state.robots.get(3)!.experience).toBe(0);
    expect(state.robots.get(4)!.experience).toBe(0);
  });

  it('accounts for an unknown 42 mm shooter without inventing a recipient', () => {
    const state = match();
    const hero = state.robots.get(1)!;
    hero.heavyInstalled = true;
    hero.heavyShotWindow = 1;
    expect(applyRobotDamageState(state, 0, 103, 200, '42mm')).toBe(200);
    expect(getRobotDamageBreakdown(state.robots.get(103)!).projectile42mm).toBe(200);
    expect(state.red.damageDealt).toBe(200);
    expect(hero.damageDealt).toBe(0);
    expect(state.robots.get(3)!.experience).toBe(0);
    expect(state.robots.get(4)!.experience).toBe(0);
  });

  it('keeps a capped shooter out of the pool and uses only eligible living recipients', () => {
    const state = match();
    const capped = state.robots.get(3)!;
    const other = state.robots.get(4)!;
    addExperienceState(state, capped, 2200);
    creditDamageState(state, capped, 'blue', 20, 80, '17mm');
    expect(capped).toMatchObject({ damageDealt: 20, experience: 2200 });
    expect(other.experience).toBe(80);
    other.isOnline = false;
    creditDamageState(state, null, 'blue', 20, 80, '17mm');
    other.isOnline = true;
    other.participated = false;
    creditDamageState(state, null, 'blue', 20, 80, '17mm');
    other.participated = true;
    other.hp = 0;
    creditKillExperience(state, null, state.robots.get(103)!);
    expect(other.experience).toBe(80);
    expect(state.red.damageDealt).toBe(60);
  });

  it('continues known in-flight awards after disconnect without reviving a dead shooter', () => {
    const state = match();
    const attacker = state.robots.get(3)!;
    attacker.isOnline = false;
    creditDamageState(state, attacker, 'blue', 100, 400, '17mm');
    expect(attacker.experience).toBe(400);
    attacker.hp = 0;
    creditDamageState(state, attacker, 'blue', 50, 200, '17mm');
    expect(attacker).toMatchObject({ experience: 600, level: 2, maxHp: 225, hp: 0 });
    expect(state.robots.get(4)!.experience).toBe(0);
  });

  it('uses shooter level for an identified kill and level one for a sentry victim', () => {
    const state = match();
    const attacker = state.robots.get(3)!;
    const victim = state.robots.get(103)!;
    addExperienceState(state, attacker, 550);
    victim.level = 6;
    creditKillExperience(state, attacker, victim, '17mm');
    expect(attacker.experience).toBe(550 + 540);
    const sentry = state.robots.get(107)!;
    sentry.level = 8;
    creditKillExperience(state, attacker, sentry, '17mm');
    expect(attacker.experience).toBe(550 + 540 + 50);
  });

  it('counts only usable bonus against the small rune and rounds before doubling', () => {
    const state = match();
    const first = state.robots.get(3)!;
    const second = state.robots.get(4)!;
    addExperienceState(state, first, 2197);
    const rune = state.runes[0];
    rune.stage = RuneStage.Active;
    expect(addExperienceState(state, first, 2)).toBe(3);
    expect(rune.bonusExperience).toBe(1);
    expect(addExperienceState(state, first, 10)).toBe(0);
    expect(addExperienceState(state, second, 0.25)).toBe(0.6);
    expect(rune.bonusExperience).toBe(1.3);
    rune.bonusExperience = 1199.9;
    expect(addExperienceState(state, second, 0.3)).toBe(0.4);
    expect(rune.bonusExperience).toBe(1200);
    expect(addExperienceState(state, second, 0.1)).toBe(0.1);
    expect(second.experience).toBe(1.1);
    expect(rune.bonusExperience).toBe(1200);
  });

  it('shares actual unknown 17 mm damage and kill XP through the public engine', () => {
    const referee = new RefereeEngine2027('rmuc2027_7v7');
    referee.skipToStage(MATCH_STAGE.InProgress);
    expect(referee.applyRobotDamage(0, 103, 120, '17mm')).toBe(120);
    expect(referee.getRobotSnapshot(3)?.experience).toBe(240);
    expect(referee.getRobotSnapshot(4)?.experience).toBe(240);
    expect(referee.applyRobotDamage(0, 103, 120, '17mm')).toBe(80);
    expect(referee.getSnapshot().redDamageDealt).toBe(200);
    for (const id of [3, 4]) {
      expect(referee.getRobotSnapshot(id)).toMatchObject({ experience: 425, damageDealt: 0, kills: 0 });
    }
    expect(referee.getRobotSnapshot(103)?.damageBreakdown?.projectile17mm).toBe(200);
    expect(referee.buyRespawn(103).accepted).toBe(true);
    expect(referee.getRobotSnapshot(103)?.damageBreakdown?.projectile17mm).toBe(0);
    expect(referee.getSnapshot().redDamageDealt).toBe(200);
  });

  it('splits the level-nine kill using the level for mean XP in the rulebook example', () => {
    const state = match();
    state.red.assemblyLevel = 3;
    const first = state.robots.get(3)!;
    const second = state.robots.get(4)!;
    const victim = state.robots.get(103)!;
    addExperienceState(state, first, 1250);
    addExperienceState(state, second, 4000);
    victim.level = 9;
    creditKillExperience(state, null, victim, '17mm');
    expect(first.experience).toBe(1250 + 405);
    expect(second.experience).toBe(4000 + 405);
  });

  it('keeps both tenths when the shared mean falls exactly on a level threshold', () => {
    const state = match();
    state.red.assemblyLevel = 3;
    const first = state.robots.get(3)!;
    const second = state.robots.get(4)!;
    addExperienceState(state, first, 2199.9);
    addExperienceState(state, second, 2200.1);
    const victim = state.robots.get(103)!;
    victim.level = 6;
    creditKillExperience(state, null, victim);
    expect(first.experience).toBe(2379.9);
    expect(second.experience).toBe(2380.1);
  });
});

describe('current-life damage breakdown and clocks', () => {
  it('tracks the first positive match loss and only updates the combat clock on a real loss', () => {
    const state = match();
    const robot = state.robots.get(3)!;
    for (const amount of [0, -1, NaN, Infinity]) recordRobotDamageSource(state, robot, 'collision', amount);
    expect(state.red.firstDamageTime).toBeNull();
    expect(robot.lastCombatActionTime).toBeNull();
    recordRobotDamageSource(state, robot, 'collision', 4);
    state.matchElapsed = 12;
    state.fieldClockSeconds = 120;
    recordRobotDamageSource(state, robot, 'projectile17mm', 20);
    recordRobotDamageSource(state, robot, 'projectile42mm', 50);
    expect(state.red.firstDamageTime).toBe(0);
    expect(robot.lastCombatActionTime).toBe(120);
    expect(getRobotDamageBreakdown(robot)).toMatchObject({
      projectile17mm: 20, projectile42mm: 50, armorHit: 70, collision: 4,
    });
  });

  it('keeps main-controller and module loss separate without awarding damage XP', () => {
    const state = match();
    const robot = state.robots.get(3)!;
    robot.offlineModules = 2;
    advanceRefereeState(state, 0.5);
    expect(getRobotDamageBreakdown(robot)).toMatchObject({ moduleOffline: 8, offline: 0 });
    expect(state.red.firstDamageTime).toBeCloseTo(0.5);
    robot.isOnline = false;
    advanceRefereeState(state, 1);
    expect(getRobotDamageBreakdown(robot)).toMatchObject({ moduleOffline: 8, offline: 10 });
    expect(state.blue.damageDealt).toBe(0);
    expect(state.robots.get(103)!.experience).toBe(0);
    expect(state.red.firstDamageTime).toBeCloseTo(0.5);
    robot.hp = 1;
    advanceRefereeState(state, 0.1);
    expect(robot.hp).toBe(0);
    expect(state.blue.damageDealt).toBe(0);
    expect(state.robots.get(103)!.experience).toBe(25);
    expect(state.robots.get(104)!.experience).toBe(25);
  });

  it('restores and resets one life by value without replaying hits', () => {
    const state = match();
    const source = state.robots.get(3)!;
    const restored = state.robots.get(4)!;
    recordRobotDamageSource(state, source, 'projectile17mm', 20);
    const snapshot = getRobotDamageBreakdown(source);
    restoreRobotDamageBreakdown(restored, snapshot);
    snapshot.projectile17mm = 0;
    expect(getRobotDamageBreakdown(source).projectile17mm).toBe(20);
    expect(getRobotDamageBreakdown(restored).projectile17mm).toBe(20);
    expect(restored.lastCombatActionTime).toBeNull();
    resetRobotDamageBreakdown(restored);
    expect(getRobotDamageBreakdown(restored).projectile17mm).toBe(0);
    expect(getRobotDamageBreakdown(source).projectile17mm).toBe(20);
  });
});
