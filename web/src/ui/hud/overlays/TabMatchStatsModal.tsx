import { isFullCustomPerformanceOverride, type MatchRobotSnapshot, type MatchSnapshot, type TeamSide } from '@/contracts';
import { useI18n, type LanguagePreference } from '@/i18n';
import { isLivingGroundCompetitor } from '@/sim/referee/RuleSet2027';
import {
  getRobotRoleLabel,
  getRobotShortCode,
  getRosterForArena,
  robotSupportsLevel,
} from '../hudUtils';

export interface TabMatchStatsModalProps {
  snapshot: MatchSnapshot;
  localRobotId?: number | null;
  viewerTeam?: TeamSide;
  isSpectator?: boolean;
  /** When false and seated, hides the extra opposing-team gold readout in the Tab top header while preserving all official robot stats. */
  assistInfoEnhanced?: boolean;
  hudScale?: number;
}

interface TeamRowEntry {
  slotNumber: number;
  robotId: number;
  shortCode: string;
  roleLabel: string;
  supportsLevel: boolean;
  robot?: MatchRobotSnapshot;
}

function buildSortedTeamRows(
  snapshot: MatchSnapshot,
  team: 'red' | 'blue',
  slotNumbers: readonly number[],
  language: LanguagePreference,
): TeamRowEntry[] {
  const base = team === 'red' ? 0 : 100;
  const byId = new Map<number, MatchRobotSnapshot>();
  for (const r of snapshot.robots) {
    if (r.team === team) byId.set(r.robotId, r);
  }
  return slotNumbers.map((slotNumber) => {
    const robotId = base + slotNumber;
    return {
      slotNumber,
      robotId,
      shortCode: getRobotShortCode(robotId),
      roleLabel: getRobotRoleLabel(robotId, language),
      supportsLevel: snapshot.arenaId === 'rmuc2027_7v7' && robotSupportsLevel(robotId),
      robot: byId.get(robotId),
    };
  });
}

function computeDisplaySlots(snapshot: MatchSnapshot): number[] {
  return getRosterForArena(snapshot.arenaId, 'blue').map((meta) => meta.slotNumber);
}

function computeTeamTotals(snapshot: MatchSnapshot, team: 'red' | 'blue') {
  let remainingHp = 0;
  let totalKills = 0;
  for (const r of snapshot.robots) {
    if (r.team !== team) continue;
    if (isLivingGroundCompetitor(r.robotId, r.hasParticipated !== false, r.isOnline, r.isAlive && !r.isRedCardEjected)) {
      remainingHp += Math.max(0, Math.round(r.hp));
    }
    totalKills += Math.max(0, Math.round(r.kills));
  }
  // Anonymous hits and penalty damage have no individual shooter to sum.
  const totalDamage = team === 'red' ? snapshot.redDamageDealt : snapshot.blueDamageDealt;
  return { remainingHp, totalDamage: totalDamage === undefined ? '—' : Math.round(totalDamage), totalKills };
}

function formatMetric(value: number | undefined, suffix = ''): string {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return '—';
  return `${Math.round(value)}${suffix}`;
}

