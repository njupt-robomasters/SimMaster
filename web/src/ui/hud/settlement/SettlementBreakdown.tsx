import { useState } from 'react';
import { Crown } from 'lucide-react';
import { isFullCustomPerformanceOverride, type MatchRobotSnapshot, type MatchSnapshot } from '@/contracts';
import { createLanguageTranslator, resolveLanguagePreference, useI18n, type SupportedLanguage } from '@/i18n';
import { useAppStore } from '@/store';
import { getRobotIconUrl, getRobotNumber, getRobotRoleLabel, getRobotShortCode, robotSupportsLevel } from '../hudUtils';
import { settlementStats, type ComparisonMetric, type ComparisonRow } from './settlementStats';

const COMPARISON_KEYS: Record<ComparisonMetric, string> = {
  baseHp: 'web.settlement.metric.baseHp',
  outpostHp: 'web.settlement.metric.outpostHp',
  controlPoints: 'web.settlement.metric.controlPoints',
  victoryPoints: 'web.settlement.metric.victoryPoints',
  shotsFired: 'web.settlement.metric.shotsFired',
  damage: 'web.settlement.metric.damage',
  kills: 'web.settlement.metric.kills',
  robotHp: 'web.settlement.metric.robotHp',
  economy: 'web.settlement.metric.economy',
};

// Exact SVG comparison icons from SettlementControl.cs
const COMPARISON_ICONS = {
  baseHp: 'M2,21 V3 H6 V7 H10 V3 H14 V7 H18 V3 H22 V21 H15 V15 H9 V21 Z',
  outpostHp:
    'M4,21 H20 M8,21 L11,9 H13 L16,21 M7,15 H17 M8,4 Q4,7 8,10 M16,4 Q20,7 16,10 M4,1 Q-2,7 4,13 M20,1 Q26,7 20,13 M11,7 H13',
  controlPoints: 'M4,23 V2 H13 L15,5 H22 L19,10 22,15 H14 L12,12 H4',
  victoryPoints:
    'M6,3 H18 V9 Q18,15 12,15 Q6,15 6,9 Z M6,5 H2 Q2,11 7,11 M18,5 H22 Q22,11 17,11 M12,15 V21 M6,21 H18',
  shotsFired: 'M4,16 V8 L7,3 10,8 V16 Z M14,16 V8 L17,3 20,8 V16 Z M3,20 H11 M13,20 H21',
  damage: 'M14,1 L4,14 H11 L9,23 20,9 H13 Z',
  kills: 'M3,12 A9,9 0 1 1 21,12 A9,9 0 1 1 3,12 M0,12 H8 M16,12 H24 M12,0 V8 M12,16 V24',
  robotHp:
    'M12,21 L3,12 C-3,4 7,-1 12,6 C17,-1 27,4 21,12 Z M4,12 H9 L11,9 13,15 15,12 H20',
  economy: 'M12,2 A10,10 0 1 1 11.99,2 Z M9,8 H15 M9,12 H14 M10,8 V17',
} as const;

