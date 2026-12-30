import React, { useState } from 'react';
import type { MatchRobotSnapshot, MatchSnapshot } from '@/contracts';
import type {
  HudNoticeEntry, HudTelemetryLinks, ModuleStatusItem11, MouseInputDisplayState,
  OfficialBuffDisplayItem, OfficialBuffIconKind,
} from './hudTypes';
import {
  CHASSIS_BUFFER_CAPACITY_J, computeExpArcPath, computeExpProgress, computeModuleStatus11,
  computeRobotUnitStatus, computeSlantedPolygon, DEFAULT_SUPERCAP_CAPACITY_J,
  formatOfficialBuffItems, getRobotNumber, getRobotRoleLabel, robotSupportsLevel,
} from './hudUtils';
import { NON_MATCH_LOG_CLOCK } from './utils/officialBattleMessageFormatter';

export interface BottomLeftStatusPanelProps {
  robot: MatchRobotSnapshot | undefined;
  snapshot: MatchSnapshot;
  isSpectator?: boolean;
  attachedRobotId?: number | null;
  notices?: readonly HudNoticeEntry[];
  robotNotices?: readonly HudNoticeEntry[];
  outOfCombatSeconds?: number;
  bufferEnergyJ?: number;
  superCapCapacityJ?: number;
  superCapEnabled?: boolean;
  powerLimitEnabled?: boolean;
  activeKeys?: ReadonlySet<string> | Readonly<Record<string, boolean>>;
  mouseInput?: MouseInputDisplayState;
  moduleLinks?: Partial<HudTelemetryLinks>;
  onQuickKeyAction?: (code: string) => void;
  onOpenLoginPanel?: () => void;
  hudScale?: number;
}

const BUFF_ICON_STYLE: Record<
  OfficialBuffIconKind,
  { color: string; path: string; extraPath?: string; stroked?: boolean }
> = {
  // Official 2026 1:1 circular buff icons (D6):
  // Defense: solid golden shield with inner lightning bolt cutout (evenodd)
  defense: {
    color: '#F4C461',
    path: 'M8 0.5 L14.5 2.8 V7.2 Q14.5 12.2 8 15.6 Q1.5 12.2 1.5 7.2 V2.8 Z M8.9 3.0 L5.4 8.3 H8.0 L7.1 12.6 L10.8 7.2 H8.2 Z',
  },
  invincible: {
    color: '#FFE27A',
    path: 'M8 0 L15 2.5 V7 Q15 12.5 8 16 Q1 12.5 1 7 V2.5 Z M8 2 L9.3 6 L13 7.3 L9.3 8.6 L8 13 L6.7 8.6 L3 7.3 L6.7 6 Z',
  },
  // Vulnerability: circular target crosshair with 4 outer ticks + center `!`
  vulnerability: {
    color: '#EE7D75',
    path: 'M8 2.4 A5.6 5.6 0 1 0 8 13.6 A5.6 5.6 0 1 0 8 2.4 Z M8 3.9 A4.1 4.1 0 1 1 8 12.1 A4.1 4.1 0 1 1 8 3.9 Z',
    extraPath:
      'M7.2 0.2 H8.8 V3.0 H7.2 Z M7.2 13.0 H8.8 V15.8 H7.2 Z M0.2 7.2 H3.0 V8.8 H0.2 Z M13.0 7.2 H15.8 V8.8 H13.0 Z M7.1 4.9 H8.9 L8.6 9.1 H7.4 Z M7.2 10.0 H8.8 V11.5 H7.2 Z',
  },
  healing: {
    color: '#A7E68A',
    path: 'M5.5 1 H10.5 V5.5 H15 V10.5 H10.5 V15 H5.5 V10.5 H1 V5.5 H5.5 Z',
  },
  // Cooling: orange 3-horizontal-bullet + cooling/heat-dissipation trails
  cooling: {
    color: '#F4A261',
    path: 'M1 2.6 H4.2 V4.0 H1 Z M5.6 2.0 H11.4 L14.8 3.3 L11.4 4.6 H5.6 Z M0 7.2 H4.8 V8.6 H0 Z M6.2 6.6 H12.0 L15.4 7.9 L12.0 9.2 H6.2 Z M1.8 11.8 H4.6 V13.2 H1.8 Z M6.0 11.2 H11.4 L14.6 12.5 L11.4 13.8 H6.0 Z',
  },
  reserve: {
    color: '#68F078',
    path: 'M1 1 H3 V5 H1 Z M4 1 H11 L15 3 L11 5 H4 Z M1 6 H3 V10 H1 Z M4 6 H11 L15 8 L11 10 H4 Z M1 11 H3 V15 H1 Z M4 11 H11 L15 13 L11 15 H4 Z',
  },
  attack: {
    color: '#45D795',
    path: 'M2 12 V5 L4.5 1 L7 5 V12 Z M9 12 V5 L11.5 1 L14 5 V12 Z M2 13 H7 V15 H2 Z M9 13 H14 V15 H9 Z',
  },
  power: {
    color: '#7CE6FC',
    path: 'M7 0 H14 L9 6 H15 L4 16 L6 9 H1 Z',
  },
  rfid: {
    color: '#52E8FF',
    path: 'M8 2 A6 6 0 0 1 14 8 M8 5 A3 3 0 0 1 11 8 M8 14 A6 6 0 0 1 2 8 M8 11 A3 3 0 0 1 5 8 M7 7 H9 V9 H7 Z',
    stroked: true,
  },
};

