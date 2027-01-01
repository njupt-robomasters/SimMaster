export interface DualSegmentPercents {
  appPct: number;
  totalPct: number;
  showDivider: boolean;
}

/**
 * Pure clamping helper matching native `DualSegmentUsageBar.cs` math.
 */
export function computeDualSegmentPercents(
  appRatio: number,
  totalRatio: number
): DualSegmentPercents {
  const safeApp = Number.isFinite(appRatio) ? Math.max(0, Math.min(1, appRatio)) : 0;
  const safeTotalRaw = Number.isFinite(totalRatio) ? Math.max(0, Math.min(1, totalRatio)) : 0;
  const safeTotal = Math.max(safeApp, safeTotalRaw);
  return {
    appPct: safeApp * 100,
    totalPct: safeTotal * 100,
    showDivider: safeApp > 0.002 && safeApp < 0.985 && safeTotal > safeApp + 0.005,
  };
}

export interface DualSegmentUsageBarProps {
  appRatio: number;
  totalRatio: number;
  appColor?: string;
  systemColor?: string;
  trackColor?: string;
  borderColor?: string;
  height?: number;
  label?: string;
  readout?: string;
  className?: string;
}

/**
 * Exact 1:1 port of native `DualSegmentUsageBar.cs`:
 * Background segment shows System/Budget total, foreground highlight shows App usage with crisp white seam.
 */
export function DualSegmentUsageBar({
  appRatio,
  totalRatio,
  appColor = '#00D4FF',
  systemColor = '#3D5878',
  trackColor = '#0E1725',
  borderColor = '#263A54',
  height = 9,
  label,
  readout,
  className = '',
}: DualSegmentUsageBarProps) {
  const { appPct, totalPct, showDivider } = computeDualSegmentPercents(appRatio, totalRatio);

  return (
    <div className={`space-y-1 ${className}`}>
      {(label || readout) && (
        <div className="flex items-center justify-between gap-2 text-[11.5px]">
          <span className="font-semibold text-[#DCE8F5]">{label}</span>
          <span className="font-mono text-[11px] text-[#B8CCE0]">{readout}</span>
        </div>
      )}
      <div
        className="relative w-full overflow-hidden rounded-[3px]"
        style={{
          height,
          backgroundColor: trackColor,
          border: `1px solid ${borderColor}`,
        }}
        role="progressbar"
        aria-valuenow={Math.round(appPct)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        {totalPct > 0.2 && (
          <div
            className="absolute inset-y-0 left-0 rounded-[2px] transition-all duration-150"
            style={{ width: `${totalPct}%`, backgroundColor: systemColor }}
          />
        )}
        {appPct > 0.2 && (
          <div
            className="absolute inset-y-0 left-0 rounded-[2px] transition-all duration-150"
            style={{ width: `${appPct}%`, backgroundColor: appColor }}
          />
        )}
        {showDivider && (
          <div
            aria-hidden
            className="absolute inset-y-0 w-px bg-white/85"
            style={{ left: `${appPct}%` }}
          />
        )}
      </div>
    </div>
  );
}
