import { isLandscapeFallback } from '@/app/PhoneViewport';
import { computeVirtualViewportTransform, HUD_VIRTUAL_HEIGHT, HUD_VIRTUAL_WIDTH } from '../hudUtils';

export interface ReticlePaintState {
  canvas: HTMLCanvasElement;
  cssW: number;
  cssH: number;
  dpr: number;
  /** Null when a projection/industrial overlay can intersect the moving reticle. */
  telemetryKey: string | null;
  showOuterArcs: boolean;
}

/**
 * Heat can change on every HUD update while the surrounding telemetry stays fixed.
 * Clear and clip in physical pixels, then restore the same virtual HUD transform for
 * drawing. A fractional clip edge would blend the translucent hairlines repeatedly.
 */
export function beginReticlePaint(
  ctx: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  previous: ReticlePaintState | null,
  telemetryKey: string | null,
  showOuterArcs: boolean,
) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cached = previous?.canvas === canvas && previous.dpr === dpr ? previous : null;
  const fallback = isLandscapeFallback();
  const cssW = cached?.cssW ?? (canvas.clientWidth || (fallback ? window.innerHeight : window.innerWidth));
  const cssH = cached?.cssH ?? (canvas.clientHeight || (fallback ? window.innerWidth : window.innerHeight));
  const targetW = Math.max(1, Math.round(cssW * dpr));
  const targetH = Math.max(1, Math.round(cssH * dpr));
  const resized = canvas.width !== targetW || canvas.height !== targetH;
  if (resized) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  const { scale, offsetX, offsetY } = computeVirtualViewportTransform(cssW, cssH);
  const full = resized || !cached || cached.showOuterArcs !== showOuterArcs ||
    cached.telemetryKey === null || telemetryKey === null;
  const paintTelemetry = full || cached.telemetryKey !== telemetryKey;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (full) {
    ctx.clearRect(0, 0, targetW, targetH);
  } else {
    const cx = (offsetX + HUD_VIRTUAL_WIDTH * scale / 2) * dpr;
    const cy = (offsetY + HUD_VIRTUAL_HEIGHT * scale / 2) * dpr;
    const unit = scale * dpr;
    const region = (left: number, top: number, right: number, bottom: number) => {
      const x = Math.floor(cx + left * unit) - 2;
      const y = Math.floor(cy + top * unit) - 2;
      const w = Math.ceil(cx + right * unit) + 2 - x;
      const h = Math.ceil(cy + bottom * unit) + 2 - y;
      ctx.clearRect(x, y, w, h);
      ctx.rect(x, y, w, h);
    };
    ctx.beginPath();
    // Includes the 90 px recovery ring and the lock label below it.
    region(-110, -100, 110, 132);
    // Cover both the four- and five-row box and the adjacent translucent arc.
    if (showOuterArcs && paintTelemetry) region(360, -88, 530, 88);
    ctx.clip();
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.save();
  ctx.translate(offsetX, offsetY);
  ctx.scale(scale, scale);
  return { canvas, cssW, cssH, dpr, telemetryKey, showOuterArcs, paintTelemetry };
}
