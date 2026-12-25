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
  activeKeys?: ReadonlySet<string> | Readonly<Record<string, boolean>>;
  mouseInput?: MouseInputDisplayState;
  moduleLinks?: Partial<HudTelemetryLinks>;
  onQuickKeyAction?: (code: string) => void;
  onOpenLoginPanel?: () => void;
  hudScale?: number;
}

const BUFF_ICON_STYLE: Record<OfficialBuffIconKind, { color: string; path: string; stroked?: boolean }> = {
  defense: { color: '#F4C461', path: 'M8 0 L15 2.5 V7 Q15 12.5 8 16 Q1 12.5 1 7 V2.5 Z M8 2.3 L13 4 V7 Q13 11 8 13.6 Q3 11 3 7 V4 Z' },
  invincible: { color: '#FFE27A', path: 'M8 0 L15 2.5 V7 Q15 12.5 8 16 Q1 12.5 1 7 V2.5 Z M8 2 L9.3 6 L13 7.3 L9.3 8.6 L8 13 L6.7 8.6 L3 7.3 L6.7 6 Z' },
  vulnerability: { color: '#EE7D75', path: 'M8 0 L15 2.5 V7 Q15 12.5 8 16 Q1 12.5 1 7 V2.5 Z M6.5 3 H9.5 L9 9 H7 Z M7 10.5 H9 V12.5 H7 Z' },
  healing: { color: '#A7E68A', path: 'M5.5 1 H10.5 V5.5 H15 V10.5 H10.5 V15 H5.5 V10.5 H1 V5.5 H5.5 Z' },
  cooling: { color: '#F4A261', path: 'M8 0 V16 M5 1.5 L8 4 L11 1.5 M5 14.5 L8 12 L11 14.5 M1 4 L15 12 M1 12 L15 4', stroked: true },
  reserve: { color: '#68F078', path: 'M1 1 H3 V5 H1 Z M4 1 H11 L15 3 L11 5 H4 Z M1 6 H3 V10 H1 Z M4 6 H11 L15 8 L11 10 H4 Z M1 11 H3 V15 H1 Z M4 11 H11 L15 13 L11 15 H4 Z' },
  attack: { color: '#45D795', path: 'M2 12 V5 L4.5 1 L7 5 V12 Z M9 12 V5 L11.5 1 L14 5 V12 Z M2 13 H7 V15 H2 Z M9 13 H14 V15 H9 Z' },
  power: { color: '#7CE6FC', path: 'M7 0 H14 L9 6 H15 L4 16 L6 9 H1 Z' },
  rfid: { color: '#52E8FF', path: 'M8 2 A6 6 0 0 1 14 8 M8 5 A3 3 0 0 1 11 8 M8 14 A6 6 0 0 1 2 8 M8 11 A3 3 0 0 1 5 8 M7 7 H9 V9 H7 Z', stroked: true },
};

/** Exact official `BattleMessage` hexes from `GameAssembly.dll` `.rdata`. */
function battleMessageColor(tone: HudNoticeEntry['tone']): string {
  if (tone === 'success') return '#A8FD2D';
  if (tone === 'warning') return '#FFEE45';
  if (tone === 'error') return '#FF4545';
  return '#FFFFFF';
}

function formatLogClock(raw: string): string {
  return /^\d{2}:\d{2}$/.test(raw) && raw.startsWith('0') ? raw.slice(1) : raw;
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
            <g transform="translate(15,10)"><path d={s.path} fill={s.stroked ? 'none' : s.color} fillRule="evenodd" stroke={s.stroked ? s.color : 'none'} strokeWidth={s.stroked ? 1.6 : 0} strokeLinejoin="round" /></g>
            <text x="23" y="32.5" textAnchor="middle" dominantBaseline="central" fill="#FFFFFF" fontSize="10.2" fontWeight="700" fontFamily='"Microsoft YaHei UI", sans-serif'>{item.valueText}</text>
          </svg>
        );
      })}
    </div>
  );
}

function OfficialRobotBarConnectorSvg() {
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
}

