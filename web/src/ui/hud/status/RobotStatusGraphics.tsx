import robotPortrait from '@/assets/images/ui/my_robot_portrait.png';
import React, { useId, useState } from 'react';
import type { ModuleStatusItem11, OfficialBuffDisplayItem, OfficialBuffIconKind } from '../hudTypes';
import { computeExpArcPath } from '../hudUtils';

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

export function OfficialBuffStripSvg({ items }: { items: readonly OfficialBuffDisplayItem[] }) {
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

export const OfficialRobotBarConnectorSvg = React.memo(function OfficialRobotBarConnectorSvg() {
  const uid = useId();
  const upperId = `${uid}-conn-upper-silver`;
  const lowerId = `${uid}-conn-lower-steel`;
  return (
    <svg width="140" height="116" viewBox="0 0 140 116" className="pointer-events-none block" aria-hidden="true">
      <defs>
        <linearGradient id={upperId} x1="0.2" y1="0" x2="0.8" y2="1">
          <stop offset="0%" stopColor="#E6EBF0" /><stop offset="45%" stopColor="#B8C0CA" /><stop offset="100%" stopColor="#7B8490" />
        </linearGradient>
        <linearGradient id={lowerId} x1="0" y1="0" x2="0.4" y2="1">
          <stop offset="0%" stopColor="#5F6772" /><stop offset="58%" stopColor="#3E454F" /><stop offset="100%" stopColor="#2B3038" />
        </linearGradient>
      </defs>
      <polygon points="82,46 118.5,46 104.5,80 74,80" fill={`url(#${upperId})`} />
      <line x1="92" y1="46.5" x2="118" y2="46.5" stroke="rgba(255,255,255,0.69)" strokeWidth="1" />
      <line x1="118.1" y1="46" x2="104.1" y2="80" stroke="rgba(24,28,34,0.67)" strokeWidth="1.3" />
      <polygon points="64,80 104.5,80 98.5,94.5 58,94.5" fill={`url(#${lowerId})`} />
      <line x1="104.2" y1="80" x2="98.2" y2="94.5" stroke="rgba(24,28,34,0.67)" strokeWidth="1.3" />
    </svg>
  );
});

export const OfficialMyRobotBadgeSvg = React.memo(function OfficialMyRobotBadgeSvg({
  unitNumber, roleLabel, factionColor, expRatio, level, showLevel, showExperience, hideLevelBadge = false,
}: {
  unitNumber: string; roleLabel: string; factionColor: string; expRatio: number; level: number; showLevel: boolean; showExperience: boolean; hideLevelBadge?: boolean;
}) {
  const uid = useId();
  const shadowId = `${uid}-badge-shadow`;
  const bgId = `${uid}-badge-bg`;
  const vignetteId = `${uid}-badge-vignette`;
  const clipId = `${uid}-badge-clip`;
  const [portraitErr, setPortraitErr] = useState(false);
  const cx = 57.5, cy = 55.5, r = 47;
  const expTrack = computeExpArcPath(cx, cy, r + 4.4, 1.0, 128, 112);
  const expFill = computeExpArcPath(cx, cy, r + 4.4, expRatio, 128, 112);
  const lvlX = cx - r * 0.68, lvlY = cy - r * 0.68;
  const numX = cx - 2.0, numY = cy + r - 6.0;

  return (
    <svg width="116" height="116" viewBox="0 0 116 116" className="pointer-events-none block overflow-visible" data-official-my-robot-badge>
      <defs>
        <radialGradient id={shadowId}><stop offset="0%" stopColor="#04070C" stopOpacity="0.69" /><stop offset="76%" stopColor="#05080E" stopOpacity="0.41" /><stop offset="100%" stopColor="#05080E" stopOpacity="0" /></radialGradient>
        <radialGradient id={bgId}><stop offset="0%" stopColor="#2B303A" stopOpacity="0.96" /><stop offset="76%" stopColor="#141820" stopOpacity="0.98" /><stop offset="100%" stopColor="#090C11" stopOpacity="1" /></radialGradient>
        <linearGradient id={vignetteId} x1="0" y1="0.58" x2="0" y2="1"><stop offset="0%" stopColor="#090C12" stopOpacity="0" /><stop offset="72%" stopColor="#080B10" stopOpacity="0.77" /><stop offset="100%" stopColor="#06080D" stopOpacity="0.93" /></linearGradient>
        <clipPath id={clipId}><circle cx={cx} cy={cy} r={r - 1.5} /></clipPath>
      </defs>
      <circle cx={cx} cy={cy} r={r + 9} fill={`url(#${shadowId})`} />
      {showExperience && (
        <g>
          <path d={expTrack} fill="none" stroke="rgba(94,106,120,0.34)" strokeWidth="4.2" strokeLinecap="round" />
          {expFill && (<><path d={expFill} fill="none" stroke="rgba(246,210,46,0.28)" strokeWidth="7.2" strokeLinecap="round" /><path d={expFill} fill="none" stroke="#F7D430" strokeWidth="4.4" strokeLinecap="round" /></>)}
        </g>
      )}
      <circle cx={cx} cy={cy} r={r} fill={`url(#${bgId})`} stroke={factionColor} strokeOpacity="0.57" strokeWidth="1.65" />
      <g clipPath={`url(#${clipId})`}>
        {!portraitErr ? (
          <image href={robotPortrait} x={cx - r * 0.96} y={cy - r * 0.96 - 1} width={r * 1.92} height={r * 1.92} preserveAspectRatio="xMidYMid slice" onError={() => setPortraitErr(true)} />
        ) : (
          <text x={cx} y={cy} textAnchor="middle" dominantBaseline="central" fill="#DCE8F5" fontSize="14" fontWeight="700">{roleLabel}</text>
        )}
        <rect x={cx - r} y={cy + r * 0.16} width={r * 2} height={r * 0.88} fill={`url(#${vignetteId})`} />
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

export const OfficialCombatStateBadge = React.memo(function OfficialCombatStateBadge({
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

/**
 * Official 2-Row Borderless Module Status Strip (`Signallamp` spec):
 * ~20° bold `/` glowing slashes (`#BEF47E`/`#A8FD2D` steady green online; `#FFEE45` pulsing yellow warning;
 * `#EA3B36`/`#FF4545` pulsing red offline), crisp `16px` medium `#F2F6FA` text with drop shadow,
 * strictly green/red for RFID, explicitly labeling Row 1 Item 3 as `自定义客户端`.
 */
export const OfficialModuleStatusStripView = React.memo(function OfficialModuleStatusStripView({ items }: { items: readonly ModuleStatusItem11[] }) {
  const renderItem = (item: ModuleStatusItem11) => {
    const isWarning = item.state === 'warning';
    const isOffline = !isWarning && (!item.online || item.state === 'fault');
    const slashBg = isWarning
      ? 'linear-gradient(180deg, #FFF68A 0%, #FFEE45 100%)'
      : !isOffline
        ? 'linear-gradient(180deg, #BEF47E 0%, #A8FD2D 100%)'
        : 'linear-gradient(180deg, #FF5A56 0%, #EA3B36 100%)';
    const glow = isWarning
      ? '0 0 8px rgba(255,238,69,0.62)'
      : !isOffline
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