function RobotSettlementRow({
  robot,
  maxDamage,
  isMvp,
  showLevelShield,
  lang,
}: {
  robot: MatchRobotSnapshot;
  maxDamage: number;
  isMvp: boolean;
  showLevelShield: boolean;
  lang: SupportedLanguage;
}) {
  const [iconErr, setIconErr] = useState(false);
  const t = createLanguageTranslator(lang);
  const roleLabel = getRobotRoleLabel(robot.robotId, lang);
  const alignRight = robot.team === 'blue';
  const teamCol = alignRight ? '#56C3FF' : '#FF625B';
  const barPct =
    maxDamage > 0 && robot.damageDealt > 0
      ? Math.max(3, Math.min(100, (robot.damageDealt / maxDamage) * 100))
      : 0;

  return (
    <div
      className={`flex items-center gap-3 rounded-[4px] px-2 py-1.5 ${alignRight ? 'flex-row-reverse text-right' : ''}`}
      style={{
        background: isMvp ? 'rgba(244, 196, 97, 0.10)' : 'rgba(15, 22, 34, 0.55)',
        border: isMvp ? '1px solid rgba(244, 196, 97, 0.55)' : '1px solid rgba(71, 85, 105, 0.25)',
      }}
    >
      {/* Official Shield-Crown Circular Badge matching SettlementControl.axaml Badge */}
      <div className="relative flex h-[62px] w-[54px] shrink-0 items-center justify-center">
        <div
          className="flex h-[48px] w-[48px] items-center justify-center overflow-hidden rounded-full border-2 bg-[#243142]"
          style={{ borderColor: teamCol }}
        >
          {!iconErr ? (
            <img
              src={getRobotIconUrl(robot.robotId)}
              alt={getRobotShortCode(robot.robotId)}
              onError={() => setIconErr(true)}
              className="h-9 w-9 object-contain"
            />
          ) : (
            <span className="text-xs font-bold text-slate-200">
              {roleLabel}
            </span>
          )}
        </div>
        {/* Top Level Shield (only on arenas & units that support leveling — matches official 7v7 vs 3v3/1v1) */}
        {showLevelShield && (
          <div
            data-settlement-level-shield={robot.robotId}
            className="absolute -top-0.5 left-1/2 flex h-[18px] w-[26px] -translate-x-1/2 items-center justify-center font-mono text-[10.5px] font-black text-[#121821]"
            style={{
              background: teamCol,
              clipPath: 'polygon(0 0, 100% 0, 88% 68%, 50% 100%, 12% 68%)',
            }}
          >
            {robot.level}
          </div>
        )}
        {/* Bottom Short Code Pill */}
        <span className="absolute -bottom-0.5 left-1/2 -translate-x-1/2 rounded-full bg-[#08101B]/95 px-2 py-0.2 font-mono text-[10.5px] font-bold text-white">
          {getRobotShortCode(robot.robotId)}
        </span>
      </div>

      {/* Damage + Hits/Kills/HP + Glowing Meter */}
      <div className="min-w-0 flex-1">
        <div
          className={`flex items-center justify-between gap-1.5 ${alignRight ? 'flex-row-reverse' : ''}`}
        >
          <div className={`flex items-center gap-1.5 ${alignRight ? 'flex-row-reverse' : ''}`}>
            <span className="font-mono text-[18px] font-bold leading-none text-white">
              {robot.damageDealt}
            </span>
            {isMvp && (
              <span className="inline-flex items-center gap-0.5 rounded-[2px] bg-amber-400 px-1 py-[1px] font-mono text-[9.5px] font-black text-slate-950">
                <Crown className="h-2.5 w-2.5" />
                MVP
              </span>
            )}
          </div>
          <span className="font-mono text-[10.5px] text-slate-400">
            {t('web.settlement.killsCount', robot.kills)} · {Math.max(0, robot.hp)}/{robot.maxHp}
          </span>
        </div>

        <div className="mt-1.5 h-[6px] w-full overflow-hidden bg-[#30474E]">
          <div
            className={`h-full ${alignRight ? 'ml-auto' : ''}`}
            style={{
              width: `${barPct.toFixed(1)}%`,
              background: '#7DF9EE',
              boxShadow: '0 0 8px rgba(92, 255, 236, 0.55)',
            }}
          />
        </div>
        <div
          className={`mt-0.5 text-[10px] text-slate-400 ${alignRight ? 'text-right' : 'text-left'}`}
        >
          {roleLabel} #{getRobotNumber(robot.robotId)}
        </div>
      </div>
    </div>
  );
}

function comparisonColor(value: number | undefined, other: number | undefined) {
  if (value === undefined || other === undefined) return '#E4EEF8';
  return value > other ? '#FFFFFF' : value < other ? '#7E8E9E' : '#E4EEF8';
}