function OfficialMyRobotBadgeSvg({
  unitNumber, roleLabel, factionColor, expRatio, level, showLevel,
}: {
  unitNumber: string; roleLabel: string; factionColor: string; expRatio: number; level: number; showLevel: boolean;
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
          <image href="./assets/images/icons/my_robot_portrait.png" x={cx - r * 0.96} y={cy - r * 0.96 - 1} width={r * 1.92} height={r * 1.92} preserveAspectRatio="xMidYMid slice" onError={() => setPortraitErr(true)} />
        ) : (
          <text x={cx} y={cy} textAnchor="middle" dominantBaseline="central" fill="#DCE8F5" fontSize="14" fontWeight="700">{roleLabel}</text>
        )}
        <rect x={cx - r} y={cy + r * 0.16} width={r * 2} height={r * 0.88} fill="url(#badge-bot-vignette)" />
      </g>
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
      <circle cx={numX} cy={numY + 1.8} r="16" fill="rgba(5,7,11,0.53)" />
      <circle cx={numX} cy={numY} r="14.2" fill="rgba(10,13,18,0.99)" stroke={factionColor} strokeOpacity="0.88" strokeWidth="1.45" />
      <text x={numX} y={numY + 0.5} textAnchor="middle" dominantBaseline="central" fill="#FFFFFF" fontSize="17.5" fontWeight="900" fontFamily='"Consolas", "Cascadia Mono", monospace'>{unitNumber}</text>
    </svg>
  );
}

function OfficialCombatStateBadge({ text, color }: { text: string; color: string }) {
  return (
    <div className="ml-[14px] flex shrink-0 items-center gap-[7px]">
      <svg width="20" height="20" viewBox="0 0 20 20" className="shrink-0 overflow-visible">
        <polygon points="10,2.6 17.4,10 10,17.4 2.6,10" fill={color} fillOpacity="0.20" stroke={color} strokeOpacity="0.30" strokeWidth="3.2" />
        <polygon points="10,2.6 17.4,10 10,17.4 2.6,10" fill="none" stroke={color} strokeWidth="1.7" />
        <circle cx="10.4" cy="10" r="2.1" fill={color} />
      </svg>
      <span className="text-[15px] font-bold leading-none whitespace-nowrap" style={{ color, textShadow: '0.8px 1.1px 2px rgba(5,8,14,0.85)' }}>{text}</span>
    </div>
  );
}

