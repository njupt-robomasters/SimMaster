import type { MatchSnapshot } from '@/contracts';
import {
  CAPTURE_BANNER_COLORS,
  clamp,
  type FortressBannerState,
  type TerritoryBannerState,
} from './capture/captureProgress';
import type { ControlZoneCardState } from './capture/controlZones';
import { useCaptureBanners } from './capture/useCaptureBanners';

export {
  BANNER_INTERPOLATION_LIMIT_SECONDS,
  FORTRESS_ACTIVE_INTERPOLATION_LIMIT_SECONDS,
  CAPTURE_BANNER_COLORS,
  computeOutpostProgress,
  evaluateTerritoryBanner,
  evaluateFortressBanner,
  type TerritoryBannerMode,
  type TerritoryBannerState,
  type FortressBannerMode,
  type FortressBannerState,
} from './capture/captureProgress';
export { evaluateControlZoneCards, type ControlZoneCardState } from './capture/controlZones';

export interface UnderGoldCaptureBannersProps {
  snapshot: MatchSnapshot;
  /** Focused robot ID (`null`, `undefined`, or `0` for Spectator). */
  focusRobotId?: number | null;
  /** Continuous HUD uniform scale (`clamp(min(w/1920, h/1080), 0.5, 2.0)`). */
  hudScale?: number;
  /** Whether to display the 3V3 ControlZoneStrip 3-card row under the Gold bar (default `true`). */
  showControlZones?: boolean;
  /** Whether the top scoreboard is collapsed (shifts banners neatly below top chrome). */
  topBarCollapsed?: boolean;
  /** Optional deterministic elapsed time (seconds) since snapshot for tests/previews. */
  elapsedSecondsOverride?: number;
  /** When true, renders inline as a normal flex child inside ArenaHudRoot's unified under-gold stack. */
  embeddedInStack?: boolean;
}

