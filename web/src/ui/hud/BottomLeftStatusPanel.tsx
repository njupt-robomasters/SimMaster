import React, { useState } from 'react';
import type { MatchRobotSnapshot, MatchSnapshot } from '@/contracts';
import type {
  HudNoticeEntry,
  HudTelemetryLinks,
  ModuleStatusItem11,
  MouseInputDisplayState,
  OfficialBuffDisplayItem,
  OfficialBuffIconKind,
} from './hudTypes';
import {
  CHASSIS_BUFFER_CAPACITY_J,
  computeExpArcPath,
  computeExpProgress,
  computeModuleStatus11,
  computeRobotUnitStatus,
  computeSlantedPolygon,
  DEFAULT_SUPERCAP_CAPACITY_J,
  formatOfficialBuffItems,
  getRobotNumber,
  getRobotRoleLabel,
  robotSupportsLevel,
} from './hudUtils';

export interface BottomLeftStatusPanelProps {
  robot: MatchRobotSnapshot | undefined;
  snapshot: MatchSnapshot;
  notices?: readonly HudNoticeEntry[];
  robotNotices?: readonly HudNoticeEntry[];
  outOfCombatSeconds?: number;
  bufferEnergyJ?: number;
  superCapCapacityJ?: number;
  activeKeys?: ReadonlySet<string> | Readonly<Record<string, boolean>>;
  mouseInput?: MouseInputDisplayState;
  moduleLinks?: Partial<HudTelemetryLinks>;
  onQuickKeyAction?: (code: string) => void;
  hudScale?: number;
}

const BUFF_ICON_STYLE: Record<
  OfficialBuffIconKind,
  { color: string; path: string; stroked?: boolean }