function TeamComparison({ row, lang }: { row: ComparisonRow; lang: SupportedLanguage }) {
  const t = createLanguageTranslator(lang);
  const { red = 0, blue = 0 } = row;
  const maxVal = Math.max(1, red, blue);
  const rPct = red > 0 ? Math.max(2, (red / maxVal) * 100) : 0;
  const bPct = blue > 0 ? Math.max(2, (blue / maxVal) * 100) : 0;
  return (
    <div className="space-y-1" data-settlement-metric={row.metric}>
      <div className="grid grid-cols-[1fr_88px_1fr] items-center gap-2 sm:grid-cols-[1fr_132px_1fr] sm:gap-3">
        <span
          className="text-right font-mono text-[16px] font-bold leading-none sm:text-[20px]"
          style={{ color: comparisonColor(row.red, row.blue) }}
        >
          {row.red ?? '—'}
        </span>
        <div className="flex flex-col items-center gap-0.5">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
            <path
              d={COMPARISON_ICONS[row.metric]}
              stroke="#DBE9F2"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span className="text-[12.5px] font-semibold text-[#DCE7F3]">
            {t(COMPARISON_KEYS[row.metric])}
          </span>
        </div>
        <span
          className="text-left font-mono text-[16px] font-bold leading-none sm:text-[20px]"
          style={{ color: comparisonColor(row.blue, row.red) }}
        >
          {row.blue ?? '—'}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-4">
        <div className="h-[6px] overflow-hidden bg-[#30474E]">
          <div
            className="ml-auto h-full bg-[#7DF9EE]"
            style={{
              width: `${rPct.toFixed(1)}%`,
              boxShadow: '0 0 8px rgba(92,255,236,0.55)',
            }}
          />
        </div>
        <div className="h-[6px] overflow-hidden bg-[#30474E]">
          <div
            className="h-full bg-[#7DF9EE]"
            style={{
              width: `${bPct.toFixed(1)}%`,
              boxShadow: '0 0 8px rgba(92,255,236,0.55)',
            }}
          />
        </div>
      </div>
    </div>
  );
}

export function SettlementBreakdown({ snapshot }: { snapshot: MatchSnapshot }) {
  const { language: i18nLanguage, languagePreference } = useI18n();
  const storeLanguage = useAppStore((s) => s.language);
  const effectiveLang: SupportedLanguage =
    languagePreference !== 'auto'
      ? i18nLanguage
      : resolveLanguagePreference(storeLanguage);
  const t = createLanguageTranslator(effectiveLang);
  const arenaHasLevels = snapshot.arenaId === 'rmuc2027_7v7';
  const { redRobots, blueRobots, maxDamage, mvpRobotId, rows } = settlementStats(snapshot);
  const renderRobot = (robot: MatchRobotSnapshot) => (
    <RobotSettlementRow
      key={robot.robotId}
      robot={robot}
      maxDamage={maxDamage}
      isMvp={mvpRobotId === robot.robotId}
      lang={effectiveLang}
      showLevelShield={
        arenaHasLevels &&
        robotSupportsLevel(robot.robotId) &&
        !isFullCustomPerformanceOverride(robot)
      }
    />
  );

  return (
    <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 min-[60rem]:grid-cols-[276px_minmax(0,1fr)_276px]">
      <div className="space-y-2">
        <div className="text-[13px] font-semibold text-[#B0C2CE]">
          {t('web.settlement.damageRed')}
        </div>
        {redRobots.map(renderRobot)}
      </div>
      <div className="space-y-3 pt-1 max-[60rem]:row-start-1 sm:max-[60rem]:col-span-2">
        {rows.map((row) => <TeamComparison key={row.metric} row={row} lang={effectiveLang} />)}
      </div>
      <div className="space-y-2">
        <div className="text-right text-[13px] font-semibold text-[#B0C2CE]">
          {t('web.settlement.damageBlue')}
        </div>
        {blueRobots.map(renderRobot)}
      </div>
    </div>
  );
}