function ChamferProgressBanner({
  banner,
  dataAttr,
}: {
  banner: TerritoryBannerState | FortressBannerState;
  dataAttr: 'territory' | 'fortress';
}) {
  const { text, value, maximum, accentColor, barColor, borderColor, mode } = banner;
  const pct = clamp((value / maximum) * 100, 0, 100);
  const dataProps =
    dataAttr === 'territory'
      ? { 'data-territory-banner': 'true' }
      : { 'data-fortress-banner': 'true' };

  return (
    <div
      className="pointer-events-none flex min-w-[260px] flex-col gap-[5px] px-4 py-2 shadow-xl"
      style={{
        background: CAPTURE_BANNER_COLORS.surface,
        border: `1px solid ${borderColor}`,
        borderLeft: `3px solid ${accentColor}`,
        clipPath:
          'polygon(8px 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%, 0 8px)',
      }}
      role="status"
      data-banner-mode={mode}
      data-progress-value={value.toFixed(2)}
      data-progress-max={String(maximum)}
      data-accent-color={accentColor}
      data-bar-color={barColor}
      {...dataProps}
    >
      <div
        className="whitespace-nowrap text-center text-[14px] font-semibold leading-tight"
        style={{
          color: CAPTURE_BANNER_COLORS.labelText,
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        {text}
      </div>
      <div
        className="h-[4px] w-full overflow-hidden rounded-full"
        style={{ background: CAPTURE_BANNER_COLORS.track }}
      >
        <div
          className="h-full"
          style={{
            width: `${pct.toFixed(1)}%`,
            background:
              barColor === CAPTURE_BANNER_COLORS.blue
                ? CAPTURE_BANNER_COLORS.blueBarGradient
                : barColor,
          }}
        />
      </div>
    </div>
  );
}

function ControlZoneCard({ card }: { card: ControlZoneCardState }) {
  const pct = clamp((card.progressSeconds / card.maximum) * 100, 0, 100);
  const cardBackground =
    card.team === 'red'
      ? card.owner
        ? CAPTURE_BANNER_COLORS.redOwnedSurface
        : CAPTURE_BANNER_COLORS.redCapturingSurface
      : card.team === 'blue'
        ? card.owner
          ? CAPTURE_BANNER_COLORS.blueOwnedSurface
          : CAPTURE_BANNER_COLORS.blueCapturingSurface
        : CAPTURE_BANNER_COLORS.cardSurface;
  const barBackground =
    card.team === 'red'
      ? CAPTURE_BANNER_COLORS.redBarGradient
      : card.team === 'blue'
        ? CAPTURE_BANNER_COLORS.blueBarGradient
        : card.color;
  return (
    <div
      className="flex h-[34px] flex-col justify-between rounded-[3px] px-[5px] py-[2px]"
      style={{
        background: cardBackground,
        border: `1px solid ${card.borderColor}`,
      }}
      data-control-zone-card={card.id}
      data-zone-contested={card.contested ? 'true' : 'false'}
      data-border-color={card.borderColor}
      data-bar-color={card.color}
      data-progress-value={card.progressSeconds.toFixed(2)}
    >
      <div className="flex items-center justify-between gap-1 text-[11.5px] leading-none">
        <span className="truncate font-medium text-white">{card.title}</span>
        <span className="shrink-0 font-bold" style={{ color: card.color }}>
          {card.statusText}
        </span>
      </div>
      <div className="flex items-center gap-1.5">
        <div
          className="h-[4px] flex-1 overflow-hidden rounded-full"
          style={{ background: CAPTURE_BANNER_COLORS.cardTrack }}
        >
          <div
            className="h-full"
            style={{
              width: `${pct.toFixed(1)}%`,
              background: barBackground,
            }}
          />
        </div>
        <span
          className="shrink-0 font-mono text-[10px] leading-none text-white"
          style={{ fontVariantNumeric: 'tabular-nums' }}
        >
          {card.timeText}
        </span>
      </div>
    </div>
  );
}

/**
 * Legacy SimMaster Under-Gold Capture Progress Banners (`MatchBanners.cs` + `ControlZoneStrip.cs`).
 * Renders Outpost 5s capture/retreat/contested/recovery, Enemy Fortress 10s capture + 3s amber hold,
 * and RMUL 3V3 ControlZoneStrip 3-card row directly beneath the top Gold/Control bar.
 */
export function UnderGoldCaptureBanners({
  snapshot,
  focusRobotId = null,
  hudScale = 1,
  showControlZones = true,
  topBarCollapsed = false,
  elapsedSecondsOverride,
  embeddedInStack = false,
}: UnderGoldCaptureBannersProps) {
  const { territory, fortress, zoneCards } = useCaptureBanners(
    snapshot,
    focusRobotId,
    showControlZones,
    elapsedSecondsOverride,
  );
  if (!territory && !fortress && zoneCards.length === 0) {
    return null;
  }

  // Row 2 Center Well (7V7 Control y=96..130 + Full-Size Gold y=135..181) ends at y=181px;
  // baseTopPx=188 leaves a clean +7px margin below Gold when rendered standalone.
  const baseTopPx = topBarCollapsed ? 52 : 188;

  const content = (
    <>
      {zoneCards.length > 0 && (
        <div
          className="pointer-events-none grid w-[522px] grid-cols-3 gap-1"
          data-under-gold-control-zones
        >
          {zoneCards.map((card) => <ControlZoneCard key={card.id} card={card} />)}
        </div>
      )}
      {territory && <ChamferProgressBanner banner={territory} dataAttr="territory" />}
      {fortress && <ChamferProgressBanner banner={fortress} dataAttr="fortress" />}
    </>
  );

  if (embeddedInStack) {
    return (
      <div
        className="pointer-events-none flex flex-col items-center gap-[6px]"
        data-under-gold-capture-banners
      >
        {content}
      </div>
    );
  }

  return (
    <div
      className="pointer-events-none fixed left-1/2 z-[25] flex flex-col items-center gap-[6px]"
      style={{
        top: Math.round(baseTopPx * hudScale),
        transform: `translateX(-50%) scale(${hudScale})`,
        transformOrigin: 'top center',
      }}
      data-under-gold-capture-banners
    >
      {content}
    </div>
  );
}