> = {
  defense: {
    color: '#F4C461',
    path: 'M8 0 L15 2.5 V7 Q15 12.5 8 16 Q1 12.5 1 7 V2.5 Z M8 2.3 L13 4 V7 Q13 11 8 13.6 Q3 11 3 7 V4 Z',
  },
  invincible: {
    color: '#FFE27A',
    path: 'M8 0 L15 2.5 V7 Q15 12.5 8 16 Q1 12.5 1 7 V2.5 Z M8 2 L9.3 6 L13 7.3 L9.3 8.6 L8 13 L6.7 8.6 L3 7.3 L6.7 6 Z',
  },
  vulnerability: {
    color: '#EE7D75',
    path: 'M8 0 L15 2.5 V7 Q15 12.5 8 16 Q1 12.5 1 7 V2.5 Z M6.5 3 H9.5 L9 9 H7 Z M7 10.5 H9 V12.5 H7 Z',
  },
  healing: {
    color: '#A7E68A',
    path: 'M5.5 1 H10.5 V5.5 H15 V10.5 H10.5 V15 H5.5 V10.5 H1 V5.5 H5.5 Z',
  },
  cooling: {
    color: '#F4A261',
    path: 'M8 0 V16 M5 1.5 L8 4 L11 1.5 M5 14.5 L8 12 L11 14.5 M1 4 L15 12 M1 7 L4.5 6 L3.5 2.5 M15 9 L11.5 10 L12.5 13.5 M1 12 L15 4 M1 9 L4.5 10 L3.5 13.5 M15 7 L11.5 6 L12.5 2.5',
    stroked: true,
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

/** 1:1 Circular OfficialBuffStrip matching `OfficialBuffStrip.cs` & `04b` screenshot */
function OfficialBuffStripSvg({ items }: { items: readonly OfficialBuffDisplayItem[] }) {
  if (items.length === 0) return null;

  const ringR = 21;
  const circ = 2 * Math.PI * ringR;

  return (
    <div
      className="flex h-[48px] items-center gap-[8px]"
      title={items.map((i) => i.detail).join('\n')}
      data-official-buff-strip
    >
      {items.map((item) => {
        const style = BUFF_ICON_STYLE[item.icon];
        const frac = item.sustained
          ? 1
          : item.durationSeconds <= 0
            ? 0
            : Math.max(0, Math.min(1, item.remainingSeconds / item.durationSeconds));

        return (
          <svg
            key={item.id}
            width="46"
            height="48"
            viewBox="0 0 46 48"
            className="shrink-0 overflow-visible"
            aria-label={item.detail}
          >
            {/* Dark Circular Disc */}
            <circle
              cx="23"
              cy="24"
              r="18"
              fill="rgba(12, 19, 29, 0.86)"
              stroke="rgba(140, 160, 184, 0.40)"
              strokeWidth="1.1"
            />
            {/* Outer Track Ring */}
            <circle
              cx="23"
              cy="24"
              r={ringR}
              fill="none"
              stroke="rgba(122, 140, 160, 0.27)"
              strokeWidth="2.4"
            />
            {/* Radial Countdown Sweep Arc starting at 12 o'clock clockwise */}
            {frac > 0.005 && (
              <circle
                cx="23"
                cy="24"
                r={ringR}
                fill="none"
                stroke={style.color}
                strokeWidth="2.6"
                strokeLinecap="round"
                strokeDasharray={circ}
                strokeDashoffset={circ * (1 - frac)}
                transform="rotate(-90 23 24)"
              />
            )}
            {/* Centered 16x16 Vector Icon */}
            <g transform="translate(15, 10)">
              <path
                d={style.path}
                fill={style.stroked ? 'none' : style.color}
                fillRule="evenodd"
                stroke={style.stroked ? style.color : 'none'}
                strokeWidth={style.stroked ? 1.6 : 0}
                strokeLinejoin="round"
              />
            </g>
            {/* Bottom Value Label */}
            <text
              x="23"
              y="32.5"
              textAnchor="middle"
              dominantBaseline="central"
              fill="#FFFFFF"
              fontSize="10.2"
              fontWeight="700"
              fontFamily='"Microsoft YaHei UI", sans-serif'
            >
              {item.valueText}
            </text>
          </svg>
        );
      })}
    </div>
  );
}

/** 1:1 Seamless Metallic Silver/Steel Collar matching `OfficialRobotBarConnector.cs` (`140×116`) */
function OfficialRobotBarConnectorSvg() {
  return (
    <svg
      width="140"
      height="116"
      viewBox="0 0 140 116"
      className="pointer-events-none block"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="conn-upper-silver" x1="0.2" y1="0" x2="0.8" y2="1">
          <stop offset="0%" stopColor="#E6EBF0" />
          <stop offset="45%" stopColor="#B8C0CA" />
          <stop offset="100%" stopColor="#7B8490" />
        </linearGradient>
        <linearGradient id="conn-lower-steel" x1="0" y1="0" x2="0.4" y2="1">
          <stop offset="0%" stopColor="#5F6772" />
          <stop offset="58%" stopColor="#3E454F" />
          <stop offset="100%" stopColor="#2B3038" />
        </linearGradient>
      </defs>

      {/* Upper Silver Collar seamlessly joining portrait bezel to HP bar left slant */}
      <polygon points="82,46 118.5,46 104.5,80 74,80" fill="url(#conn-upper-silver)" />
      <line x1="92" y1="46.5" x2="118" y2="46.5" stroke="rgba(255,255,255,0.69)" strokeWidth="1" />
      <line x1="118.1" y1="46" x2="104.1" y2="80" stroke="rgba(24,28,34,0.67)" strokeWidth="1.3" />

      {/* Lower Charcoal-Steel Collar tightly hugging buffer energy bar */}
      <polygon points="64,80 104.5,80 98.5,94.5 58,94.5" fill="url(#conn-lower-steel)" />
      <line x1="104.2" y1="80" x2="98.2" y2="94.5" stroke="rgba(24,28,34,0.67)" strokeWidth="1.3" />
    </svg>
  );
}

/** 1:1 Circular Portrait Ring with Left Golden EXP Arc, Level Emblem & Unit Badge (`116×116`) */
function OfficialMyRobotBadgeSvg({
  unitNumber,
  roleLabel,
  factionColor,
  expRatio,
  level,
  showLevel,
}: {
  unitNumber: string;
  roleLabel: string;
  factionColor: string;
  expRatio: number;
  level: number;
  showLevel: boolean;
}) {
  const [portraitErr, setPortraitErr] = useState(false);

  const cx = 57.5;
  const cy = 55.5;
  const r = 47;
  const expR = r + 4.4;
  const expTrackPath = computeExpArcPath(cx, cy, expR, 1.0, 128, 112);
  const expFillPath = computeExpArcPath(cx, cy, expR, expRatio, 128, 112);

  const lvlX = cx - r * 0.68;
  const lvlY = cy - r * 0.68;
  const numX = cx - 2.0;
  const numY = cy + r - 6.0;

  return (
    <svg
      width="116"
      height="116"
      viewBox="0 0 116 116"
      className="pointer-events-none block overflow-visible"
      data-official-my-robot-badge
    >
      <defs>
        <radialGradient id="badge-shadow">
          <stop offset="0%" stopColor="#04070C" stopOpacity="0.69" />
          <stop offset="76%" stopColor="#05080E" stopOpacity="0.41" />
          <stop offset="100%" stopColor="#05080E" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="badge-bg">
          <stop offset="0%" stopColor="#2B303A" stopOpacity="0.96" />
          <stop offset="76%" stopColor="#141820" stopOpacity="0.98" />
          <stop offset="100%" stopColor="#090C11" stopOpacity="1" />
        </radialGradient>
        <linearGradient id="badge-bot-vignette" x1="0" y1="0.58" x2="0" y2="1">
          <stop offset="0%" stopColor="#090C12" stopOpacity="0" />
          <stop offset="72%" stopColor="#080B10" stopOpacity="0.77" />
          <stop offset="100%" stopColor="#06080D" stopOpacity="0.93" />
        </linearGradient>
        <clipPath id="badge-portrait-clip">
          <circle cx={cx} cy={cy} r={r - 1.5} />
        </clipPath>
      </defs>

      {/* Outer Drop Shadow */}
      <circle cx={cx} cy={cy} r={r + 9} fill="url(#badge-shadow)" />

      {/* Left-Side Golden EXP Arc (128 deg -> 240 deg) */}
      {showLevel && level < 10 && (
        <g>
          <path
            d={expTrackPath}
            fill="none"
            stroke="rgba(94, 106, 120, 0.34)"
            strokeWidth="4.2"
            strokeLinecap="round"
          />
          {expFillPath && (
            <>
              <path
                d={expFillPath}
                fill="none"
                stroke="rgba(246, 210, 46, 0.28)"
                strokeWidth="7.2"
                strokeLinecap="round"
              />
              <path
                d={expFillPath}
                fill="none"
                stroke="#F7D430"
                strokeWidth="4.4"
                strokeLinecap="round"
              />
            </>
          )}
        </g>
      )}

      {/* Portrait Circle Frame */}
      <circle
        cx={cx}
        cy={cy}
        r={r}
        fill="url(#badge-bg)"
        stroke={factionColor}
        strokeOpacity="0.57"
        strokeWidth="1.65"
      />

      {/* Clipped Robot Portrait + Bottom Vignette */}
      <g clipPath="url(#badge-portrait-clip)">
        {!portraitErr ? (
          <image
            href="./assets/images/icons/my_robot_portrait.png"
            x={cx - r * 0.96}
            y={cy - r * 0.96 - 1}
            width={r * 1.92}
            height={r * 1.92}
            preserveAspectRatio="xMidYMid slice"
            onError={() => setPortraitErr(true)}
          />
        ) : (
          <text
            x={cx}
            y={cy}
            textAnchor="middle"
            dominantBaseline="central"
            fill="#DCE8F5"
            fontSize="14"
            fontWeight="700"
          >
            {roleLabel}
          </text>
        )}
        <rect
          x={cx - r}
          y={cy + r * 0.16}
          width={r * 2}
          height={r * 0.88}
          fill="url(#badge-bot-vignette)"
        />
      </g>

      {/* Top-Left Level Emblem Circle (Number when showLevel, else Double-V Chevron) */}
      <circle cx={lvlX} cy={lvlY + 1.5} r="14.5" fill="rgba(5,7,11,0.44)" />
      <circle
        cx={lvlX}
        cy={lvlY}
        r="13"
        fill="rgba(17,19,24,0.97)"
        stroke="rgba(140,65,54,0.56)"
        strokeWidth="1.25"
      />
      {showLevel ? (
        <text
          x={lvlX}
          y={lvlY + 0.4}
          textAnchor="middle"
          dominantBaseline="central"
          fill="#FFE69A"
          fontSize="13.5"
          fontWeight="900"
          fontFamily='"Consolas", "Cascadia Mono", monospace'
        >
          {Math.max(1, Math.min(10, level))}
        </text>
      ) : (
        <g>
          <polyline
            points={`${lvlX - 5.2},${lvlY - 5.2} ${lvlX},${lvlY - 0.2} ${lvlX + 5.2},${lvlY - 5.2}`}
            fill="none"
            stroke="#FCE2CE"
            strokeWidth="2.15"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <polyline
            points={`${lvlX - 5.2},${lvlY + 0.4} ${lvlX},${lvlY + 5.4} ${lvlX + 5.2},${lvlY + 0.4}`}
            fill="none"
            stroke="#F26C2C"
            strokeWidth="2.15"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      )}

      {/* Bottom-Center Unit Number Disc with Faction Ring */}
      <circle cx={numX} cy={numY + 1.8} r="16" fill="rgba(5,7,11,0.53)" />
      <circle
        cx={numX}
        cy={numY}
        r="14.2"
        fill="rgba(10,13,18,0.99)"
        stroke={factionColor}
        strokeOpacity="0.88"
        strokeWidth="1.45"
      />
      <text
        x={numX}
        y={numY + 0.5}
        textAnchor="middle"
        dominantBaseline="central"
        fill="#FFFFFF"
        fontSize="17.5"
        fontWeight="900"
        fontFamily='"Consolas", "Cascadia Mono", monospace'
      >
        {unitNumber}
      </text>
    </svg>
  );
}

/** 1:1 OfficialCombatStateBadge (Glowing Diamond + Text) */
function OfficialCombatStateBadge({ text, color }: { text: string; color: string }) {
  return (
    <div className="ml-[14px] flex shrink-0 items-center gap-[7px]">
      <svg width="20" height="20" viewBox="0 0 20 20" className="shrink-0 overflow-visible">
        <polygon
          points="10,2.6 17.4,10 10,17.4 2.6,10"
          fill={color}
          fillOpacity="0.20"
          stroke={color}
          strokeOpacity="0.30"
          strokeWidth="3.2"
        />
        <polygon
          points="10,2.6 17.4,10 10,17.4 2.6,10"
          fill="none"
          stroke={color}
          strokeWidth="1.7"
        />
        <circle cx="10.4" cy="10" r="2.1" fill={color} />
      </svg>
      <span
        className="text-[15px] font-bold leading-none whitespace-nowrap"
        style={{
          color,
          textShadow: '0.8px 1.1px 2px rgba(5, 8, 14, 0.85)',
        }}
      >
        {text}
      </span>
    </div>
  );
}

/** 1:1 Exact 2-Row 11-Item Glowing `/` OfficialModuleStatusStrip */
function OfficialModuleStatusStripView({ items }: { items: readonly ModuleStatusItem11[] }) {
  const row0 = items.filter((i) => i.row === 0);
  const row1 = items.filter((i) => i.row === 1);

  const renderItem = (item: ModuleStatusItem11) => {
    const isActiveRfid = item.state === 'active';
    const isFault = item.state === 'fault';
    const slashColor = isActiveRfid
      ? '#4AF5E8'
      : item.online
        ? '#6AEF86'
        : '#F2555A';
    const glowShadow = isActiveRfid
      ? '0 0 6px rgba(74, 245, 232, 0.72)'
      : item.online
        ? '0 0 5px rgba(106, 239, 134, 0.56)'
        : '0 0 5px rgba(242, 85, 90, 0.54)';

    return (
      <div
        key={item.key}
        className={`flex items-center gap-[5px] ${isFault ? 'animate-pulse' : ''}`}
        data-module-item={item.key}
        data-module-state={item.state}
      >
        <span
          className="inline-block h-[12.5px] w-[3px] shrink-0 rounded-[0.5px]"
          style={{
            background: slashColor,
            transform: 'skewX(-22deg)',
            boxShadow: glowShadow,
          }}
        />
        <span
          className="text-[13px] font-medium leading-none tracking-[0.01em] whitespace-nowrap"
          style={{
            color: isActiveRfid ? '#D8FFF9' : item.online ? '#E8F0F8' : '#A9B9CC',
            textShadow: '0.6px 0.9px 2px rgba(4, 7, 13, 0.92)',
          }}
        >
          {item.label}
        </span>
      </div>
    );
  };

  return (
    <div
      className="flex w-[620px] flex-col gap-[7px] pl-[3px] pt-[1px]"
      data-official-module-status-strip
    >
      <div className="flex items-center gap-[16px]">{row0.map(renderItem)}</div>
      <div className="flex items-center gap-[16px]">{row1.map(renderItem)}</div>
    </div>
  );
}

function noticeToneColor(tone: HudNoticeEntry['tone']): string {
  switch (tone) {
    case 'success':
      return '#77F1AE';
    case 'warning':
      return '#FFDA65';
    case 'error':
      return '#FF808A';
    default:
      return '#F5F8FD';
  }
}

export function BottomLeftStatusPanel({
  robot,
  snapshot,
  notices = [],
  robotNotices = [],
  outOfCombatSeconds = 0,
  bufferEnergyJ,
  superCapCapacityJ = DEFAULT_SUPERCAP_CAPACITY_J,
  moduleLinks,
  hudScale = 1,
}: BottomLeftStatusPanelProps) {
  const isBlue = robot ? robot.team === 'blue' : false;
  const factionHex = isBlue ? '#18A6E8' : '#EE3026';
  const factionGlow = isBlue ? 'rgba(34, 184, 255, 0.45)' : 'rgba(255, 60, 46, 0.48)';

  const hpMax = Math.max(1, robot?.maxHp ?? 200);
  const hpVal = Math.max(0, Math.min(hpMax, robot?.hp ?? 0));
  const hpRatio = hpVal / hpMax;

  const powerLimit = Math.max(1, robot?.chassisPowerLimitWatts || 45);
  const powerVal = Math.max(0, robot?.chassisPowerWatts || 0);
  const isOverPower = powerVal > powerLimit + 0.05;

  // Chassis power buffer 0..60 J (estimated smoothly when explicit bufferEnergyJ not passed)
  const resolvedBufferJ =
    bufferEnergyJ !== undefined
      ? Math.max(0, Math.min(CHASSIS_BUFFER_CAPACITY_J, bufferEnergyJ))
      : robot
        ? Math.max(
            0,
            Math.min(
              CHASSIS_BUFFER_CAPACITY_J,
              CHASSIS_BUFFER_CAPACITY_J *
                (robot.chassisCutSeconds > 0
                  ? 0
                  : isOverPower
                    ? Math.max(0.15, 1 - (powerVal - powerLimit) / Math.max(20, powerLimit))
                    : 1),
            ),
          )
        : CHASSIS_BUFFER_CAPACITY_J;
  const bufferRatio = resolvedBufferJ / CHASSIS_BUFFER_CAPACITY_J;
  const bufferColor =
    bufferRatio <= 0.2 ? '#FF5454' : bufferRatio <= 0.5 ? '#FFDA61' : '#CAFCF8';

  const superCapRatio = Math.max(0, Math.min(1, robot?.superCapEnergyRatio ?? 1));
  const superCapJ = Math.round(superCapRatio * Math.max(1, superCapCapacityJ));
  const superCapDischarging = isOverPower && superCapRatio > 0.02;

  const chassisCutSec = Math.max(0, robot?.chassisCutSeconds ?? 0);
  const overpowerSec = Math.max(0, robot?.overpowerRemainingSeconds ?? 0);
  const activeCutSec = Math.max(chassisCutSec, overpowerSec);

  const statusMeta = robot
    ? computeRobotUnitStatus(robot, outOfCombatSeconds)
    : { text: '已脱战', color: '#1CE08A' };

  const showLevel = Boolean(
    robot && snapshot.arenaId === 'rmuc2027_7v7' && robotSupportsLevel(robot.robotId),
  );
  const expInfo = robot ? computeExpProgress(robot.level, robot.experience) : null;

  const buffItems = formatOfficialBuffItems(robot);
  const moduleItems = computeModuleStatus11(robot, snapshot, moduleLinks);

  const sysLines = notices.slice(-4);
  const botLines = robotNotices.slice(-3);

  return (
    <>
      {/* Bottom Dark Linear Scrim grounding LEDs & event feed (1:1 OfficialArenaHudView.axaml) */}
      <div
        className="pointer-events-none fixed inset-x-0 bottom-[36px] z-[16]"
        style={{
          height: Math.round(220 * hudScale),
          background:
            'linear-gradient(0deg, rgba(6,9,15,0.80) 0%, rgba(7,11,18,0.40) 45%, rgba(7,11,18,0) 100%)',
        }}
      />

      <div
        className="pointer-events-none fixed z-20 flex flex-col gap-[12px]"
        style={{
          left: Math.round(20 * hudScale),
          bottom: Math.max(42, Math.round(38 + 4 * hudScale)),
          transform: `scale(${hudScale})`,
          transformOrigin: 'bottom left',
        }}
        data-bottom-left-status-panel
      >
        {/* 1. Event Feed Boxes: SYS (456x88) & BOT (456x74) in deep obsidian glass */}
        <div className="flex w-[456px] flex-col gap-[5px]">
          {/* SYS Feed */}
          <div className="grid grid-cols-[26px_1fr]">
            <div
              className="flex flex-col items-center justify-center self-start rounded-[3px] px-[2px] py-[6px] text-[12px] font-semibold leading-[15.5px] text-[#CBD8E8] backdrop-blur-[2px]"
              style={{
                background: 'rgba(7, 11, 18, 0.68)',
                border: '1px solid rgba(148, 163, 184, 0.18)',
                boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.04)',
              }}
            >
              <span>系</span>
              <span>统</span>
            </div>
            <div
              className="ml-[3px] flex h-[88px] flex-col justify-start gap-[2px] overflow-hidden rounded-[3px] px-[10px] py-[6px] backdrop-blur-[2px]"
              style={{
                background: 'rgba(7, 11, 18, 0.56)',
                border: '1px solid rgba(148, 163, 184, 0.16)',
                boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.04)',
              }}
              data-sys-ticker
            >
              {sysLines.map((entry) => (
                <div
                  key={entry.id}
                  className="grid grid-cols-[64px_1fr] items-center leading-[18px]"
                  style={{
                    color: noticeToneColor(entry.tone),
                    textShadow: '0 1px 2px rgba(4, 7, 12, 0.85)',
                  }}
                >
                  <span className="font-mono text-[12px] opacity-80">{entry.timestamp24h}</span>
                  <span className="truncate text-[12.5px]">{entry.message}</span>
                </div>
              ))}
            </div>
          </div>

          {/* BOT Feed */}
          <div className="grid grid-cols-[26px_1fr]">
            <div
              className="flex flex-col items-center justify-center self-start rounded-[3px] px-[2px] py-[5px] text-[12px] font-semibold leading-[15px] text-[#C4D3E4] backdrop-blur-[2px]"
              style={{
                background: 'rgba(7, 11, 18, 0.68)',
                border: '1px solid rgba(148, 163, 184, 0.18)',
                boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.04)',
              }}
            >
              <span>机</span>
              <span>器</span>
              <span>人</span>
            </div>
            <div
              className="ml-[3px] flex h-[74px] flex-col justify-start gap-[2px] overflow-hidden rounded-[3px] px-[10px] py-[6px] backdrop-blur-[2px]"
              style={{
                background: 'rgba(7, 11, 18, 0.56)',
                border: '1px solid rgba(148, 163, 184, 0.16)',
                boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.04)',
              }}
              data-bot-ticker
            >
              {botLines.map((entry) => (
                <div
                  key={entry.id}
                  className="grid grid-cols-[64px_1fr] items-center leading-[18px]"
                  style={{
                    color: noticeToneColor(entry.tone),
                    textShadow: '0 1px 2px rgba(4, 7, 12, 0.85)',
                  }}
                >
                  <span className="font-mono text-[12px] opacity-80">{entry.timestamp24h}</span>
                  <span className="truncate text-[12.5px]">{entry.message}</span>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* 2. Official Player Robot Status Cluster (visible when logged into a robot) */}
        {robot && (
          <div className="flex w-[648px] flex-col gap-[8px]" data-my-robot-panel>
            {/* Upper Portrait + Metallic Connector + Buffs + HP + Energy Bars Stack */}
            <div className="relative min-h-[168px] w-[648px]">
              {/* Circular OfficialBuffStrip (Margin="114,4,0,0") */}
              {buffItems.length > 0 && (
                <div className="absolute left-[114px] top-[4px] z-[2]">
                  <OfficialBuffStripSvg items={buffItems} />
                </div>
              )}

              {/* Seamless Metallic Collar OfficialRobotBarConnector (Margin="0,14,0,0") */}
              <div className="absolute left-0 top-[14px] z-[1]">
                <OfficialRobotBarConnectorSvg />
              </div>

              {/* Slanted Glowing HP Bar + Combat State Badge (Margin="104,60,0,0") */}
              <div className="absolute left-[104px] top-[60px] z-[2] flex items-center">
                <div
                  className="relative h-[34px] w-[318px] overflow-hidden"
                  style={{
                    background: 'rgba(24, 28, 35, 0.61)',
                    clipPath: computeSlantedPolygon(14),
                    filter: `drop-shadow(0 0 8px ${factionGlow})`,
                  }}
                >
                  <div
                    className="h-full transition-[width] duration-100"
                    style={{
                      width: `${(hpRatio * 100).toFixed(2)}%`,
                      background: `linear-gradient(180deg, color-mix(in srgb, ${factionHex} 78%, white) 0%, ${factionHex} 45%, color-mix(in srgb, ${factionHex} 86%, black) 100%)`,
                    }}
                  />
                  <div
                    className="pointer-events-none absolute inset-0 flex items-center justify-center font-mono text-[19px] font-bold text-white"
                    style={{ textShadow: '1px 1.2px 2px rgba(5, 8, 15, 0.88)' }}
                  >
                    {hpVal} / {hpMax}
                  </div>
                </div>

                <OfficialCombatStateBadge text={statusMeta.text} color={statusMeta.color} />
              </div>

              {/* Circular Portrait Badge + Left EXP Arc + Level + Unit Number (Margin="-3,14,0,0") */}
              <div className="absolute left-[-3px] top-[14px] z-[3]">
                <OfficialMyRobotBadgeSvg
                  unitNumber={String(getRobotNumber(robot.robotId))}
                  roleLabel={getRobotRoleLabel(robot.robotId)}
                  factionColor={factionHex}
                  expRatio={expInfo?.ratio ?? 0}
                  level={robot.level}
                  showLevel={showLevel}
                />
              </div>

              {/* Overpower Strip + ChassisEnergyBars + EXP / Power Limit Caption (Margin="108,95,0,0", Width=314) */}
              <div className="absolute left-[108px] top-[95px] z-[2] flex w-[314px] flex-col">
                {/* 5-second Chassis Power Cut / Overpower Strip */}
                {activeCutSec > 0.02 && (
                  <div
                    className="relative my-[1px] h-[21px] w-full overflow-hidden animate-pulse"
                    style={{
                      background: 'rgba(84, 23, 34, 0.83)',
                      clipPath: computeSlantedPolygon(7),
                    }}
                    role="alert"
                    data-overpower-strip
                  >
                    <div
                      className="h-full bg-[#E53636] transition-[width] duration-75"
                      style={{ width: `${Math.min(100, (activeCutSec / 5) * 100).toFixed(1)}%` }}
                    />
                    <span className="absolute inset-0 flex items-center justify-center font-mono text-[12.5px] font-bold text-white drop-shadow">
                      底盘断电保护 · 超限断电 {activeCutSec.toFixed(1)}s
                    </span>
                  </div>
                )}

                {/* ChassisEnergyBars: Row 1 BufferBar (0-60J) + PowerW | Row 2 SuperCapBar + CapJ */}
                <div className="grid grid-cols-[1fr_74px] items-center">
                  {/* Row 1: BufferBar (0..60 J) */}
                  <div className="flex h-[22px] items-center">
                    <div
                      className="h-[12px] w-full overflow-hidden"
                      style={{
                        background: 'rgba(25, 58, 66, 0.78)',
                        clipPath: computeSlantedPolygon(6),
                      }}
                    >
                      <div
                        className="h-full transition-[width] duration-100"
                        style={{
                          width: `${(bufferRatio * 100).toFixed(1)}%`,
                          background: bufferColor,
                        }}
                      />
                    </div>
                  </div>
                  <div
                    className="ml-[7px] font-mono text-[16px] font-bold leading-none whitespace-nowrap"
                    style={{
                      color: isOverPower ? '#FF5454' : '#E2FFF9',
                      textShadow: '1px 1.1px 2px rgba(5, 8, 15, 0.88)',
                    }}
                  >
                    {Math.round(powerVal)} W
                  </div>

                  {/* Row 2: SuperCapBar (0..100% + J readout + discharge flash) */}
                  <div className="flex h-[22px] items-center">
                    <div
                      className={`h-[12px] w-full overflow-hidden ${superCapDischarging ? 'animate-pulse' : ''}`}
                      style={{
                        background: 'rgba(23, 44, 50, 0.76)',
                        clipPath: computeSlantedPolygon(6),
                        boxShadow: superCapDischarging
                          ? '0 0 8px rgba(72, 229, 170, 0.75)'
                          : undefined,
                      }}
                    >
                      <div
                        className="h-full transition-[width] duration-100"
                        style={{
                          width: `${(superCapRatio * 100).toFixed(1)}%`,
                          background: superCapDischarging ? '#7CFFE0' : '#48E5AA',
                        }}
                      />
                    </div>
                  </div>
                  <div
                    className="ml-[7px] font-mono text-[16px] font-bold leading-none whitespace-nowrap"
                    style={{
                      color: '#82F7C5',
                      textShadow: '1px 1.1px 2px rgba(5, 8, 15, 0.88)',
                    }}
                  >
                    {superCapJ} J
                  </div>
                </div>

                {/* EXP + Chassis Power Limit Caption Row */}
                <div className="flex h-[26px] items-center gap-[14px]">
                  {showLevel && expInfo && (
                    <span
                      className="text-[14.2px] font-bold leading-none whitespace-nowrap text-[#FFDB87]"
                      style={{ textShadow: '1px 1.1px 2px rgba(5, 8, 15, 0.90)' }}
                    >
                      {expInfo.label}
                    </span>
                  )}
                  <span
                    className="text-[14.2px] font-semibold leading-none whitespace-nowrap text-[#C2E6FA]"
                    style={{ textShadow: '1px 1.1px 2px rgba(5, 8, 15, 0.90)' }}
                  >
                    底盘功率上限 {Math.round(powerLimit)} W
                  </span>
                </div>
              </div>
            </div>

            {/* 3. EXACT 2-Row 11-Item Glowing "/" OfficialModuleStatusStrip */}
            <OfficialModuleStatusStripView items={moduleItems} />
          </div>
        )}
      </div>
    </>
  );
}
