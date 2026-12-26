import type { MatchRobotSnapshot, MatchSnapshot } from '@/contracts';
import type { ControlZoneDisplayItem, OfficialBuffDisplayItem } from '../hudTypes';

export const CHASSIS_BUFFER_CAPACITY_J = 60;
export const DEFAULT_SUPERCAP_CAPACITY_J = 2000;
export const SUPPLY_AMMO_STEP = 10;
export const REMOTE_AMMO_AMOUNT = 100;
export const REMOTE_AMMO_COST = 150;
export const RMUC_3V3_CONTROL_TARGET_SEC = 200;
export const RM_17MM_SPEED_LIMIT_MPS = 25.0;
export const RM_42MM_SPEED_LIMIT_MPS = 16.5;

export const LEVEL_EXPERIENCE_THRESHOLDS = [
  0, 550, 1100, 1650, 2200, 2750, 3300, 3850, 4400, 5000,
] as const;

/** Matches `RefereeTeamSnapshot.ImmediateRespawnCost`: ceil(elapsed/60)*80 + level*20. */
export function computeImmediateRespawnCost(elapsedSeconds: number, level: number): number {
  const minutesCeil = Math.ceil(Math.max(0, elapsedSeconds) / 60);
  const safeLevel = Math.max(1, Math.min(10, Math.trunc(level)));
  return minutesCeil * 80 + safeLevel * 20;
}

/** Matches `RuleSet2027.RemoteHealthCost`: 50 + ceil((elapsed/60)*20). */
export function computeRemoteHealthCost(elapsedSeconds: number): number {
  return 50 + Math.ceil((Math.max(0, elapsedSeconds) / 60) * 20);
}

/**
 * Exact 2027 O-Key Supply Stepper clamping:
 * aligns to 10-round increments, clamped to [10, max(10, available)].
 */
export function computeSupplyStepper(
  currentAmount: number,
  deltaOrAction: number | 'max' | 'clear',
  available: number,
): number {
  const safeAvail = Math.max(0, Math.floor(available / SUPPLY_AMMO_STEP) * SUPPLY_AMMO_STEP);
  const upper = Math.max(SUPPLY_AMMO_STEP, safeAvail);
  if (deltaOrAction === 'max') return upper;
  if (deltaOrAction === 'clear') return SUPPLY_AMMO_STEP;
  const raw = currentAmount + deltaOrAction;
  const aligned = Math.trunc(raw / SUPPLY_AMMO_STEP) * SUPPLY_AMMO_STEP;
  return Math.max(SUPPLY_AMMO_STEP, Math.min(upper, aligned));
}