/** Official RoboMaster Unity `SysBattleMessage` 3-color palette (Neutral / Favorable / Unfavorable). */
function battleMessageColor(tone: HudNoticeEntry['tone']): string {
  if (tone === 'success') return '#00EE8B';
  if (tone === 'error' || tone === 'warning') return '#FE393A';
  return '#D5FEF7';
}

function battleMessageShadow(tone: HudNoticeEntry['tone'], neutralOnly: boolean): string {
  if (neutralOnly || tone === 'info') return '1px 1px 0 rgba(0, 0, 0, 0.5)';
  if (tone === 'success') return '1px 1px 0 rgba(0, 46, 28, 0.55)';
  return '1px 1px 0 rgba(56, 8, 8, 0.55)';
}

function formatLogClock(raw: string, requireClockPrefix = false): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '--:--' || trimmed === '--') {
    return requireClockPrefix ? NON_MATCH_LOG_CLOCK : '';
  }
  const mmss = trimmed.match(/^(\d{1,2}):(\d{2})$/);
  if (mmss) {
    return `${mmss[1].padStart(2, '0')}:${mmss[2]}`;
  }
  return trimmed;
}

function OfficialBuffStripSvg({ items }: { items: readonly OfficialBuffDisplayItem[] }) {
  if (items.length === 0) return null;
  const circ = 2 * Math.PI * 21;
  return (
    <div className="flex h-[48px] items-center gap-[8px]" title={items.map((i) => i.detail).join('\n')} data-official-buff-strip>
      {items.map((item) => {
        const s = BUFF_ICON_STYLE[item.icon];
        const frac = item.sustained ? 1 : item.durationSeconds <= 0 ? 0 : Math.max(0, Math.min(1, item.remainingSeconds / item.durationSeconds));
        return (
          <svg key={item.id} width="46" height="48" viewBox="0 0 46 48" className="shrink-0 overflow-visible" aria-label={item.detail}>
            <circle cx="23" cy="24" r="18" fill="rgba(12,19,29,0.86)" stroke="rgba(140,160,184,0.40)" strokeWidth="1.1" />
            <circle cx="23" cy="24" r="21" fill="none" stroke="rgba(122,140,160,0.27)" strokeWidth="2.4" />
            {frac > 0.005 && <circle cx="23" cy="24" r="21" fill="none" stroke={s.color} strokeWidth="2.6" strokeLinecap="round" strokeDasharray={circ} strokeDashoffset={circ * (1 - frac)} transform="rotate(-90 23 24)" />}
            <g transform="translate(15,10)">
              <path d={s.path} fill={s.stroked ? 'none' : s.color} fillRule="evenodd" stroke={s.stroked ? s.color : 'none'} strokeWidth={s.stroked ? 1.6 : 0} strokeLinejoin="round" />
              {s.extraPath && <path d={s.extraPath} fill={s.color} />}
            </g>
            <text x="23" y="32.5" textAnchor="middle" dominantBaseline="central" fill="#FFFFFF" fontSize="10.2" fontWeight="700" fontFamily='"Microsoft YaHei UI", sans-serif'>{item.valueText}</text>
          </svg>
        );
      })}
    </div>
  );
}

