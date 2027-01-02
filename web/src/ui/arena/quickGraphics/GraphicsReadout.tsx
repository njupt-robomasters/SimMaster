import type { RenderStats } from '@/contracts';
import { createLanguageTranslator, useI18n, type LanguagePreference } from '@/i18n';
import { useAppStore } from '@/store';
import { getFpsStatusColor } from '../arenaTheme';

export interface GraphicsLoadTelemetry {
  kind: 'gpu' | 'estimated';
  label: string;
  percent: number;
}

/**
 * Strict 3-tier render load resolver (zero fabricated percentages):
 * 1. Real native GPU utilization (`0..100`) -> `GPU XX%`
 * 2. Real measured per-frame render duration divided by real frame interval -> `负载 XX%`
 * 3. Neither measurable -> `null` (display FPS only, no raw `ms` or fake `%`)
 */
export function resolveGraphicsLoadTelemetry(
  stats: Pick<RenderStats, 'fps' | 'frameTimeMs' | 'gpuUtilizationPct' | 'renderWorkMs'>,
  language: LanguagePreference = 'zh-CN',
): GraphicsLoadTelemetry | null {
  if (
    typeof stats.gpuUtilizationPct === 'number' &&
    Number.isFinite(stats.gpuUtilizationPct) &&
    stats.gpuUtilizationPct >= 0
  ) {
    const pct = Math.min(100, Math.max(0, Math.round(stats.gpuUtilizationPct)));
    return { kind: 'gpu', label: `GPU ${pct}%`, percent: pct };
  }

  const renderWorkMs = stats.renderWorkMs;
  if (typeof renderWorkMs !== 'number' || !Number.isFinite(renderWorkMs) || renderWorkMs <= 0) {
    return null;
  }

  const frameIntervalMs =
    typeof stats.frameTimeMs === 'number' &&
    Number.isFinite(stats.frameTimeMs) &&
    stats.frameTimeMs > 0
      ? stats.frameTimeMs
      : typeof stats.fps === 'number' && Number.isFinite(stats.fps) && stats.fps > 0.5
        ? 1000 / stats.fps
        : 0;

  if (frameIntervalMs <= 0) {
    return null;
  }

  const pct = Math.min(100, Math.max(0, Math.round((renderWorkMs / frameIntervalMs) * 100)));
  const t = createLanguageTranslator(language);
  return { kind: 'estimated', label: t('web.graphics.loadPct', pct), percent: pct };
}

/** Subscribe only to visible values, keeping per-frame updates out of the preset controls. */
export function GraphicsReadout({ stats, maxFps }: { stats?: RenderStats; maxFps: number }) {
  const { language } = useI18n();
  const roundedFps = useAppStore((s) => {
    const { fps } = stats ?? s.renderStats;
    return Number.isFinite(fps) && fps > 0.5 ? Math.round(fps) : 0;
  });
  const loadLabel = useAppStore((s) => resolveGraphicsLoadTelemetry(stats ?? s.renderStats, language)?.label ?? null);
  const hasLiveFps = roundedFps > 0;
  if (!hasLiveFps && loadLabel === null) return null;

  return (
    <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[3px] bg-[#101C2B]/80 border border-[#344C68] font-mono text-[10.5px] sm-tabular">
      {hasLiveFps && (
        <span className="font-bold" style={{ color: getFpsStatusColor(roundedFps, maxFps) }} data-quick-graphics-fps>
          {roundedFps} FPS
        </span>
      )}
      {hasLiveFps && loadLabel !== null && <span className="text-[#58708C]">·</span>}
      {loadLabel !== null && (
        <span className="font-semibold text-[#7CE6FC]" data-quick-graphics-load>
          {loadLabel}
        </span>
      )}
    </div>
  );
}