function CrossedSwordsIcon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      className="shrink-0"
      aria-hidden="true"
    >
      <path
        d="M4 20 L10 14 M14 10 L19.5 4.5 L20.5 3.5 L19.5 6.5 L15.5 10.5 M7 13 L11 17 M3 17 L7 21"
        stroke="#E2EBF4"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M20 20 L14 14 M10 10 L4.5 4.5 L3.5 3.5 L4.5 6.5 L8.5 10.5 M17 13 L13 17 M21 17 L17 21"
        stroke="#E2EBF4"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function TeamRosterTable({
  team,
  rows,
  localRobotId,
}: {
  team: 'red' | 'blue';
  rows: readonly TeamRowEntry[];
  localRobotId?: number | null;
}) {
  const { t } = useI18n();
  const isRed = team === 'red';
  const factionHex = isRed ? '#EE3B35' : '#1FA2EE';
  const factionBg = isRed ? 'rgba(238, 59, 53, 0.14)' : 'rgba(31, 162, 238, 0.14)';
  const headerAccent = isRed ? '#FF7570' : '#6CC8FF';

  return (
    <div
      className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-[4px] border border-[#33465C]/70 bg-[#0D141F]/72"
      data-tab-team-table={team}
    >
      <div
        className="grid grid-cols-[minmax(178px,1.55fr)_68px_98px_64px_48px] items-center gap-x-2 border-b border-[#33465C]/80 px-3 py-2 text-[11.5px] font-semibold tracking-wide text-[#9FB2C8]"
        style={{
          background: isRed
            ? 'linear-gradient(90deg, rgba(238,59,53,0.18) 0%, rgba(16,24,36,0.72) 100%)'
            : 'linear-gradient(90deg, rgba(31,162,238,0.18) 0%, rgba(16,24,36,0.72) 100%)',
        }}
      >
        <span style={{ color: headerAccent }}>{isRed ? t('web.tabStats.redUnitHp') : t('web.tabStats.blueUnitHp')}</span>
        <span className="text-right">{t('web.tabStats.chassisPower')}</span>
        <span className="text-right">{t('web.tabStats.heatCooling')}</span>
        <span className="text-right">{t('web.tabStats.totalDamage')}</span>
        <span className="text-right">{t('web.tabStats.kills')}</span>
      </div>

      <div className="divide-y divide-[#253548]/70">
        {rows.map((entry) => {
          const r = entry.robot;
          const isOnline = Boolean(r?.isOnline);
          const isAlive = Boolean(r && r.isOnline && r.isAlive && !r.isRedCardEjected && r.hp > 0);
          const isLocal = localRobotId !== undefined && localRobotId !== null && localRobotId === entry.robotId;
          const maxHp = Math.max(1, Math.round(r?.maxHp ?? 0));
          const hp = Math.max(0, Math.round(r?.hp ?? 0));
          const hpRatio = r && r.maxHp > 0 ? Math.max(0, Math.min(1, hp / maxHp)) : 0;
          const clampedLevel = r ? Math.max(1, Math.min(10, Math.trunc(r.level || 1))) : 0;
          const isCustomOverride = isFullCustomPerformanceOverride(r);
          const showLevel = Boolean(r && entry.supportsLevel && clampedLevel > 0 && !isCustomOverride);
          const isUnavailable = !r || !isOnline;

          const statusKind = !r
            ? 'notJoined'
            : r.isRedCardEjected
              ? 'ejected'
              : !r.isOnline
                ? 'offline'
                : !r.isAlive || r.hp <= 0
                  ? 'destroyed'
                  : null;
          const statusTag =
            statusKind === 'notJoined'
              ? t('web.roster.notJoined')
              : statusKind === 'ejected'
                ? t('web.hud.unitStatus.ejected')
                : statusKind === 'offline'
                  ? t('web.hud.unitStatus.offline')
                  : statusKind === 'destroyed'
                    ? t('web.hud.unitStatus.destroyed')
                    : null;

          return (
            <div
              key={entry.robotId}
              className="grid grid-cols-[minmax(178px,1.55fr)_68px_98px_64px_48px] items-center gap-x-2 px-3 py-2 transition-colors"
              style={{
                background: isLocal
                  ? factionBg
                  : isUnavailable
                    ? 'rgba(10, 15, 23, 0.45)'
                    : 'transparent',
                boxShadow: isLocal ? `inset 2px 0 0 ${factionHex}` : undefined,
                opacity: isUnavailable ? 0.56 : isAlive ? 1 : 0.78,
              }}
              data-tab-robot-row={entry.robotId}
              data-local-player={isLocal ? 'true' : undefined}
            >
              {/* Unit code + 2027 role + Level + HP bar */}
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex items-center gap-1.5">
                  <span
                    className="inline-flex h-[18px] min-w-[26px] items-center justify-center rounded-[2px] px-1 font-mono text-[11px] font-black text-white"
                    style={{ background: isUnavailable ? '#334155' : factionHex }}
                  >
                    {entry.shortCode}
                  </span>
                  <span className="truncate text-[13px] font-bold text-[#F1F6FC]">
                    {entry.shortCode} {entry.roleLabel}
                  </span>
                  {showLevel && (
                    <span className="rounded-[2px] border border-[#D8A846]/55 bg-[#2A2210]/85 px-1.5 py-[1px] font-mono text-[10.5px] font-bold text-[#FFE18C]">
                      L{clampedLevel}
                    </span>
                  )}
                  {Boolean(r?.hasCustomPerformanceOverride) && (
                    <span
                      data-tab-custom-override={entry.robotId}
                      className="rounded-[2px] border border-cyan-400/50 bg-cyan-950/60 px-1.5 py-[1px] text-[10px] font-semibold text-cyan-200"
                    >
                      {t('web.tabStats.customOverride')}
                    </span>
                  )}
                  {statusTag && (
                    <span
                      className="rounded-[2px] px-1 py-[1px] text-[10px] font-semibold"
                      style={{
                        background:
                          statusKind === 'destroyed' || statusKind === 'ejected'
                            ? 'rgba(255,69,69,0.20)'
                            : 'rgba(148,163,184,0.18)',
                        color:
                          statusKind === 'destroyed' || statusKind === 'ejected' ? '#FF7B7B' : '#9AA8B8',
                      }}
                    >
                      {statusTag}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <div className="h-[6px] flex-1 overflow-hidden rounded-[2px] bg-[#1B2635]">
                    <div
                      className="h-full rounded-[2px] transition-[width] duration-100"
                      style={{
                        width: `${(hpRatio * 100).toFixed(1)}%`,
                        background: isAlive ? factionHex : '#64748B',
                      }}
                    />
                  </div>
                  <span className="w-[74px] shrink-0 text-right font-mono text-[11.5px] font-semibold text-[#D6E2EE] tabular-nums">
                    {r ? `${hp} / ${maxHp}` : '— / —'}
                  </span>
                </div>
              </div>

              {/* Chassis Power Limit (W) */}
              <div className="text-right font-mono text-[13px] font-bold text-[#E6EFF8] tabular-nums">
                {r && isOnline ? formatMetric(r.chassisPowerLimitWatts, 'W') : '—'}
              </div>

              {/* Heat Limit & Cooling Rate (/s) */}
              <div className="flex flex-col items-end font-mono leading-tight tabular-nums">
                <span className="text-[12.5px] font-bold text-[#F2F6FA]">
                  {r && isOnline ? formatMetric(r.heatLimit) : '—'}
                </span>
                <span className="text-[11px] text-[#9AB0C7]">
                  {r && isOnline ? formatMetric(r.coolingRate, '/s') : '—'}
                </span>
              </div>

              {/* Total Damage Dealt */}
              <div className="text-right font-mono text-[13px] font-bold text-[#F6D588] tabular-nums">
                {r ? Math.max(0, Math.round(r.damageDealt)) : '—'}
              </div>

              {/* Kills */}
              <div className="text-right font-mono text-[13px] font-bold text-[#F1F6FC] tabular-nums">
                {r ? Math.max(0, Math.round(r.kills)) : '—'}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Official RoboMaster Student Client Hold-`Tab` Match Attributes Overview modal.
 * Translucent dark tactical table (`z-[45]`, `pointer-events-none`) comparing Red vs Blue rosters
 * side-by-side using 2027 `重装` slot-1 terminology, L1..L10 levels, HP/Power/Heat/Cooling/Damage/Kills,
 * and Team Gold / Control summary.
 */
export function TabMatchStatsModal({
  snapshot,
  localRobotId = null,
  viewerTeam,
  isSpectator,
  assistInfoEnhanced = true,
  hudScale = 1,
}: TabMatchStatsModalProps) {
  const { t, language } = useI18n();
  const slots = computeDisplaySlots(snapshot);
  const redRows = buildSortedTeamRows(snapshot, 'red', slots, language);
  const blueRows = buildSortedTeamRows(snapshot, 'blue', slots, language);
  const redTotals = computeTeamTotals(snapshot, 'red');
  const blueTotals = computeTeamTotals(snapshot, 'blue');
  const showControl = snapshot.arenaId === 'rmuc2027_7v7' || snapshot.arenaId === 'rmul2027_3v3';
  const resolvedTeam: TeamSide = viewerTeam ?? (
    localRobotId && localRobotId > 0 ? (localRobotId >= 100 ? 'blue' : 'red') : 'spectator'
  );
  const resolvedIsSpectator = isSpectator ?? resolvedTeam === 'spectator';
  const showRedGold = resolvedIsSpectator || assistInfoEnhanced || resolvedTeam === 'red';
  const showBlueGold = resolvedIsSpectator || assistInfoEnhanced || resolvedTeam === 'blue';

  return (
    <div
      className="pointer-events-none fixed inset-0 z-[45] flex items-center justify-center p-4"
      style={{ zIndex: 45 }}
      data-official-aux-panel="tab"
      role="region"
      aria-label={t('web.tabStats.title')}
    >
      <div
        className="w-[1120px] max-w-[96vw] overflow-hidden rounded-[6px] text-[#F1F6FC]"
        style={{
          transform: `scale(${hudScale})`,
          transformOrigin: 'center center',
          background: 'rgba(11, 17, 26, 0.90)',
          border: '1px solid rgba(138, 168, 196, 0.36)',
          boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.06), 0 24px 56px rgba(2, 6, 14, 0.78)',
          backdropFilter: 'blur(8px)',
          WebkitBackdropFilter: 'blur(8px)',
        }}
      >
        {/* Dual-faction top hairline accent */}
        <div className="grid h-[2px] grid-cols-2">
          <div style={{ background: 'linear-gradient(90deg, #E63946 0%, rgba(230,57,70,0.25) 100%)' }} />
          <div style={{ background: 'linear-gradient(270deg, #1FA2EE 0%, rgba(31,162,238,0.25) 100%)' }} />
        </div>

        {/* Top Summary Header: Team Remaining HP, Gold, Control & Total Damage Comparison */}
        <div
          className="grid grid-cols-[1fr_auto_1fr] items-center gap-4 border-b border-[#2C3E53] px-5 py-3"
          style={{ background: 'rgba(15, 23, 35, 0.84)' }}
        >
          {/* Red Team Summary */}
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1" data-tab-summary="red">
            <div className="flex items-baseline gap-1.5">
              <span className="text-[11.5px] text-[#9AB0C7]">{t('web.tabStats.redTotalHp')}</span>
              <span className="font-mono text-[17px] font-black text-[#FF6B66] tabular-nums">
                {redTotals.remainingHp}
              </span>
            </div>
            {showRedGold && (
              <div className="flex items-baseline gap-1.5" data-tab-gold="red">
                <span className="text-[11.5px] text-[#9AB0C7]">{t('web.scoreboard.goldShort')}</span>
                <span className="font-mono text-[15px] font-bold text-[#F6C84C] tabular-nums">
                  {Math.round(snapshot.redGold)}
                </span>
              </div>
            )}
            {showControl && (
              <div className="flex items-baseline gap-1.5">
                <span className="text-[11.5px] text-[#9AB0C7]">{t('web.scoreboard.controlShort')}</span>
                <span className="font-mono text-[15px] font-bold text-[#E6EFF8] tabular-nums">
                  {Math.round(snapshot.redControl)}
                </span>
              </div>
            )}
            <div className="flex items-baseline gap-1">
              <span className="text-[11.5px] text-[#9AB0C7]">{t('web.tabStats.kills')}</span>
              <span className="font-mono text-[14px] font-bold text-[#D6E2EE] tabular-nums">
                {redTotals.totalKills}
              </span>
            </div>
          </div>

          {/* Center Total Damage Comparison Plaque (Official Crossed Swords) */}
          <div
            className="flex items-center gap-4 rounded-[4px] border border-[#3B5168]/80 bg-[#0A1019]/85 px-4 py-1.5"
            data-tab-damage-compare
          >
            <span className="min-w-[54px] text-right font-mono text-[20px] font-black text-[#FF5E57] tabular-nums">
              {redTotals.totalDamage}
            </span>
            <div className="flex flex-col items-center">
              <CrossedSwordsIcon />
              <span className="mt-0.5 text-[10px] font-semibold tracking-wider text-[#95ABC4]">
                {t('web.tabStats.damageCompare')}
              </span>
            </div>
            <span className="min-w-[54px] text-left font-mono text-[20px] font-black text-[#3CB5FF] tabular-nums">
              {blueTotals.totalDamage}
            </span>
          </div>

          {/* Blue Team Summary */}
          <div
            className="flex flex-wrap items-center justify-end gap-x-5 gap-y-1"
            data-tab-summary="blue"
          >
            <div className="flex items-baseline gap-1">
              <span className="text-[11.5px] text-[#9AB0C7]">{t('web.tabStats.kills')}</span>
              <span className="font-mono text-[14px] font-bold text-[#D6E2EE] tabular-nums">
                {blueTotals.totalKills}
              </span>
            </div>
            {showControl && (
              <div className="flex items-baseline gap-1.5">
                <span className="text-[11.5px] text-[#9AB0C7]">{t('web.scoreboard.controlShort')}</span>
                <span className="font-mono text-[15px] font-bold text-[#E6EFF8] tabular-nums">
                  {Math.round(snapshot.blueControl)}
                </span>
              </div>
            )}
            {showBlueGold && (
              <div className="flex items-baseline gap-1.5" data-tab-gold="blue">
                <span className="text-[11.5px] text-[#9AB0C7]">{t('web.scoreboard.goldShort')}</span>
                <span className="font-mono text-[15px] font-bold text-[#F6C84C] tabular-nums">
                  {Math.round(snapshot.blueGold)}
                </span>
              </div>
            )}
            <div className="flex items-baseline gap-1.5">
              <span className="text-[11.5px] text-[#9AB0C7]">{t('web.tabStats.blueTotalHp')}</span>
              <span className="font-mono text-[17px] font-black text-[#58BEFF] tabular-nums">
                {blueTotals.remainingHp}
              </span>
            </div>
          </div>
        </div>

        {/* Dual-Column Side-by-Side Red vs Blue Roster Comparison */}
        <div className="grid grid-cols-2 gap-3 p-3.5">
          <TeamRosterTable team="red" rows={redRows} localRobotId={localRobotId} />
          <TeamRosterTable team="blue" rows={blueRows} localRobotId={localRobotId} />
        </div>

        {/* Footer Hold Hint */}
        <div className="flex items-center justify-between border-t border-[#263648] bg-[#090F18]/75 px-4 py-1.5 text-[11.5px] text-[#8DA3BC]">
          <span>{t('web.tabStats.footerSummary')}</span>
          <span className="font-mono text-[#B7C8DB]">{t('web.tabStats.releaseHint')}</span>
        </div>
      </div>
    </div>
  );
}
