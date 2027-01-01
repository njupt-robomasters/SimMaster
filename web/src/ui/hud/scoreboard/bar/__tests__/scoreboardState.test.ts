import { describe, expect, it } from 'vitest';
import type { MatchSnapshot } from '@/contracts';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { RefereeTerritoryKind } from '@/sim/referee/RuleSet2027';
import { scoreboardTeam } from '../scoreboardState';

const snapshot = new RefereeEngine2027('rmuc2027_7v7', () => 0.4).getSnapshot();
const occupied: MatchSnapshot = {
  ...snapshot,
  redBaseHp: 100, blueBaseHp: 100, redOutpostHp: 50, blueOutpostHp: 50,
  redBaseInvulnerable: undefined, blueBaseInvulnerable: undefined,
  territories: snapshot.territories.map((territory) =>
    territory.team === 'red' && territory.kind === RefereeTerritoryKind.Outpost
      ? { ...territory, temporaryOwner: 'blue' }
      : territory,
  ),
};

describe('base invulnerability shown on the scoreboard', () => {
  it('uses each side’s own outpost when the referee has not supplied explicit flags', () => {
    expect(scoreboardTeam(occupied, 'red', true).invincible).toBe(false);
    expect(scoreboardTeam(occupied, 'blue', true).invincible).toBe(true);
    expect(scoreboardTeam(occupied, 'blue', false).invincible).toBe(false);
  });

  it('honors both explicit flags while the base is intact', () => {
    const override = { ...occupied, redBaseInvulnerable: true, blueBaseInvulnerable: false };
    expect(scoreboardTeam(override, 'red', true).invincible).toBe(true);
    expect(scoreboardTeam(override, 'blue', true).invincible).toBe(false);
    expect(scoreboardTeam({ ...override, redBaseHp: 0 }, 'red', true).invincible).toBe(false);
  });
});
