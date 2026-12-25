import React from 'react';
import type { ControlZoneDisplayItem } from './hudTypes';

export interface ControlZoneStripProps {
  zones: readonly ControlZoneDisplayItem[];
  /** Optional width in virtual 1920x1080 pixels (522px on TopScoreboard, 100% inside Minimap) */
  width?: number | string;
  /** Optional remaining capture/match seconds (e.g. 200s countdown in RMUL 3v3) */
  countdownSeconds?: number;
  className?: string;
}

const COLOR_RED = '#FF8993';
const COLOR_BLUE = '#79CDFF';
const COLOR_NEUTRAL = '#B8C7DB';
const COLOR_CONTESTED = '#FFD376';

/**
 * 1:1 port of `SimMaster.Shell.Controls.ControlZoneStrip` for RMUL 2027 3V3:
 * Displays [红方高地 | 中央控制区 | 蓝方高地] with live capture ownership, 0..5s progress bar,
 * and optional 200s countdown indicator.
 */
export function ControlZoneStrip({
  zones,
  width,
  countdownSeconds,
  className = '',
}: ControlZoneStripProps) {
  if (!zones || zones.length === 0) return null;

  // Enforce canonical order: id 0 (Red High Ground), id 2 (Center Control Zone), id 1 (Blue High Ground)
  const ordered = [0, 2, 1]
    .map((id) => zones.find((z) => z.id === id))
    .filter((z): z is ControlZoneDisplayItem => z !== undefined);

  if (ordered.length === 0) return null;

  return (
    <div
      className={`pointer-events-none flex flex-col gap-1 ${className}`}
      style={{ width: width ?? '100%' }}
      data-control-zone-strip
    >
      <div className="grid grid-cols-3 gap-1">
        {ordered.map((z) => {
          const team =
            z.owner ??
            (z.redProgressSec > 0.001
              ? 'red'
              : z.blueProgressSec > 0.001
                ? 'blue'
                : null);
          const color =
            team === 'red' ? COLOR_RED : team === 'blue' ? COLOR_BLUE : COLOR_NEUTRAL;
          const borderColor = z.contested ? COLOR_CONTESTED : color;
          const pct = Math.max(
            0,
            Math.min(100, (z.progressSec / Math.max(0.1, z.maxProgressSec)) * 100),
          );
          const timeLabel =
            z.contested && z.owner
              ? '争夺中'
              : `${z.progressSec.toFixed(1)}/${z.maxProgressSec}`;

          return (
            <div
              key={z.id}
              className="flex h-[34px] flex-col justify-between rounded-[3px] px-[5px] py-[2px]"
              style={{
                background: 'rgba(10, 24, 34, 0.90)',
                border: `1px solid ${borderColor}`,
              }}
            >
              <div className="flex items-center justify-between gap-1 text-[11.5px] leading-none">
                <span className="truncate font-medium text-white">{z.title}</span>
                <span className="shrink-0 font-bold" style={{ color }}>
                  {z.statusText}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <div className="h-[4px] flex-1 overflow-hidden rounded-full bg-[#314455]">
                  <div
                    className="h-full transition-[width] duration-100"
                    style={{ width: `${pct.toFixed(1)}%`, background: color }}
                  />
                </div>
                <span className="shrink-0 font-mono text-[10px] leading-none text-white">
                  {timeLabel}
                </span>
              </div>
            </div>
          );
        })}
      </div>

      {countdownSeconds !== undefined && Number.isFinite(countdownSeconds) && countdownSeconds >= 0 && (
        <div className="flex items-center justify-center gap-2 text-[10px] font-semibold text-slate-300">
          <span>中心控制区计时</span>
          <span className="font-mono font-bold text-[#7CE6FC]">
            {Math.ceil(countdownSeconds)}s / 200s
          </span>
        </div>
      )}
    </div>
  );
}
