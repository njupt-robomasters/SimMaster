import type { MatchRobotSnapshot, MatchSnapshot } from '@/contracts';
import {
  getExperienceThreshold2027,
  RefereeBuffKind,
  RMUC_AMMO_QUOTA,
  SUPPLY_AMMO_STEP,
} from '@/sim/referee/RuleSet2027';
import type { ControlZoneDisplayItem, OfficialBuffDisplayItem } from '../hudTypes';

export const CHASSIS_BUFFER_CAPACITY_J = 60;
export const DEFAULT_SUPERCAP_CAPACITY_J = 2000;
export {
  getImmediateRespawnCost2027 as computeImmediateRespawnCost,
  getRemoteHealthCost2027 as computeRemoteHealthCost,
  REMOTE_AMMO_AMOUNT,
  REMOTE_AMMO_COST,
  SUPPLY_AMMO_STEP,
} from '@/sim/referee/RuleSet2027';

export { RM_17MM_SPEED_LIMIT_MPS, RM_42MM_SPEED_LIMIT_MPS } from '@/sim/launcherSettings';

export const LEVEL_EXPERIENCE_THRESHOLDS = Array.from(
  { length: 10 }, (_, i) => getExperienceThreshold2027('rmuc2027_7v7', i + 1),
);

/** Align an order to its caliber step. One disabled step is still shown if nothing is affordable. */
export function computeSupplyStepper(
  currentAmount: number,
  deltaOrAction: number | 'max' | 'clear',
  available: number,
  step = SUPPLY_AMMO_STEP,
): number {
  const upper = Math.max(step, Math.floor(available / step) * step);
  if (deltaOrAction === 'max') return upper;
  if (deltaOrAction === 'clear') return step;
  const aligned = Math.trunc((currentAmount + deltaOrAction) / step) * step;
  return Math.max(step, Math.min(upper, aligned));
}

/** RMUC table 5-7 counts purchased rounds by caliber, independently of the magazines. */
export function computeAmmoQuotaStatus(purchased: number, total = RMUC_AMMO_QUOTA) {
  const used = Math.max(0, Math.trunc(purchased));
  const remaining = Math.max(0, total - used);
  return { used, remaining, total, ratio: remaining / total };
}

export interface ExpProgressInfo {
  level: number;
  experience: number;
  currentThreshold: number;
  nextThreshold: number;
  ratio: number;
  label: string;
}

/** Matches OfficialArenaHudView.Refresh.cs & RuleSet2027 experience progression. */
export function computeExpProgress(level: number, experience: number, levelCap = 10): ExpProgressInfo {
  const safeLv = Math.max(1, Math.min(10, Math.trunc(level)));
  const safeExp = Math.max(0, Number.isFinite(experience) ? experience : 0);
  const currentThreshold = LEVEL_EXPERIENCE_THRESHOLDS[safeLv - 1] ?? 0;
  const nextThreshold = safeLv < levelCap ? LEVEL_EXPERIENCE_THRESHOLDS[safeLv] : currentThreshold;
  const span = nextThreshold - currentThreshold;
  const ratio =
    span <= 0
      ? 1
      : Math.max(0, Math.min(1, (safeExp - currentThreshold) / span));
  const expText = Number.isInteger(safeExp) ? String(safeExp) : safeExp.toFixed(1);
  const label =
    nextThreshold > currentThreshold
      ? `Lv.${safeLv} 经验 ${expText}/${nextThreshold}`
      : `Lv.${safeLv} 经验 ${expText}`;
  return { level: safeLv, experience: safeExp, currentThreshold, nextThreshold, ratio, label };
}

export interface LargeRuneGroupRow {
  groupIndex: number; // 0..4
  label: string; // 第1组..第5组
  hit1: number; // 0=pending, -1=miss, 1..10=ring
  hit2: number;
  state: 'completed' | 'current' | 'pending';
}

export interface LargeRuneTableStats {
  rows: LargeRuneGroupRow[];
  hits: number;
  totalScore: number;
  average: number;
  excludedRingsText: string;
}

