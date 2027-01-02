import { ARMOR_HIT_AREA } from '@/contracts/Armor';
import { MATCH_STAGE, oppositeTeam, type RefereeRuntimeState } from './refereeInternalTypes';

export function initialArmor() {
  return {
    used: 0, active: false, x: 0, y: 0, radius: 0,
    shots: 0, hits: [] as number[], recentShots: 0, recentHits: 0,
  };
}
export type TeamArmor = ReturnType<typeof initialArmor>;

const WIDTH_MM = ARMOR_HIT_AREA.widthM * 1000;
const HEIGHT_MM = ARMOR_HIT_AREA.heightM * 1000;
const PLATE_AREA = WIDTH_MM * HEIGHT_MM - 2 * (ARMOR_HIT_AREA.chamferM * 1000) ** 2;

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const half = values.length >> 1;
  return values.length % 2 ? values[half] : (values[half - 1] + values[half]) / 2;
}

function accuracy(armor: TeamArmor): number {
  const xs = armor.hits.map(p => p & 255);
  const ys = armor.hits.map(p => p >> 8);
  const x = median(xs);
  const y = median(ys);
  const spread = median(armor.hits.map(p => Math.hypot((p & 255) - x, (p >> 8) - y)));
  return (armor.hits.length / armor.shots) / spread;
}

export function recordArmorShot(state: RefereeRuntimeState, team: 'red' | 'blue'): void {
  if (state.rules.arenaId !== 'rmuc2027_7v7' || state.stage !== MATCH_STAGE.InProgress) return;
  const armor = state[team].armor;
  armor.shots++;
  armor.recentShots++;
}

export function applyArmorArea(
  state: RefereeRuntimeState,
  defendingTeam: 'red' | 'blue',
  raw: number,
  x?: number,
  y?: number,
  attackerTeam?: 'red' | 'blue',
): number {
  if (state.rules.arenaId !== 'rmuc2027_7v7' || state.stage !== MATCH_STAGE.InProgress ||
      x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y) ||
      x < 0 || x > WIDTH_MM || y < 0 || y > HEIGHT_MM) return raw;
  if (attackerTeam === undefined || attackerTeam !== defendingTeam) {
    const attacker = state[oppositeTeam(defendingTeam)].armor;
    attacker.hits.push((Math.round(y) << 8) | Math.round(x));
    attacker.recentHits++;
  }
  const area = state[defendingTeam].armor;
  if (!area.active) return raw;
  return raw * (Math.hypot(x - area.x, y - area.y) <= area.radius ? 0.5 : 1.5);
}

/** A radar request is monotone. Resetting to the default armor also consumes a chance. */
export function changeArmorArea(
  state: RefereeRuntimeState, team: 'red' | 'blue', request: number, center?: { x: number; y: number },
): boolean {
  const own = state[team].armor;
  const rival = state[oppositeTeam(team)].armor;
  if (state.rules.arenaId !== 'rmuc2027_7v7' || state.stage !== MATCH_STAGE.InProgress ||
      request !== own.used + 1 || request * 60 > state.matchElapsed + 1e-8 ||
      Math.min(own.recentHits, own.recentShots, rival.recentHits, rival.recentShots) < 10) return false;
  if (center) {
    if (!Number.isInteger(center.x) || !Number.isInteger(center.y) ||
        center.x < 0 || center.x > WIDTH_MM || center.y < 0 || center.y > HEIGHT_MM) return false;
    const a = accuracy(own);
    const b = accuracy(rival);
    // Equal perfect groups use the equal-accuracy limit, avoiding Infinity / Infinity.
    const ratio = a === b ? 1 : a / b;
    own.radius = Math.sqrt(PLATE_AREA / (1 + 2 / (ratio * ratio)) / Math.PI);
  } else {
    own.radius = 0;
  }
  own.x = center?.x ?? 0;
  own.y = center?.y ?? 0;
  own.active = Boolean(center);
  own.used++;
  own.recentHits = own.recentShots = rival.recentHits = rival.recentShots = 0;
  own.shots = 0;
  own.hits.length = 0;
  rival.shots = 0;
  rival.hits.length = 0;
  state.sequence++;
  return true;
}
