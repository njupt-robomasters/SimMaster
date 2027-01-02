import { useI18n } from '@/i18n';
import type { ControlZoneDisplayItem } from './hudTypes';

export interface ControlZoneStripProps {
  zones: readonly ControlZoneDisplayItem[];
  /** Optional width in virtual 1920x1080 pixels (522px on TopScoreboard, 100% inside Minimap) */
  width?: number | string;
  /** Optional remaining capture/match seconds (e.g. 200s countdown in RMUL 3v3) */
  countdownSeconds?: number;
  /** Optional marker attribute when rendered inside the under-gold capture stack. */
  underGoldStack?: boolean;
  className?: string;
}

export const CONTROL_ZONE_COLORS = {
  red: '#FF4655',
  redDeep: '#E63946',
  redBarGradient: 'linear-gradient(90deg, #E63946 0%, #FF4655 100%)',
  redOwnedBg: 'linear-gradient(90deg, rgba(230, 57, 70, 0.32) 0%, rgba(16, 18, 28, 0.92) 100%)',
  redCapturingBg: 'linear-gradient(90deg, rgba(230, 57, 70, 0.18) 0%, rgba(12, 18, 28, 0.92) 100%)',
  blue: '#1FA4F5',
  blueBright: '#28B2FF',
  blueBarGradient: 'linear-gradient(90deg, #1FA4F5 0%, #28B2FF 100%)',
  blueOwnedBg: 'linear-gradient(90deg, rgba(31, 164, 245, 0.32) 0%, rgba(12, 20, 32, 0.92) 100%)',
  blueCapturingBg: 'linear-gradient(90deg, rgba(31, 164, 245, 0.18) 0%, rgba(12, 20, 32, 0.92) 100%)',
  neutral: '#B8C7DB',
  neutralBg: 'rgba(10, 24, 34, 0.90)',
  track: '#1A2736',
  contested: '#FFD376',
} as const;

/**
 * Single shared 1:1 port of `SimMaster.Shell.Controls.ControlZoneStrip` for RMUL 2027 3V3:
 * Displays [红方高地 | 中央控制区 | 蓝方高地] with live capture ownership, 0..5s progress bar,
 * and optional 200s countdown indicator. Reused by both `TopScoreboardBar` and `UnderGoldCaptureBanners`.
 */
export function ControlZoneStrip({
  zones,
  width,
  countdownSeconds,
  underGoldStack = false,
  className = '',
}: ControlZoneStripProps) {
  const { t } = useI18n();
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
      data-under-gold-control-zones={underGoldStack ? '' : undefined}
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
            team === 'red'
              ? CONTROL_ZONE_COLORS.red
              : team === 'blue'
                ? CONTROL_ZONE_COLORS.blue
                : CONTROL_ZONE_COLORS.neutral;
          const borderColor = z.contested ? CONTROL_ZONE_COLORS.contested : color;
          const cardBackground =
            team === 'red'
              ? z.owner
                ? CONTROL_ZONE_COLORS.redOwnedBg
                : CONTROL_ZONE_COLORS.redCapturingBg
              : team === 'blue'
                ? z.owner
                  ? CONTROL_ZONE_COLORS.blueOwnedBg
                  : CONTROL_ZONE_COLORS.blueCapturingBg
                : CONTROL_ZONE_COLORS.neutralBg;
          const barBackground =
            team === 'red'
              ? CONTROL_ZONE_COLORS.redBarGradient
              : team === 'blue'
                ? CONTROL_ZONE_COLORS.blueBarGradient
                : CONTROL_ZONE_COLORS.neutral;
          const pct = Math.max(
            0,
            Math.min(100, (z.progressSec / Math.max(0.1, z.maxProgressSec)) * 100),
          );
          const timeLabel =
            z.contested && z.owner
              ? t('web.zone3v3.contested')
              : `${z.progressSec.toFixed(1)}/${z.maxProgressSec}`;

          return (
            <div
              key={z.id}
              className="flex h-[34px] flex-col justify-between rounded-[3px] px-[5px] py-[2px]"
              style={{
                background: cardBackground,
                border: `1px solid ${borderColor}`,
              }}
              data-control-zone-id={z.id}
              data-control-zone-card={z.id}
              data-zone-contested={z.contested ? 'true' : 'false'}
              data-zone-color={color}
              data-bar-color={color}
              data-border-color={borderColor}
              data-progress-value={z.progressSec.toFixed(2)}
            >
              <div className="flex items-center justify-between gap-1 text-[11.5px] leading-none">
                <span className="truncate font-medium text-white">{z.title}</span>
                <span className="shrink-0 font-bold" style={{ color }}>
                  {z.statusText}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <div
                  className="h-[4px] flex-1 overflow-hidden rounded-full"
                  style={{ background: CONTROL_ZONE_COLORS.track }}
                >
                  <div
                    className="h-full transition-[width] duration-100"
                    style={{ width: `${pct.toFixed(1)}%`, background: barBackground }}
                  />
                </div>
                <span
                  className="shrink-0 font-mono text-[10px] leading-none text-white"
                  style={{ fontVariantNumeric: 'tabular-nums' }}
                >
                  {timeLabel}
                </span>
              </div>
            </div>
          );
        })}
      </div>

      {countdownSeconds !== undefined && Number.isFinite(countdownSeconds) && countdownSeconds >= 0 && (
        <div className="flex items-center justify-center gap-2 text-[10px] font-semibold text-slate-300">
          <span>{t('web.zone3v3.centerTimer')}</span>
          <span className="font-mono font-bold text-[#7CE6FC]">
            {Math.ceil(countdownSeconds)}s / 200s
          </span>
        </div>
      )}
    </div>
  );
}