const OfficialRobotBarConnectorSvg = React.memo(function OfficialRobotBarConnectorSvg() {
  return (
    <svg width="140" height="116" viewBox="0 0 140 116" className="pointer-events-none block" aria-hidden="true">
      <defs>
        <linearGradient id="conn-upper-silver" x1="0.2" y1="0" x2="0.8" y2="1">
          <stop offset="0%" stopColor="#E6EBF0" /><stop offset="45%" stopColor="#B8C0CA" /><stop offset="100%" stopColor="#7B8490" />
        </linearGradient>
        <linearGradient id="conn-lower-steel" x1="0" y1="0" x2="0.4" y2="1">
          <stop offset="0%" stopColor="#5F6772" /><stop offset="58%" stopColor="#3E454F" /><stop offset="100%" stopColor="#2B3038" />
        </linearGradient>
      </defs>
      <polygon points="82,46 118.5,46 104.5,80 74,80" fill="url(#conn-upper-silver)" />
      <line x1="92" y1="46.5" x2="118" y2="46.5" stroke="rgba(255,255,255,0.69)" strokeWidth="1" />
      <line x1="118.1" y1="46" x2="104.1" y2="80" stroke="rgba(24,28,34,0.67)" strokeWidth="1.3" />
      <polygon points="64,80 104.5,80 98.5,94.5 58,94.5" fill="url(#conn-lower-steel)" />
      <line x1="104.2" y1="80" x2="98.2" y2="94.5" stroke="rgba(24,28,34,0.67)" strokeWidth="1.3" />
    </svg>
  );
});

const OfficialMyRobotBadgeSvg = React.memo(function OfficialMyRobotBadgeSvg({
  unitNumber, roleLabel, factionColor, expRatio, level, showLevel, hideLevelBadge = false,
}: {
  unitNumber: string; roleLabel: string; factionColor: string; expRatio: number; level: number; showLevel: boolean; hideLevelBadge?: boolean;
}) {
  const [portraitErr, setPortraitErr] = useState(false);
  const cx = 57.5, cy = 55.5, r = 47;
  const expTrack = computeExpArcPath(cx, cy, r + 4.4, 1.0, 128, 112);
  const expFill = computeExpArcPath(cx, cy, r + 4.4, expRatio, 128, 112);
  const lvlX = cx - r * 0.68, lvlY = cy - r * 0.68;
  const numX = cx - 2.0, numY = cy + r - 6.0;

  return (
    <svg width="116" height="116" viewBox="0 0 116 116" className="pointer-events-none block overflow-visible" data-official-my-robot-badge>
      <defs>
        <radialGradient id="badge-shadow"><stop offset="0%" stopColor="#04070C" stopOpacity="0.69" /><stop offset="76%" stopColor="#05080E" stopOpacity="0.41" /><stop offset="100%" stopColor="#05080E" stopOpacity="0" /></radialGradient>
        <radialGradient id="badge-bg"><stop offset="0%" stopColor="#2B303A" stopOpacity="0.96" /><stop offset="76%" stopColor="#141820" stopOpacity="0.98" /><stop offset="100%" stopColor="#090C11" stopOpacity="1" /></radialGradient>
        <linearGradient id="badge-bot-vignette" x1="0" y1="0.58" x2="0" y2="1"><stop offset="0%" stopColor="#090C12" stopOpacity="0" /><stop offset="72%" stopColor="#080B10" stopOpacity="0.77" /><stop offset="100%" stopColor="#06080D" stopOpacity="0.93" /></linearGradient>
        <clipPath id="badge-portrait-clip"><circle cx={cx} cy={cy} r={r - 1.5} /></clipPath>
      </defs>
      <circle cx={cx} cy={cy} r={r + 9} fill="url(#badge-shadow)" />
      {showLevel && level < 10 && (
        <g>
          <path d={expTrack} fill="none" stroke="rgba(94,106,120,0.34)" strokeWidth="4.2" strokeLinecap="round" />
          {expFill && (<><path d={expFill} fill="none" stroke="rgba(246,210,46,0.28)" strokeWidth="7.2" strokeLinecap="round" /><path d={expFill} fill="none" stroke="#F7D430" strokeWidth="4.4" strokeLinecap="round" /></>)}
        </g>
      )}
      <circle cx={cx} cy={cy} r={r} fill="url(#badge-bg)" stroke={factionColor} strokeOpacity="0.57" strokeWidth="1.65" />
      <g clipPath="url(#badge-portrait-clip)">
        {!portraitErr ? (
          <image href="./assets/images/ui/icons/my_robot_portrait.png" x={cx - r * 0.96} y={cy - r * 0.96 - 1} width={r * 1.92} height={r * 1.92} preserveAspectRatio="xMidYMid slice" onError={() => setPortraitErr(true)} />
        ) : (
          <text x={cx} y={cy} textAnchor="middle" dominantBaseline="central" fill="#DCE8F5" fontSize="14" fontWeight="700">{roleLabel}</text>
        )}
        <rect x={cx - r} y={cy + r * 0.16} width={r * 2} height={r * 0.88} fill="url(#badge-bot-vignette)" />
      </g>
      {!hideLevelBadge && (
        <g data-portrait-level-badge>
          <circle cx={lvlX} cy={lvlY + 1.5} r="14.5" fill="rgba(5,7,11,0.44)" />
          <circle cx={lvlX} cy={lvlY} r="13" fill="rgba(17,19,24,0.97)" stroke="rgba(140,65,54,0.56)" strokeWidth="1.25" />
          {showLevel ? (
            <text x={lvlX} y={lvlY + 0.4} textAnchor="middle" dominantBaseline="central" fill="#FFE69A" fontSize="13.5" fontWeight="900" fontFamily='"Consolas", "Cascadia Mono", monospace'>{Math.max(1, Math.min(10, level))}</text>
          ) : (
            <g>
              <polyline points={`${lvlX - 5.2},${lvlY - 5.2} ${lvlX},${lvlY - 0.2} ${lvlX + 5.2},${lvlY - 5.2}`} fill="none" stroke="#FCE2CE" strokeWidth="2.15" strokeLinecap="round" strokeLinejoin="round" />
              <polyline points={`${lvlX - 5.2},${lvlY + 0.4} ${lvlX},${lvlY + 5.4} ${lvlX + 5.2},${lvlY + 0.4}`} fill="none" stroke="#F26C2C" strokeWidth="2.15" strokeLinecap="round" strokeLinejoin="round" />
            </g>
          )}
        </g>
      )}
      <circle cx={numX} cy={numY + 1.8} r="16" fill="rgba(5,7,11,0.53)" />
      <circle cx={numX} cy={numY} r="14.2" fill="rgba(10,13,18,0.99)" stroke={factionColor} strokeOpacity="0.88" strokeWidth="1.45" />
      <text x={numX} y={numY + 0.5} textAnchor="middle" dominantBaseline="central" fill="#FFFFFF" fontSize="17.5" fontWeight="900" fontFamily='"Consolas", "Cascadia Mono", monospace'>{unitNumber}</text>
    </svg>
  );
});

