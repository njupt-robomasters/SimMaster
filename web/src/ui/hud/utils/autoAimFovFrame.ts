import { createLanguageTranslator } from '@/i18n';
import {
  computeAutoAimProjection,
  normalizeAutoAimFovDeg,
  type AutoAimProjection,
} from '@/sim/autoaim/AutoAimProjection';

/**
 * Exact 1:1 visual tokens ported from native `SimMaster.Shell/Views/MainWindow.axaml`
 * (`AutoAimPreview` & `AimPreviewCaption`) and `MainWindow.AimPreview.cs`.
 */
export const AUTO_AIM_FOV_FRAME_STYLE = {
  /** Native `#0C69E0FA` translucent cyan sensor field tint. */
  fillStyle: 'rgba(105, 224, 250, 0.047)',
  /** Native `#917CE6FC` 1px crisp outer rectangle border. */
  borderStrokeStyle: 'rgba(124, 230, 252, 0.569)',
  borderThicknessPx: 1,
  /** Native `#E29DEFFF` 18×18px, 3px-thick corner L-brackets. */
  bracketStrokeStyle: 'rgba(157, 239, 255, 0.886)',
  bracketLengthPx: 18,
  bracketThicknessPx: 3,
  /** Native `#CF091B2D` rounded caption pill above the FOV box. */
  captionFillStyle: 'rgba(9, 27, 45, 0.812)',
  captionTextColor: '#ADF2FF',
  captionCornerRadiusPx: 3,
  captionPadXPx: 8,
  captionPadYPx: 3,
  captionHeightPx: 22,
  captionOffsetAboveBoxPx: 30,
  captionMinTopPx: 6,
  captionFontZh: '600 12px "Microsoft YaHei UI", "PingFang SC", "Segoe UI", sans-serif',
  captionFontEn: '600 12px "Segoe UI", "Inter", system-ui, sans-serif',
} as const;

export interface AutoAimFovFrameGeometry {
  projection: AutoAimProjection;
  autoAimFovDeg: number;
  cameraVerticalFovDeg: number;
  viewportWidth: number;
  viewportHeight: number;
  boxX: number;
  boxY: number;
  boxW: number;
  boxH: number;
  bracketLen: number;
  captionTopY: number;
  widthPct: number;
  heightPct: number;
  formattedDegrees: string;
}

