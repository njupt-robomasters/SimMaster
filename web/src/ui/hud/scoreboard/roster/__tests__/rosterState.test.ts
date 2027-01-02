import { describe, expect, it } from 'vitest';
import { MatchStage } from '@/contracts';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { getRosterForArena } from '../../../utils/robotRosterMeta';
import { resolveRosterDisplay, sameRosterDisplay } from '../rosterState';

const arena = 'rmul2027_1v1';
const meta = getRosterForArena(arena, 'red')[0];
const unit = {
  ...new RefereeEngine2027(arena, () => 0.4).getSnapshot().robots[0],
  robotId: meta.robotId,
  hp: 100,
  maxHp: 100,
  level: 4,
  ammoRemaining: 35,
  chassisPowerWatts: 0,
  hasParticipated: true,
  isOnline: true,
  isAlive: true,
};
const data = {
  meta, unit, isSelected: false, canSeeTeamInfo: true,
  matchStage: MatchStage.InProgress, hasRosterMembership: true,
};

describe('roster card visibility', () => {
  it('uses explicit online/participated fields instead of chassisPowerWatts < 0.5 heuristic', () => {
    // Unjoined slot (isOnline=false, hasParticipated=false) -> standby
    const unjoined = {
      ...data,
      hasRosterMembership: false,
      matchStage: MatchStage.NotStarted,
      unit: { ...unit, isOnline: false, hasParticipated: false },
    };
    expect(resolveRosterDisplay(unjoined)).toMatchObject({ status: 'standby', ammo: null, level: null });

    // Stationary force-logged-in robot (isOnline=true, hasParticipated=true, chassisPowerWatts=0) -> active!
    const stationaryOnline = {
      ...data,
      hasRosterMembership: false,
      matchStage: MatchStage.NotStarted,
      unit: { ...unit, isOnline: true, hasParticipated: true, chassisPowerWatts: 0 },
    };
    expect(resolveRosterDisplay(stationaryOnline)).toMatchObject({
      status: 'active', hpRatio: 1, level: 4, ammo: { value: 35, showNoFire: false },
    });
  });

  it('does not mark 0 ammo as no-fire during pre-match, preparation, or lab_flat free-fire', () => {
    const zeroAmmoUnit = { ...unit, ammoRemaining: 0 };
    expect(
      resolveRosterDisplay({ ...data, unit: zeroAmmoUnit, matchStage: MatchStage.NotStarted, arenaId: 'rmuc2027_7v7' }),
    ).toMatchObject({ ammo: { value: 0, showNoFire: false } });
    expect(
      resolveRosterDisplay({ ...data, unit: zeroAmmoUnit, matchStage: MatchStage.Preparation, arenaId: 'rmuc2027_7v7' }),
    ).toMatchObject({ ammo: { value: 0, showNoFire: false } });
    expect(
      resolveRosterDisplay({ ...data, unit: zeroAmmoUnit, matchStage: MatchStage.InProgress, arenaId: 'lab_flat' }),
    ).toMatchObject({ ammo: { value: 0, showNoFire: false } });
    expect(
      resolveRosterDisplay({ ...data, unit: zeroAmmoUnit, matchStage: MatchStage.InProgress, arenaId: 'rmuc2027_7v7' }),
    ).toMatchObject({ ammo: { value: 0, showNoFire: true } });
  });

  it('retains the respawn countdown and no-fire strip when a disconnected robot dies', () => {
    const offline = { ...unit, isOnline: false };
    expect(resolveRosterDisplay({ ...data, unit: offline })).toMatchObject({
      status: 'offline', ammo: null, level: null, hpRatio: 0,
    });
    const dead = { ...offline, hp: 0, respawnRemainingSeconds: 2.01 };
    expect(resolveRosterDisplay({ ...data, unit: dead })).toMatchObject({
      status: 'dead', statusBadge: '复活 3s', ammo: { value: 35, showNoFire: true }, level: 4,
    });
    expect(sameRosterDisplay(dead, { ...dead, respawnRemainingSeconds: 2 })).toBe(false);
    expect(sameRosterDisplay(dead, { ...dead, respawnRemainingSeconds: 2.5 })).toBe(true);
  });

  it('uses combat history only when participation is unspecified', () => {
    const inactive = { ...unit, isOnline: false, damageDealt: 10 };
    expect(resolveRosterDisplay({ ...data, unit: { ...inactive, hasParticipated: undefined } }).status)
      .toBe('offline');
    expect(resolveRosterDisplay({ ...data, unit: { ...inactive, hasParticipated: false } }).status)
      .toBe('standby');
  });

  it('keeps settlement ammo and level visibility independent', () => {
    const settlement = { ...data, matchStage: MatchStage.Settlement };
    expect(resolveRosterDisplay(settlement)).toMatchObject({ ammo: { value: 0, showNoFire: true }, level: 4 });
    expect(resolveRosterDisplay({ ...settlement, canSeeTeamInfo: false })).toMatchObject({ ammo: null, level: null });
    expect(resolveRosterDisplay({ ...data, unit: { ...unit, hasCustomPerformanceOverride: true } }))
      .toMatchObject({ ammo: { value: 35 }, level: null });
  });
});