const OfficialCombatStateBadge = React.memo(function OfficialCombatStateBadge({
  text,
  color,
  inCombat = false,
}: {
  text: string;
  color: string;
  inCombat?: boolean;
}) {
  return (
    <div className="ml-[14px] flex shrink-0 items-center gap-[7px]">
      {inCombat ? (
        <svg
          width="20"
          height="20"
          viewBox="0 0 20 20"
          className="shrink-0 overflow-visible"
          aria-hidden="true"
          data-combat-crossed-swords
          style={{ filter: 'drop-shadow(0 0 4px rgba(255, 224, 78, 0.55))' }}
        >
          <path
            d="M3.8 3.2 L5.8 3.2 L13.4 10.8 L11.4 12.8 L3.8 5.2 Z"
            fill={color}
          />
          <path
            d="M10.4 13.8 L14.4 9.8 M12.6 12.0 L15.8 15.2"
            fill="none"
            stroke={color}
            strokeWidth="1.75"
            strokeLinecap="round"
          />
          <path
            d="M16.2 3.2 L14.2 3.2 L6.6 10.8 L8.6 12.8 L16.2 5.2 Z"
            fill={color}
          />
          <path
            d="M9.6 13.8 L5.6 9.8 M7.4 12.0 L4.2 15.2"
            fill="none"
            stroke={color}
            strokeWidth="1.75"
            strokeLinecap="round"
          />
        </svg>
      ) : (
        <svg width="20" height="20" viewBox="0 0 20 20" className="shrink-0 overflow-visible">
          <polygon points="10,2.6 17.4,10 10,17.4 2.6,10" fill={color} fillOpacity="0.20" stroke={color} strokeOpacity="0.30" strokeWidth="3.2" />
          <polygon points="10,2.6 17.4,10 10,17.4 2.6,10" fill="none" stroke={color} strokeWidth="1.7" />
          <circle cx="10.4" cy="10" r="2.1" fill={color} />
        </svg>
      )}
      <span className="text-[15px] font-bold leading-none whitespace-nowrap" style={{ color, textShadow: '0.8px 1.1px 2px rgba(5,8,14,0.85)' }}>{text}</span>
    </div>
  );
});