export function computeAmmoQuotaStatus(
  teamRobots: readonly MatchRobotSnapshot[],
  quotaTotal = 1000,
  explicitUsed?: number,
): { used: number; remaining: number; total: number; ratio: number } {
  const derivedUsed = teamRobots.reduce(
    (sum, r) => sum + Math.max(0, r.ammoReserve) + Math.max(0, r.ammoRemaining),
    0,
  );
  const used = Math.max(0, Math.trunc(explicitUsed ?? derivedUsed));
  const total = Math.max(1, Math.trunc(quotaTotal));
  const remaining = Math.max(0, total - used);
  return { used, remaining, total, ratio: Math.max(0, Math.min(1, remaining / total)) };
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
export function computeExpProgress(level: number, experience: number): ExpProgressInfo {
  const safeLv = Math.max(1, Math.min(10, Math.trunc(level)));
  const safeExp = Math.max(0, Number.isFinite(experience) ? experience : 0);
  const currentThreshold = LEVEL_EXPERIENCE_THRESHOLDS[safeLv - 1] ?? 0;
  const nextThreshold = safeLv < 10 ? LEVEL_EXPERIENCE_THRESHOLDS[safeLv] : currentThreshold;
  const span = nextThreshold - currentThreshold;
  const ratio =
    safeLv >= 10 || span <= 0
      ? 1
      : Math.max(0, Math.min(1, (safeExp - currentThreshold) / span));
  const expText = Number.isInteger(safeExp) ? String(safeExp) : safeExp.toFixed(1);
  const label =
    safeLv < 10 && nextThreshold > currentThreshold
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

  if (robot.invulnerableSeconds > 0.05) {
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

  let bestDef = 0;
  let defRem = 0;
  let defTot = 1;
  let bestVuln = 0;
  let vulnRem = 0;
  let vulnTot = 1;
  let bestHeal: { val: number; rem: number; tot: number } | null = null;
  let bestCool: { text: string; strength: number; rem: number; tot: number } | null = null;
  let bestAtk: { val: number; rem: number; tot: number } | null = null;

  for (const b of robot.buffs) {
    if (b.remainingSeconds <= 0.01) continue;
    const tot = Math.max(b.totalSeconds || b.remainingSeconds, b.remainingSeconds, 0.1);
    switch (b.kind) {
      case 0:
        if (b.value > bestDef) {
          bestDef = b.value;
          defRem = b.remainingSeconds;
          defTot = tot;
        }
        break;
      case 1:
        if (!bestHeal || b.value > bestHeal.val) bestHeal = { val: b.value, rem: b.remainingSeconds, tot };
        break;
      case 2: {
        const strength = (b.value - 1) * Math.max(1, robot.coolingRate);
        if (!bestCool || strength > bestCool.strength) {
          bestCool = { text: `×${Number(b.value.toFixed(1))}`, strength, rem: b.remainingSeconds, tot };
        }
        break;
      }
      case 3:
        if (!bestCool || b.value > bestCool.strength) {
          bestCool = { text: `+${Math.round(b.value)}/s`, strength: b.value, rem: b.remainingSeconds, tot };
        }
        break;
      case 4:
        if (!bestAtk || b.value > bestAtk.val) bestAtk = { val: b.value, rem: b.remainingSeconds, tot };
        break;
      case 5:
        if (b.value > bestVuln) {
          bestVuln = b.value;
          vulnRem = b.remainingSeconds;
          vulnTot = tot;
        }
        break;
      default:
        break;
    }
  }

  const netDef = bestDef - bestVuln;
  if (netDef > 1e-4) {
    const pct = `${Math.round(netDef * 100)}%`;
    items.push({
      id: 'defense',
      icon: 'defense',
      valueText: pct,
      remainingSeconds: defRem,
      durationSeconds: defTot,
      detail: `防御增益 · ${pct} · ${Math.ceil(defRem)}s`,
    });
  } else if (netDef < -1e-4) {
    const pct = `-${Math.round(-netDef * 100)}%`;
    items.push({
      id: 'vulnerability',
      icon: 'vulnerability',
      valueText: pct,
      remainingSeconds: vulnRem,
      durationSeconds: vulnTot,
      detail: `易伤减益 · ${pct} · ${Math.ceil(vulnRem)}s`,
    });
  }

  if (bestHeal && bestHeal.val > 0) {
    const pctVal = bestHeal.val <= 1 ? bestHeal.val * 100 : (bestHeal.val / Math.max(1, robot.maxHp)) * 100;
    const txt = `${Math.max(1, Math.round(pctVal))}%`;
    items.push({
      id: 'healing',
      icon: 'healing',
      valueText: txt,
      remainingSeconds: bestHeal.rem,
      durationSeconds: bestHeal.tot,
      detail: `回血增益 · ${txt}/s · ${Math.ceil(bestHeal.rem)}s`,
    });
  }

  if (bestCool) {
    items.push({
      id: 'cooling',
      icon: 'cooling',
      valueText: bestCool.text,
      remainingSeconds: bestCool.rem,
      durationSeconds: bestCool.tot,
      detail: `冷却增益 · ${bestCool.text} · ${Math.ceil(bestCool.rem)}s`,
    });
  }

  if (bestAtk && bestAtk.val > 0) {
    const txt = `×${Number(bestAtk.val.toFixed(1))}`;
    items.push({
      id: 'attack',
      icon: 'attack',
      valueText: txt,
      remainingSeconds: bestAtk.rem,
      durationSeconds: bestAtk.tot,
      detail: `攻击增益 · ${txt} · ${Math.ceil(bestAtk.rem)}s`,
    });
  }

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