/** Computes exact 5-group Large Power Rune hit ring table metrics matching PowerRunePanel.cs. */
export function computeLargeRuneTableStats(
  rings: readonly number[],
  completedGroups: number,
  minimumRing: number,
  blanking = false,
): LargeRuneTableStats {
  const safeGroups = Math.max(0, Math.min(5, Math.trunc(completedGroups)));
  const safeMinRing = Math.max(1, Math.min(10, Math.trunc(minimumRing)));
  let hits = 0;
  let totalScore = 0;
  for (let i = 0; i < 10; i++) {
    const val = rings[i] ?? 0;
    if (val > 0) {
      hits++;
      totalScore += val;
    }
  }
  const average = hits > 0 ? totalScore / hits : 0;
  const excludedRingsText =
    safeMinRing <= 1
      ? '—'
      : Array.from({ length: safeMinRing - 1 }, (_, i) => String(i + 1)).join(' ');

  const rows: LargeRuneGroupRow[] = [];
  for (let g = 0; g < 5; g++) {
    const state: LargeRuneGroupRow['state'] =
      g === safeGroups && !blanking
        ? 'current'
        : g < safeGroups
          ? 'completed'
          : 'pending';
    rows.push({
      groupIndex: g,
      label: `第${g + 1}组`,
      hit1: rings[g * 2] ?? 0,
      hit2: rings[g * 2 + 1] ?? 0,
      state,
    });
  }
  return { rows, hits, totalScore, average, excludedRingsText };
}

/**
 * Formats active buffs matching OfficialArenaHudView.Refresh.cs & RuleSet2027.ts (`RefereeBuffKind`):
 * 0=Defense, 1=Healing, 2=CoolingMultiplier, 3=CoolingBonus, 4=Attack, 5=Vulnerability.
 */
export function formatOfficialBuffItems(
  robot: MatchRobotSnapshot | undefined,
): OfficialBuffDisplayItem[] {
  if (!robot || !robot.isAlive) return [];
  const items: OfficialBuffDisplayItem[] = [];

  if (robot.invulnerableSeconds > 0) {
    const total = Math.max(3, robot.invulnerableSeconds);
    items.push({
      id: 'invincible',
      icon: 'invincible',
      valueText: `${Math.ceil(robot.invulnerableSeconds)}s`,
      remainingSeconds: robot.invulnerableSeconds,
      durationSeconds: total,
      detail: `无敌状态 · 剩余 ${Math.ceil(robot.invulnerableSeconds)}s`,
    });
  }

  if (robot.ammoReserve > 0) {
    items.push({
      id: 'reserve',
      icon: 'reserve',
      valueText: String(robot.ammoReserve),
      remainingSeconds: 2,
      durationSeconds: 2,
      detail: `堡垒储备发弹量 +${robot.ammoReserve}`,
      sustained: true,
    });
  }

  const strongest = new Map<number, MatchRobotSnapshot['buffs'][number]>();
  const strength = (buff: MatchRobotSnapshot['buffs'][number]) =>
    buff.kind === RefereeBuffKind.CoolingMultiplier
      ? (buff.value - 1) * (robot.baseCoolingRate ?? robot.coolingRate)
      : buff.value;
  for (const buff of robot.buffs) {
    const remainingSeconds = buff.isSustainedActive ? buff.totalSeconds : buff.remainingSeconds;
    if (remainingSeconds <= 0 || strength(buff) <= 0) continue;
    const key = buff.kind === RefereeBuffKind.CoolingMultiplier ? RefereeBuffKind.CoolingBonus : buff.kind;
    const current = strongest.get(key);
    if (current) {
      const order = strength(buff) - strength(current) ||
        Number(Boolean(buff.isSustainedActive)) - Number(Boolean(current.isSustainedActive)) ||
        remainingSeconds - current.remainingSeconds;
      if (order <= 0) continue;
    }
    strongest.set(key, { ...buff, remainingSeconds });
  }

  function addBuff(
    buff: MatchRobotSnapshot['buffs'][number], icon: OfficialBuffDisplayItem['icon'],
    valueText: string, label: string, unit = '',
  ) {
    const { remainingSeconds, totalSeconds, isSustainedActive } = buff;
    const time = isSustainedActive ? '持续生效' : `${Math.ceil(remainingSeconds)}s`;
    items.push({
      id: icon, icon, valueText, remainingSeconds,
      durationSeconds: Math.max(totalSeconds || remainingSeconds, remainingSeconds, 0.1),
      sustained: isSustainedActive,
      detail: `${label} · ${valueText}${unit} · ${time}`,
    });
  }

  const defense = strongest.get(RefereeBuffKind.Defense);
  const vulnerability = strongest.get(RefereeBuffKind.Vulnerability);
  const net = (defense?.value ?? 0) - (vulnerability?.value ?? 0);
  if (net > 1e-6 && defense) {
    addBuff(defense, 'defense', `${Math.round(net * 100)}%`, '防御增益');
  } else if (net < -1e-6 && vulnerability) {
    addBuff(vulnerability, 'vulnerability', `-${Math.round(-net * 100)}%`, '易伤减益');
  }
  const healing = strongest.get(RefereeBuffKind.Healing);
  if (healing) {
    const ratio = healing.value <= 1 ? healing.value : healing.value / Math.max(1, robot.maxHp);
    addBuff(healing, 'healing', `${Math.max(1, Math.round(ratio * 100))}%`, '回血增益', '/s');
  }
  const cooling = strongest.get(RefereeBuffKind.CoolingBonus);
  if (cooling) {
    const text = cooling.kind === RefereeBuffKind.CoolingMultiplier
      ? `×${Number(cooling.value.toFixed(2))}`
      : `+${Math.round(cooling.value)}/s`;
    addBuff(cooling, 'cooling', text, '冷却增益');
  }
  const attack = strongest.get(RefereeBuffKind.Attack);
  if (attack) addBuff(attack, 'attack', `×${Number(attack.value.toFixed(2))}`, '攻击增益');

  return items;
}