/** Official RoboMaster Compact Vertical-Tab Log Box (`26px` tab + `2px` gap + dark glass body, aligned `MM:SS` / `00:00` clock). */
const OfficialBattleLogBox = React.memo(function OfficialBattleLogBox({
  tab, entries, testAttr, bodyHeight = 106, neutralOnly = false, requireClockPrefix = false,
}: {
  tab: string; entries: readonly HudNoticeEntry[]; testAttr: string; bodyHeight?: number; neutralOnly?: boolean; requireClockPrefix?: boolean;
}) {
  return (
    <div className="grid w-[456px] grid-cols-[26px_1fr] gap-[2px]">
      <div
        className="flex flex-col items-center justify-center self-start rounded-[3px] px-[2px] py-[6px] text-[12.5px] font-semibold leading-[16px] text-[#EEF4FA]"
        style={{
          background: 'rgba(20, 29, 41, 0.62)',
          border: '1px solid rgba(176, 192, 206, 0.53)',
        }}
      >
        {Array.from(tab).map((ch, idx) => <span key={idx}>{ch}</span>)}
      </div>
      <div
        className="flex flex-col justify-start gap-[4px] overflow-hidden rounded-[3px] p-[8px]"
        style={{
          height: `${bodyHeight}px`,
          background: 'rgba(15, 22, 32, 0.55)',
          border: '1px solid rgba(168, 184, 198, 0.50)',
        }}
        {...{ [testAttr]: true }}
      >
        {entries.slice(-4).map((entry) => {
          const clockPrefix = formatLogClock(entry.timestamp24h, requireClockPrefix);
          return (
            <div
              key={entry.id}
              className="flex min-w-0 items-baseline text-[14.5px] leading-[1.3]"
              style={{
                color: neutralOnly ? '#D5FEF7' : battleMessageColor(entry.tone),
                textShadow: battleMessageShadow(entry.tone, neutralOnly),
              }}
            >
              {clockPrefix && (
                <span className="shrink-0 whitespace-pre font-mono tabular-nums" data-log-clock>
                  {`${clockPrefix} `}
                </span>
              )}
              <span className="min-w-0 truncate">{entry.message}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
});

/**
 * Official 2-Row Borderless Module Status Strip (`Signallamp` spec):
 * ~20° bold `/` glowing slashes (`#BEF47E`/`#A8FD2D` steady green online; `#FFEE45` pulsing yellow warning;
 * `#EA3B36`/`#FF4545` pulsing red offline), crisp `16px` medium `#F2F6FA` text with drop shadow,
 * strictly green/red for RFID, explicitly labeling Row 1 Item 3 as `自定义客户端`.
 */
const OfficialModuleStatusStripView = React.memo(function OfficialModuleStatusStripView({ items }: { items: readonly ModuleStatusItem11[] }) {
  const renderItem = (item: ModuleStatusItem11) => {
    const isWarning = (item.state as string) === 'warning';
    const isOffline = !isWarning && (!item.online || item.state === 'fault');
    const slashBg = isWarning
      ? 'linear-gradient(180deg, #FFF68A 0%, #FFEE45 100%)'
      : item.online && !isOffline
        ? 'linear-gradient(180deg, #BEF47E 0%, #A8FD2D 100%)'
        : 'linear-gradient(180deg, #FF5A56 0%, #EA3B36 100%)';
    const glow = isWarning
      ? '0 0 8px rgba(255,238,69,0.62)'
      : item.online && !isOffline
        ? '0 0 8px rgba(168,253,45,0.56)'
        : '0 0 8px rgba(234,59,54,0.62)';
    return (
      <div
        key={item.key}
        className="flex items-center gap-[8px]"
        data-module-item={item.key}
        data-module-state={item.state}
        data-module-online={item.online ? 'true' : 'false'}
      >
        <span className={`inline-block h-[16px] w-[5px] shrink-0 rounded-[0.5px] ${isOffline || isWarning ? 'animate-pulse' : ''}`} style={{ background: slashBg, transform: 'skewX(-20deg)', boxShadow: glow }} />
        <span className="text-[16px] font-medium leading-none tracking-[0.01em] whitespace-nowrap" style={{ color: '#F2F6FA', textShadow: '0 1px 2.5px rgba(0,0,0,0.92)' }}>
          {item.label}
        </span>
      </div>
    );
  };
  return (
    <div className="flex flex-col gap-[10px] pl-[18px] pt-[2px]" data-official-module-status-strip>
      <div className="flex items-center gap-[24px]">{items.filter((i) => i.row === 0).map(renderItem)}</div>
      <div className="flex items-center gap-[22px]">{items.filter((i) => i.row === 1).map(renderItem)}</div>
    </div>
  );
}, (prev, next) => prev.items.length === next.items.length && prev.items.every((item, index) => {
  const other = next.items[index];
  return item.key === other.key && item.label === other.label && item.row === other.row &&
    item.state === other.state && item.online === other.online;
}));

interface SnapshotLocalChassisEnergy {
  robotId: number;
  powerW: number;
  bufferJ: number;
  capacitorJ: number;
  capacityJ: number;
  capacitorRatio: number;
  cutSeconds: number;
  capacitorEnabled: boolean;
  limitEnabled: boolean;
  limitW: number;
}

export const BottomLeftStatusPanel = React.memo(function BottomLeftStatusPanel({
  robot, snapshot, isSpectator, notices = [], robotNotices = [],
  outOfCombatSeconds = 0, bufferEnergyJ, superCapCapacityJ, superCapEnabled, powerLimitEnabled,
  moduleLinks, hudScale = 1,
}: BottomLeftStatusPanelProps) {
  const spectatorMode = isSpectator ?? !robot;
  if (spectatorMode || !robot) return null;

  const isBlue = robot.team === 'blue';
  const factionHex = isBlue ? '#199EEE' : '#F03C32';
  const factionGlow = isBlue ? 'rgba(25,158,238,0.48)' : 'rgba(240,60,50,0.50)';

  const snapshotEnergyRaw = (
    snapshot as MatchSnapshot & { localChassisEnergy?: SnapshotLocalChassisEnergy }
  ).localChassisEnergy;
  const localEnergy =
    robot && snapshotEnergyRaw && snapshotEnergyRaw.robotId === robot.robotId
      ? snapshotEnergyRaw
      : undefined;

  const safeFinite = (v: number | undefined, fallback: number) =>
    typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  const hpMax = Math.max(1, safeFinite(robot?.maxHp, 200));
  const hpVal = Math.max(0, Math.min(hpMax, safeFinite(robot?.hp, 0)));
  const hpRatio = hpVal / hpMax;
  const resolvedLimitEnabled = powerLimitEnabled ?? localEnergy?.limitEnabled ?? true;
  const powerLimit = Math.max(
    1,
    safeFinite(
      localEnergy && Number.isFinite(localEnergy.limitW) && localEnergy.limitW > 0
        ? localEnergy.limitW
        : robot?.chassisPowerLimitWatts,
      45,
    ),
  );
  const powerVal = Math.max(
    0,
    safeFinite(localEnergy?.powerW, safeFinite(robot?.chassisPowerWatts, 0)),
  );
  const isOverPower = resolvedLimitEnabled && powerLimit > 0 && powerVal > powerLimit + 0.01;

  const resolvedBufferJ =
    bufferEnergyJ !== undefined && Number.isFinite(bufferEnergyJ)
      ? Math.max(0, Math.min(CHASSIS_BUFFER_CAPACITY_J, bufferEnergyJ))
      : localEnergy !== undefined && Number.isFinite(localEnergy.bufferJ)
        ? Math.max(0, Math.min(CHASSIS_BUFFER_CAPACITY_J, localEnergy.bufferJ))
        : robot
          ? Math.max(
              0,
              Math.min(
                CHASSIS_BUFFER_CAPACITY_J,
                CHASSIS_BUFFER_CAPACITY_J *
                  (safeFinite(robot.chassisCutSeconds, 0) > 0
                    ? 0
                    : isOverPower
                      ? Math.max(0.15, 1 - (powerVal - powerLimit) / Math.max(20, powerLimit))
                      : 1),
              ),
            )
          : CHASSIS_BUFFER_CAPACITY_J;
  const bufferRatio = resolvedBufferJ / CHASSIS_BUFFER_CAPACITY_J;
  // Exact native ChassisEnergyBars.axaml.cs thresholds & colors:
  // <= 0.2 -> #FF5454, <= 0.5 -> #FFDA61, > 0.5 -> #CAFCF8
  const bufferColor =
    bufferRatio <= 0.2 ? '#FF5454' : bufferRatio <= 0.5 ? '#FFDA61' : '#CAFCF8';

  const resolvedCapacityJ = Math.max(
    0,
    safeFinite(superCapCapacityJ, safeFinite(localEnergy?.capacityJ, DEFAULT_SUPERCAP_CAPACITY_J)),
  );
  const resolvedSuperCapEnabled = superCapEnabled ?? localEnergy?.capacitorEnabled ?? true;
  const showSuperCap = resolvedSuperCapEnabled && resolvedCapacityJ > 0;
  const resolvedSuperCapJ =
    localEnergy !== undefined && Number.isFinite(localEnergy.capacitorJ)
      ? Math.max(0, Math.min(resolvedCapacityJ, localEnergy.capacitorJ))
      : Math.max(0, Math.min(1, safeFinite(robot?.superCapEnergyRatio, 1))) * resolvedCapacityJ;
  const superCapRatio =
    resolvedCapacityJ > 0 ? Math.max(0, Math.min(1, resolvedSuperCapJ / resolvedCapacityJ)) : 0;
  const superCapJ = Math.round(resolvedSuperCapJ);
  const activeCutSec = Math.max(
    0,
    safeFinite(robot?.chassisCutSeconds, 0),
    safeFinite(robot?.overpowerRemainingSeconds, 0),
    safeFinite(localEnergy?.cutSeconds, 0),
  );

  const yellowCut = robot.chassisCutSeconds > robot.overpowerRemainingSeconds && (robot.yellowWindowSeconds ?? 0) > 0;
  const cutDuration = yellowCut ? 2 : 5;
  const statusMeta = robot ? computeRobotUnitStatus(robot, outOfCombatSeconds) : { text: '已脱战', color: '#1CE08A' };
  const isInCombat = Boolean(
    robot &&
      robot.isAlive &&
      robot.isOnline &&
      !robot.isRedCardEjected &&
      robot.weaknessRemainingSeconds <= 0 &&
      (outOfCombatSeconds > 0.05 || statusMeta.text === '未脱战' || statusMeta.text.includes('后脱战')),
  );
  const isCustomOverride = Boolean(robot?.hasCustomPerformanceOverride);
  const showLevel = Boolean(
    robot &&
      snapshot.arenaId === 'rmuc2027_7v7' &&
      robotSupportsLevel(robot.robotId) &&
      !isCustomOverride,
  );
  const expInfo = robot ? computeExpProgress(robot.level, robot.experience) : null;
  const buffItems = formatOfficialBuffItems(robot);
  const moduleItems = computeModuleStatus11(robot, snapshot, moduleLinks);

  return (
    <>
      <div
        className="pointer-events-none fixed inset-x-0 bottom-[36px] z-[16]"
        style={{
          height: Math.round(220 * hudScale),
          background: 'linear-gradient(0deg, rgba(6,9,15,0.78) 0%, rgba(7,11,18,0.36) 45%, rgba(7,11,18,0) 100%)',
        }}
      />

      <div
        className="pointer-events-none fixed z-20 flex flex-col gap-[12px]"
        style={{
          left: Math.round(14 * hudScale),
          bottom: Math.max(42, Math.round(38 + 4 * hudScale)),
          transform: `scale(${hudScale})`,
          transformOrigin: 'bottom left',
        }}
        data-bottom-left-status-panel
      >
        <div className="flex flex-col gap-[6px]">
          <OfficialBattleLogBox tab="系统" entries={notices} testAttr="data-sys-ticker" bodyHeight={106} requireClockPrefix />
          <OfficialBattleLogBox tab="机器人" entries={robotNotices} testAttr="data-bot-ticker" bodyHeight={78} neutralOnly />
        </div>

        <div className="flex w-[660px] flex-col gap-[10px]" data-my-robot-panel>
            <div className="relative min-h-[166px] w-[660px]">
              {buffItems.length > 0 && <div className="absolute left-[114px] top-[4px] z-[2]"><OfficialBuffStripSvg items={buffItems} /></div>}
              <div className="absolute left-0 top-[14px] z-[1]"><OfficialRobotBarConnectorSvg /></div>

              <div className="absolute left-[104px] top-[60px] z-[2] flex items-center">
                <div className="relative h-[36px] w-[326px] overflow-hidden" style={{ background: 'rgba(24,28,35,0.64)', clipPath: computeSlantedPolygon(14), filter: `drop-shadow(0 0 8px ${factionGlow})` }}>
                  <div className="h-full transition-[width] duration-100" style={{ width: `${(hpRatio * 100).toFixed(2)}%`, background: `linear-gradient(180deg, color-mix(in srgb, ${factionHex} 78%, white) 0%, ${factionHex} 45%, color-mix(in srgb, ${factionHex} 86%, black) 100%)` }} />
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center font-mono text-[19.5px] font-bold text-white" style={{ textShadow: '1px 1.2px 2px rgba(5,8,15,0.88)' }}>
                    {hpVal} / {hpMax}
                  </div>
                </div>
                <OfficialCombatStateBadge text={statusMeta.text} color={statusMeta.color} inCombat={isInCombat} />
              </div>

              <div className="absolute left-[-3px] top-[14px] z-[3]">
                <OfficialMyRobotBadgeSvg unitNumber={String(getRobotNumber(robot.robotId))} roleLabel={getRobotRoleLabel(robot.robotId)} factionColor={factionHex} expRatio={expInfo?.ratio ?? 0} level={robot.level} showLevel={showLevel} hideLevelBadge={isCustomOverride} />
              </div>

              {robot.yellowCards > 0 && (
                <div
                  className="pointer-events-none absolute left-[-4px] top-[101px] z-[4] flex items-center gap-[3px]"
                  data-portrait-yellow-card-badge
                  aria-label={`黄牌 ${robot.yellowCards} 张`}
                >
                  <svg
                    width="15"
                    height="19"
                    viewBox="0 0 15 19"
                    className="shrink-0 overflow-visible"
                    style={{
                      transform: 'skewX(-10deg)',
                      filter: 'drop-shadow(0 0 4px rgba(255, 224, 78, 0.55))',
                    }}
                    aria-hidden="true"
                  >
                    <rect x="0.5" y="0.5" width="14" height="18" rx="1.5" fill="#F7E36D" stroke="#FFF4AE" strokeWidth="0.8" />
                    <rect x="6.5" y="4" width="2" height="7" rx="0.6" fill="#181C22" />
                    <circle cx="7.5" cy="13.8" r="1.25" fill="#181C22" />
                  </svg>
                  <span
                    className="font-mono text-[13px] font-black leading-none text-[#F7FAFF]"
                    style={{ textShadow: '0 1px 2.5px rgba(0, 0, 0, 0.92)' }}
                  >
                    X{robot.yellowCards}
                  </span>
                </div>
              )}

              {/* Keep the power stack in flow so a cut warning clears the module lamps. */}
              <div className="relative z-[2] ml-[108px] flex w-[320px] flex-col pt-[97px]">
                {activeCutSec > 0.02 && (
                  <div className="relative my-[1px] h-[21px] w-full overflow-hidden animate-pulse" style={{ background: 'rgba(84,23,34,0.83)', clipPath: computeSlantedPolygon(7) }} role="alert" data-overpower-strip>
                    <div className="h-full bg-[#E53636] transition-[width] duration-75" style={{ width: `${Math.min(100, (activeCutSec / cutDuration) * 100).toFixed(1)}%` }} />
                    <span className="absolute inset-0 flex items-center justify-center font-mono text-[12.5px] font-bold text-white drop-shadow">底盘断电保护 · {yellowCut ? '黄牌断电' : '超限断电'} {activeCutSec.toFixed(1)}s</span>
                  </div>
                )}

                <div className="grid grid-cols-[1fr_74px] items-center">
                  <div className="flex h-[22px] items-center">
                    <div className="h-[12px] w-full overflow-hidden" style={{ background: 'rgba(25,58,66,0.78)', clipPath: computeSlantedPolygon(6) }} data-chassis-buffer-bar>
                      <div className="h-full transition-[width] duration-100" style={{ width: `${(bufferRatio * 100).toFixed(1)}%`, background: bufferColor }} data-chassis-buffer-fill />
                    </div>
                  </div>
                  <div className="ml-[7px] font-mono text-[16px] font-bold leading-none whitespace-nowrap" style={{ color: isOverPower ? '#FF5454' : '#E2FFF9', textShadow: '1px 1.1px 2px rgba(5,8,15,0.88)' }} data-chassis-power-value>
                    {Math.round(powerVal)} W
                  </div>
                  {showSuperCap && (
                    <>
                      <div className="flex h-[22px] items-center">
                        <div className="h-[12px] w-full overflow-hidden" style={{ background: 'rgba(23,44,50,0.76)', clipPath: computeSlantedPolygon(6) }} data-supercap-bar>
                          <div className="h-full transition-[width] duration-100" style={{ width: `${(superCapRatio * 100).toFixed(1)}%`, background: '#48E5AA' }} data-supercap-fill />
                        </div>
                      </div>
                      <div className="ml-[7px] font-mono text-[16px] font-bold leading-none whitespace-nowrap" style={{ color: '#82F7C5', textShadow: '1px 1.1px 2px rgba(5,8,15,0.88)' }} data-supercap-value>
                        {superCapJ} J
                      </div>
                    </>
                  )}
                </div>

                <div className="flex h-[25px] items-center gap-[14px]">
                  {showLevel && expInfo && <span className="text-[14px] font-bold leading-none whitespace-nowrap text-[#FFDB87]" style={{ textShadow: '1px 1.1px 2px rgba(5,8,15,0.90)' }}>{expInfo.label}</span>}
                  <span className="text-[14px] font-semibold leading-none whitespace-nowrap text-[#C2E6FA]" style={{ textShadow: '1px 1.1px 2px rgba(5,8,15,0.90)' }}>
                    {resolvedLimitEnabled ? `底盘功率上限 ${Math.round(powerLimit)} W` : '底盘功率上限 ∞'}
                  </span>
                </div>
              </div>
            </div>
            <OfficialModuleStatusStripView items={moduleItems} />
          </div>
      </div>
    </>
  );
});