/** Formats degrees cleanly matching native `CultureInfo.InvariantCulture` (e.g. `45`, `45.5`). */
export function formatAutoAimFovDegrees(fovDeg: number): string {
  const normalized = normalizeAutoAimFovDeg(fovDeg);
  const rounded = Math.round(normalized * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * Computes exact viewport CSS-pixel geometry matching `MainWindow.AimPreview.cs`:
 * - `boxW = viewportWidth * projection.widthRatio`
 * - `boxH = viewportHeight * projection.heightRatio`
 * - `captionTopY = Math.max(6, (viewportHeight - boxH) * 0.5 - 30)`
 */
export function computeAutoAimFovFrameGeometry(
  viewportWidth: number,
  viewportHeight: number,
  autoAimFovDeg: number,
  cameraVerticalFovDeg: number,
): AutoAimFovFrameGeometry {
  const safeW = Math.max(1, Number.isFinite(viewportWidth) ? viewportWidth : 1280);
  const safeH = Math.max(1, Number.isFinite(viewportHeight) ? viewportHeight : 720);
  const normalizedFov = normalizeAutoAimFovDeg(autoAimFovDeg);
  const safeCamV =
    Number.isFinite(cameraVerticalFovDeg) && cameraVerticalFovDeg > 1 && cameraVerticalFovDeg < 175
      ? cameraVerticalFovDeg
      : 68.0;

  const projection = computeAutoAimProjection(normalizedFov, safeCamV, safeW / safeH);
  const boxW = safeW * projection.widthRatio;
  const boxH = safeH * projection.heightRatio;
  const boxX = (safeW - boxW) * 0.5;
  const boxY = (safeH - boxH) * 0.5;
  const bracketLen = Math.min(AUTO_AIM_FOV_FRAME_STYLE.bracketLengthPx, boxW * 0.5, boxH * 0.5);
  const captionTopY = Math.max(
    AUTO_AIM_FOV_FRAME_STYLE.captionMinTopPx,
    boxY - AUTO_AIM_FOV_FRAME_STYLE.captionOffsetAboveBoxPx,
  );

  return {
    projection,
    autoAimFovDeg: normalizedFov,
    cameraVerticalFovDeg: safeCamV,
    viewportWidth: safeW,
    viewportHeight: safeH,
    boxX,
    boxY,
    boxW,
    boxH,
    bracketLen,
    captionTopY,
    widthPct: Math.round(projection.widthRatio * 100),
    heightPct: Math.round(projection.heightRatio * 100),
    formattedDegrees: formatAutoAimFovDegrees(normalizedFov),
  };
}

/**
 * Formats the top caption label matching native `MainWindow.AimPreview.cs:75`:
 * - zh-CN: `自瞄视场角 45° · 35% × 46%`
 * - en-US: `Auto-aim FOV 45° · 35% × 46%`
 */
export function formatAutoAimFovFrameLabel(
  geometry: Pick<AutoAimFovFrameGeometry, 'formattedDegrees' | 'widthPct' | 'heightPct'>,
  isEn: boolean,
): string {
  const t = createLanguageTranslator(isEn ? 'en-US' : 'zh-CN');
  const prefix = t('web.reticle.autoAimFov');
  return `${prefix} ${geometry.formattedDegrees}° · ${geometry.widthPct}% × ${geometry.heightPct}%`;
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, w * 0.5, h * 0.5));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

export interface DrawAutoAimFovFrameParams {
  viewportWidth: number;
  viewportHeight: number;
  autoAimFovDeg: number;
  cameraVerticalFovDeg: number;
  isEn?: boolean;
}

/**
 * Draws native SimMaster's clean viewport-centered Auto-Aim FOV boundary frame and
 * top coverage caption in raw CSS viewport pixel coordinates (matching the 3D projection
 * across any viewport aspect ratio).
 */
export function drawAutoAimFovFrame(
  ctx: CanvasRenderingContext2D,
  params: DrawAutoAimFovFrameParams,
): AutoAimFovFrameGeometry {
  const geom = computeAutoAimFovFrameGeometry(
    params.viewportWidth,
    params.viewportHeight,
    params.autoAimFovDeg,
    params.cameraVerticalFovDeg,
  );
  const { boxX, boxY, boxW, boxH, bracketLen, captionTopY } = geom;
  const s = AUTO_AIM_FOV_FRAME_STYLE;

  ctx.save();

  // 1. Translucent cyan fill (#0C69E0FA)
  ctx.fillStyle = s.fillStyle;
  ctx.fillRect(boxX, boxY, boxW, boxH);

  // 2. Crisp 1px outer frame (#917CE6FC)
  if (boxW >= 2 && boxH >= 2) {
    ctx.strokeStyle = s.borderStrokeStyle;
    ctx.lineWidth = s.borderThicknessPx;
    ctx.strokeRect(boxX + 0.5, boxY + 0.5, boxW - 1, boxH - 1);
  }

  // 3. Four 18×18px, 3px-thick corner L-brackets (#E29DEFFF) inset flush inside the box edges
  if (bracketLen > 0.5) {
    const t = s.bracketThicknessPx;
    const halfT = t * 0.5;
    const left = boxX + halfT;
    const right = boxX + boxW - halfT;
    const top = boxY + halfT;
    const bottom = boxY + boxH - halfT;
    const arm = Math.max(0, bracketLen - halfT);

    ctx.strokeStyle = s.bracketStrokeStyle;
    ctx.lineWidth = t;
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'miter';
    ctx.beginPath();
    // Top-left
    ctx.moveTo(left, top + arm);
    ctx.lineTo(left, top);
    ctx.lineTo(left + arm, top);
    // Top-right
    ctx.moveTo(right - arm, top);
    ctx.lineTo(right, top);
    ctx.lineTo(right, top + arm);
    // Bottom-left
    ctx.moveTo(left, bottom - arm);
    ctx.lineTo(left, bottom);
    ctx.lineTo(left + arm, bottom);
    // Bottom-right
    ctx.moveTo(right - arm, bottom);
    ctx.lineTo(right, bottom);
    ctx.lineTo(right, bottom - arm);
    ctx.stroke();
  }

  // 4. Centered top caption pill (#CF091B2D bg, #ADF2FF semi-bold 12px text)
  const label = formatAutoAimFovFrameLabel(geom, Boolean(params.isEn));
  ctx.font = params.isEn ? s.captionFontEn : s.captionFontZh;
  const textWidth = ctx.measureText(label).width;
  const pillW = Math.ceil(textWidth) + s.captionPadXPx * 2;
  const pillH = s.captionHeightPx;
  const pillX = (geom.viewportWidth - pillW) * 0.5;
  const pillY = captionTopY;

  drawRoundedRectPath(ctx, pillX, pillY, pillW, pillH, s.captionCornerRadiusPx);
  ctx.fillStyle = s.captionFillStyle;
  ctx.fill();

  ctx.fillStyle = s.captionTextColor;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, geom.viewportWidth * 0.5, pillY + pillH * 0.5 + 0.5);

  ctx.restore();
  return geom;
}

export type AutoAimFovControlKind = 'slider' | 'text';

const FOV_ARIA_LABEL_RE = /自瞄视场|auto[\s-]*aim[\s-]*fov/i;

/**
 * Detects whether a DOM event target belongs to the QuickSimPopover Auto-Aim FOV slider
 * or its numeric text input (inside `[data-sim-card="aim"]` or matching aria-label).
 */
export function resolveAutoAimFovControlInput(
  target: EventTarget | null,
): { element: HTMLInputElement; kind: AutoAimFovControlKind } | null {
  if (!target || typeof (target as HTMLElement).tagName !== 'string') return null;
  const el = target as HTMLInputElement;
  if (el.tagName !== 'INPUT') return null;

  const inputType = (el.type || '').toLowerCase();
  const kind: AutoAimFovControlKind | null =
    inputType === 'range'
      ? 'slider'
      : inputType === 'text' || inputType === 'number'
        ? 'text'
        : null;
  if (!kind) return null;

  const inAimCard = typeof el.closest === 'function' && el.closest('[data-sim-card="aim"]') !== null;
  const ariaLabel = el.getAttribute('aria-label') ?? '';
  if (!inAimCard && !FOV_ARIA_LABEL_RE.test(ariaLabel)) {
    return null;
  }
  return { element: el, kind };
}

/** Parses user-typed FOV input text (supporting decimal comma like native `MainWindow.AimPreview.cs`). */
export function parseAutoAimFovInputValue(raw: string): number | null {
  const cleaned = raw.trim().replace(',', '.');
  if (!cleaned) return null;
  const parsed = Number.parseFloat(cleaned);
  if (!Number.isFinite(parsed)) return null;
  return normalizeAutoAimFovDeg(parsed);
}

export const AUTO_AIM_FOV_SLIDER_PREVIEW_KEYS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);