/** Derives 3-card RMUL 3V3 ControlZoneStrip items when not explicitly provided. */
export function derive3v3ControlZones(
  snapshot: MatchSnapshot,
  overrideZones?: readonly ControlZoneDisplayItem[],
): ControlZoneDisplayItem[] {
  if (overrideZones && overrideZones.length > 0) return overrideZones.slice();
  if (snapshot.arenaId !== 'rmul2027_3v3') return [];

  const defs: Array<{ id: number; title: string }> = [
    { id: 0, title: '红方高地' },
    { id: 2, title: '中央控制区' },
    { id: 1, title: '蓝方高地' },
  ];

  if (snapshot.controlZones && snapshot.controlZones.length > 0) {
    return defs.map((def) => {
      const zone = snapshot.controlZones!.find((z) => z.id === def.id);
      const redP = zone ? Math.max(0, Math.min(5, zone.redCaptureProgressSeconds)) : 0;
      const blueP = zone ? Math.max(0, Math.min(5, zone.blueCaptureProgressSeconds)) : 0;
      const redActive = Boolean(zone?.redActive);
      const blueActive = Boolean(zone?.blueActive);
      const contested = redActive && blueActive;
      const owner: 'red' | 'blue' | null =
        zone && (zone.owner === 'red' || zone.owner === 'blue') ? zone.owner : null;
      const team: 'red' | 'blue' | null =
        owner ?? (redP > 0 ? 'red' : blueP > 0 ? 'blue' : null);
      const teamLabel = team === 'red' ? '红方' : '蓝方';
      const statusText = owner
        ? `${teamLabel}已占领`
        : contested
          ? '争夺中'
          : team
            ? `${teamLabel}占领中`
            : '中立';

      return {
        id: def.id,
        title: def.title,
        owner,
        redProgressSec: redP,
        blueProgressSec: blueP,
        redActive,
        blueActive,
        contested,
        statusText,
        progressSec: Math.max(redP, blueP),
        maxProgressSec: 5,
      };
    });
  }

  return defs.map((def) => {
    const matched = snapshot.territories.find((t) => t.kind === def.id);
    const owner: 'red' | 'blue' | null =
      matched && matched.temporaryOwner !== 'none'
        ? matched.temporaryOwner
        : matched && matched.captureProgressSeconds >= 4.99
          ? matched.fullOwner
          : null;
    const progress = matched ? Math.max(0, Math.min(5, matched.captureProgressSeconds)) : 0;
    const redP = owner === 'red' || matched?.fullOwner === 'red' ? progress : 0;
    const blueP = owner === 'blue' || matched?.fullOwner === 'blue' ? progress : 0;
    const teamLabel = owner === 'red' ? '红方' : owner === 'blue' ? '蓝方' : '';
    const statusText = owner
      ? `${teamLabel}已占领`
      : progress > 0.05
        ? `${matched?.fullOwner === 'blue' ? '蓝方' : '红方'}占领中`
        : '中立';

    return {
      id: def.id,
      title: def.title,
      owner,
      redProgressSec: redP,
      blueProgressSec: blueP,
      redActive: owner === 'red',
      blueActive: owner === 'blue',
      contested: false,
      statusText,
      progressSec: Math.max(redP, blueP),
      maxProgressSec: 5,
    };
  });
}