/** Official 460px Vertical-Tab Log Box (`32×80` tab + `428×124` body, `QueueSize = 4`, M:SS clock). */
function OfficialBattleLogBox({
  tabChars, entries, testAttr, neutralOnly = false,
}: {
  tabChars: readonly string[]; entries: readonly HudNoticeEntry[]; testAttr: string; neutralOnly?: boolean;
}) {
  return (
    <div className="grid w-[460px] grid-cols-[32px_428px]">
      <div
        className="flex h-[80px] flex-col items-center justify-center self-start rounded-l-[6px] text-[14px] font-semibold leading-[19px] text-[#E6EFF8] backdrop-blur-[4px]"
        style={{
          background: 'linear-gradient(180deg, rgba(9,69,118,0.78) 0%, rgba(20,36,46,0.82) 100%)',
          border: '1px solid rgba(175,188,200,0.65)', borderRight: 'none',
          boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.12)',
        }}
      >
        {tabChars.map((ch, idx) => <span key={idx}>{ch}</span>)}
      </div>
      <div
        className="flex h-[124px] flex-col justify-start gap-[3px] overflow-hidden rounded-r-[3px] rounded-bl-[3px] px-[10px] py-[8px] backdrop-blur-[4px]"
        style={{
          background: 'rgba(14,18,24,0.52)', border: '1px solid rgba(165,175,185,0.58)',
          boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.05)',
        }}
        {...{ [testAttr]: true }}
      >
        {entries.slice(-4).map((entry) => (
          <div
            key={entry.id}
            className="flex items-baseline gap-[8px] text-[15px] font-medium leading-[25px]"
            style={{ color: neutralOnly ? '#FFFFFF' : battleMessageColor(entry.tone), textShadow: '0 1px 2px rgba(0,0,0,0.85)' }}
          >
            <span className="shrink-0 font-mono text-[14px] opacity-90">{formatLogClock(entry.timestamp24h)}</span>
            <span className="min-w-0 truncate">{entry.message}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Official 2-Row Borderless Module Status Strip (`Signallamp` spec):
 * ~20° bold `/` glowing slashes (`#BEF47E`/`#A8FD2D` steady green online; `#EA3B36`/`#FF4545` pulsing red offline),
 * crisp `16px` medium `#F2F6FA` text with drop shadow, explicitly labeling Row 1 Item 3 as `自定义客户端`.
 */
function OfficialModuleStatusStripView({ items }: { items: readonly ModuleStatusItem11[] }) {
  const renderItem = (item: ModuleStatusItem11) => {
    const isActiveRfid = item.state === 'active';
    const isOffline = !item.online || item.state === 'fault';
    const slashBg = isActiveRfid
      ? 'linear-gradient(180deg, #7CFFF5 0%, #3AF0E2 100%)'
      : item.online
        ? 'linear-gradient(180deg, #BEF47E 0%, #A8FD2D 100%)'
        : 'linear-gradient(180deg, #FF5A56 0%, #EA3B36 100%)';
    const glow = isActiveRfid
      ? '0 0 8px rgba(82,255,240,0.72)'
      : item.online ? '0 0 8px rgba(168,253,45,0.56)' : '0 0 8px rgba(234,59,54,0.62)';
    return (
      <div key={item.key} className="flex items-center gap-[8px]" data-module-item={item.key} data-module-state={item.state}>
        <span className={`inline-block h-[16px] w-[5px] shrink-0 rounded-[0.5px] ${isOffline ? 'animate-pulse' : ''}`} style={{ background: slashBg, transform: 'skewX(-20deg)', boxShadow: glow }} />
        <span className="text-[16px] font-medium leading-none tracking-[0.01em] whitespace-nowrap" style={{ color: isActiveRfid ? '#D8FFF9' : '#F2F6FA', textShadow: '0 1px 2.5px rgba(0,0,0,0.92)' }}>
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
}

export function BottomLeftStatusPanel({
  robot, snapshot, isSpectator, attachedRobotId = null, notices = [], robotNotices = [],
  outOfCombatSeconds = 0, bufferEnergyJ, superCapCapacityJ = DEFAULT_SUPERCAP_CAPACITY_J,
  moduleLinks, onOpenLoginPanel, hudScale = 1,
}: BottomLeftStatusPanelProps) {
  const spectatorMode = isSpectator ?? !robot;
  const isBlue = robot ? robot.team === 'blue' : false;
  const factionHex = isBlue ? '#199EEE' : '#F03C32';
  const factionGlow = isBlue ? 'rgba(25,158,238,0.48)' : 'rgba(240,60,50,0.50)';

  const hpMax = Math.max(1, robot?.maxHp ?? 200);
  const hpVal = Math.max(0, Math.min(hpMax, robot?.hp ?? 0));
  const hpRatio = hpVal / hpMax;
  const powerLimit = Math.max(1, robot?.chassisPowerLimitWatts || 45);
  const powerVal = Math.max(0, robot?.chassisPowerWatts || 0);
  const isOverPower = powerVal > powerLimit + 0.05;

  const resolvedBufferJ =
    bufferEnergyJ !== undefined
      ? Math.max(0, Math.min(CHASSIS_BUFFER_CAPACITY_J, bufferEnergyJ))
      : robot
        ? Math.max(0, Math.min(CHASSIS_BUFFER_CAPACITY_J, CHASSIS_BUFFER_CAPACITY_J * (robot.chassisCutSeconds > 0 ? 0 : isOverPower ? Math.max(0.15, 1 - (powerVal - powerLimit) / Math.max(20, powerLimit)) : 1)))
        : CHASSIS_BUFFER_CAPACITY_J;
  const bufferRatio = resolvedBufferJ / CHASSIS_BUFFER_CAPACITY_J;
  const bufferColor = bufferRatio <= 0.2 ? '#FF4545' : bufferRatio <= 0.5 ? '#FFEE45' : '#DBF8F4';

  const superCapRatio = Math.max(0, Math.min(1, robot?.superCapEnergyRatio ?? 1));
  const superCapJ = Math.round(superCapRatio * Math.max(1, superCapCapacityJ));
  const superCapDischarging = isOverPower && superCapRatio > 0.02;
  const activeCutSec = Math.max(0, robot?.chassisCutSeconds ?? 0, robot?.overpowerRemainingSeconds ?? 0);

  const statusMeta = robot ? computeRobotUnitStatus(robot, outOfCombatSeconds) : { text: '已脱战', color: '#00F68C' };
  const showLevel = Boolean(robot && snapshot.arenaId === 'rmuc2027_7v7' && robotSupportsLevel(robot.robotId));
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
        <div className="flex flex-col gap-[9px]">
          <OfficialBattleLogBox tabChars={['系', '统']} entries={notices} testAttr="data-sys-ticker" />
          <OfficialBattleLogBox tabChars={['机', '器', '人']} entries={robotNotices} testAttr="data-bot-ticker" neutralOnly />
        </div>

        {spectatorMode ? (
          <div className="pointer-events-auto inline-flex w-fit items-center gap-3 rounded-[4px] border border-[#00DBFF]/45 bg-[#0C131E]/84 px-4 py-2 backdrop-blur-[6px] shadow-[0_6px_20px_rgba(0,0,0,0.45)]" data-spectator-login-prompt>
            <span className="h-2.5 w-2.5 rounded-full bg-[#00DBFF] shadow-[0_0_8px_rgba(0,219,255,0.85)]" />
            <span className="text-[14px] font-semibold text-[#E8F3FC]">
              {attachedRobotId ? `观战跟随 · #${attachedRobotId}` : '观众视角 · 自由导播'}
            </span>
            <span className="h-3.5 w-px bg-[#364B63]" />
            <button type="button" onClick={onOpenLoginPanel} className="inline-flex items-center gap-1.5 rounded-[3px] border border-[#00DBFF]/70 bg-[#0E3142]/90 px-2.5 py-0.5 text-[13px] font-semibold text-[#9AF2FF] hover:bg-[#14475E] hover:text-white transition cursor-pointer">
              <kbd className="font-mono text-[12px] font-bold text-white">[P]</kbd>
              <span>登录战车</span>
            </button>
          </div>
        ) : robot ? (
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
                <OfficialCombatStateBadge text={statusMeta.text} color={statusMeta.color} />
              </div>

              <div className="absolute left-[-3px] top-[14px] z-[3]">
                <OfficialMyRobotBadgeSvg unitNumber={String(getRobotNumber(robot.robotId))} roleLabel={getRobotRoleLabel(robot.robotId)} factionColor={factionHex} expRatio={expInfo?.ratio ?? 0} level={robot.level} showLevel={showLevel} />
              </div>

              <div className="absolute left-[108px] top-[97px] z-[2] flex w-[320px] flex-col">
                {activeCutSec > 0.02 && (
                  <div className="relative my-[1px] h-[21px] w-full overflow-hidden animate-pulse" style={{ background: 'rgba(84,23,34,0.83)', clipPath: computeSlantedPolygon(7) }} role="alert" data-overpower-strip>
                    <div className="h-full bg-[#E53636] transition-[width] duration-75" style={{ width: `${Math.min(100, (activeCutSec / 5) * 100).toFixed(1)}%` }} />
                    <span className="absolute inset-0 flex items-center justify-center font-mono text-[12.5px] font-bold text-white drop-shadow">底盘断电保护 · 超限断电 {activeCutSec.toFixed(1)}s</span>
                  </div>
                )}

                <div className="grid grid-cols-[1fr_76px] items-center">
                  <div className="flex h-[21px] items-center">
                    <div className="h-[11px] w-full overflow-hidden" style={{ background: 'rgba(25,58,66,0.78)', clipPath: computeSlantedPolygon(6) }}>
                      <div className="h-full transition-[width] duration-100" style={{ width: `${(bufferRatio * 100).toFixed(1)}%`, background: bufferColor }} />
                    </div>
                  </div>
                  <div className="ml-[7px] font-mono text-[15.5px] font-bold leading-none whitespace-nowrap" style={{ color: isOverPower ? '#FF4545' : '#E2FFF9', textShadow: '1px 1.1px 2px rgba(5,8,15,0.88)' }}>
                    {Math.round(powerVal)} W
                  </div>
                  <div className="flex h-[21px] items-center">
                    <div className={`h-[11px] w-full overflow-hidden ${superCapDischarging ? 'animate-pulse' : ''}`} style={{ background: 'rgba(23,44,50,0.76)', clipPath: computeSlantedPolygon(6), boxShadow: superCapDischarging ? '0 0 8px rgba(72,229,170,0.75)' : undefined }}>
                      <div className="h-full transition-[width] duration-100" style={{ width: `${(superCapRatio * 100).toFixed(1)}%`, background: superCapDischarging ? '#7CFFE0' : '#48E5AA' }} />
                    </div>
                  </div>
                  <div className="ml-[7px] font-mono text-[15.5px] font-bold leading-none whitespace-nowrap" style={{ color: '#82F7C5', textShadow: '1px 1.1px 2px rgba(5,8,15,0.88)' }}>
                    {superCapJ} J
                  </div>
                </div>

                <div className="flex h-[25px] items-center gap-[14px]">
                  {showLevel && expInfo && <span className="text-[14px] font-bold leading-none whitespace-nowrap text-[#FFDB87]" style={{ textShadow: '1px 1.1px 2px rgba(5,8,15,0.90)' }}>{expInfo.label}</span>}
                  <span className="text-[14px] font-semibold leading-none whitespace-nowrap text-[#C2E6FA]" style={{ textShadow: '1px 1.1px 2px rgba(5,8,15,0.90)' }}>
                    底盘功率上限 {Math.round(powerLimit)} W
                  </span>
                </div>
              </div>
            </div>
            <OfficialModuleStatusStripView items={moduleItems} />
          </div>
        ) : null}
      </div>
    </>
  );
}
