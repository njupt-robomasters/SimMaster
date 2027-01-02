import { createLanguageTranslator } from '@/i18n';
import { HUD_VIRTUAL_HEIGHT, HUD_VIRTUAL_WIDTH } from '../hudUtils';
import { drawTelemetry } from './drawTelemetry';
import { RETICLE_OUTER_ARC_RX, RETICLE_OUTER_ARC_RY } from './reticleGeometry';
import {
  RETICLE_HEAT_HOT_COLOR,
  type HeatRingVisualState,
  type ReticleFireLock,
  type ReticleTelemetryDisplay,
} from './reticleState';

const cx = HUD_VIRTUAL_WIDTH * 0.5;
const cy = HUD_VIRTUAL_HEIGHT * 0.5;
const innerR = 76;

function drawArc(
  ctx: CanvasRenderingContext2D,
  rx: number,
  ry: number,
  startDeg: number,
  endDeg: number,
) {
  const startRad = (startDeg * Math.PI) / 180;
  const endRad = (endDeg * Math.PI) / 180;
  ctx.beginPath();
  ctx.ellipse(cx, cy, rx, ry, 0, startRad, endRad, false);
  ctx.stroke();
}

export function drawIndustrialFrame(ctx: CanvasRenderingContext2D) {
  const fw = 840;
  const fh = 520;
  const lx = cx - fw * 0.5;
  const ly = cy - fh * 0.5;
  const tick = 32;
  ctx.fillStyle = 'rgba(105, 224, 250, 0.045)';
  ctx.fillRect(lx, ly, fw, fh);
  ctx.strokeStyle = 'rgba(124, 230, 252, 0.57)';
  ctx.lineWidth = 1.2;
  ctx.strokeRect(lx, ly, fw, fh);

  ctx.strokeStyle = 'rgba(157, 239, 255, 0.90)';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(lx, ly + tick);
  ctx.lineTo(lx, ly);
  ctx.lineTo(lx + tick, ly);
  ctx.moveTo(lx + fw - tick, ly);
  ctx.lineTo(lx + fw, ly);
  ctx.lineTo(lx + fw, ly + tick);
  ctx.moveTo(lx, ly + fh - tick);
  ctx.lineTo(lx, ly + fh);
  ctx.lineTo(lx + tick, ly + fh);
  ctx.moveTo(lx + fw - tick, ly + fh);
  ctx.lineTo(lx + fw, ly + fh);
  ctx.lineTo(lx + fw, ly + fh - tick);
  ctx.stroke();
}

export function drawOuterArcs(
  ctx: CanvasRenderingContext2D,
  paintTelemetry: boolean,
  telemetry: ReticleTelemetryDisplay,
) {
  const radiusY = RETICLE_OUTER_ARC_RY;
  const radiusX = RETICLE_OUTER_ARC_RX;
  ctx.lineCap = 'butt';
  ctx.strokeStyle = 'rgba(189, 189, 189, 0.28)';
  ctx.lineWidth = 2;
  if (paintTelemetry) {
    drawArc(ctx, radiusX, radiusY, -42.5, 42.5);
    drawArc(ctx, radiusX, radiusY, 137.5, 222.5);
  }

  // Crisp subtle left & right horizontal crosshair hairlines terminating cleanly at the outer arc
  ctx.strokeStyle = 'rgba(208, 220, 232, 0.24)';
  ctx.lineWidth = 1.1;
  ctx.beginPath();
  ctx.moveTo(cx - radiusX, cy);
  ctx.lineTo(cx - (innerR + 6), cy);
  ctx.moveTo(cx + (innerR + 6), cy);
  ctx.lineTo(cx + radiusX, cy);
  ctx.stroke();
  if (paintTelemetry) drawTelemetry(ctx, cx, cy, telemetry);
}

function drawCrosshair(ctx: CanvasRenderingContext2D, locked: boolean) {
  // Crisp FPV crosshair (8..22px + 2px center dot matching HeatReticleControl.cs)
  const crossCol = locked ? '#FF5258' : 'rgba(255, 255, 255, 0.90)';
  const drawCross = (x1: number, y1: number, x2: number, y2: number) => {
    ctx.strokeStyle = 'rgba(10, 16, 22, 0.16)';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();

    ctx.strokeStyle = crossCol;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  };
  drawCross(cx - 22, cy, cx - 8, cy);
  drawCross(cx + 8, cy, cx + 22, cy);
  drawCross(cx, cy - 22, cx, cy - 8);
  drawCross(cx, cy + 8, cx, cy + 22);
  ctx.fillStyle = crossCol;
  ctx.beginPath();
  ctx.arc(cx, cy, 2, 0, Math.PI * 2);
  ctx.fill();
}

function strokeRing(ctx: CanvasRenderingContext2D, radius: number, color: string, width: number) {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.stroke();
}

export function computeFireLockProgress(remainingSec: number, totalDurationSec?: number): number {
  if (!Number.isFinite(remainingSec) || remainingSec <= 0) return 0;
  // Permanent match-duration locks (> 20s) hold a solid full red ring.
  if (remainingSec > 20) return 1;
  const fallbackTotal = remainingSec > 2 ? 15 : 2;
  const total = Math.max(totalDurationSec && Number.isFinite(totalDurationSec) ? totalDurationSec : 0, fallbackTotal, remainingSec);
  return Math.max(0, Math.min(1, remainingSec / total));
}

function drawFireLock(ctx: CanvasRenderingContext2D, lock: ReticleFireLock, isEn = false) {
  const t = createLanguageTranslator(isEn ? 'en-US' : 'zh-CN');
  const fireLockRem = lock.tenths / 10;
  const lockRadius = innerR + 14;
  const progress = computeFireLockProgress(fireLockRem, lock.durationSeconds);
  strokeRing(ctx, lockRadius, 'rgba(18, 26, 36, 0.45)', 7.5);
  ctx.strokeStyle = RETICLE_HEAT_HOT_COLOR;
  ctx.lineWidth = 8;
  drawArc(ctx, lockRadius, lockRadius, -90, -90 + 360 * progress);

  ctx.font = '700 16px "Microsoft YaHei UI", "Segoe UI", sans-serif';
  ctx.fillStyle = '#FF5258';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillText(t('web.reticle.fireLocked', lock.seconds), cx, cy + innerR + 28);
}

export function drawHeatRing(
  ctx: CanvasRenderingContext2D,
  heat: HeatRingVisualState,
  lock: ReticleFireLock,
  nowMs: number,
  isEn = false,
) {
  // Full 360-degree barrel heat ring (r = 76)
  ctx.lineCap = 'butt';
  strokeRing(ctx, innerR, 'rgba(18, 26, 36, 0.40)', 7.5);
  strokeRing(ctx, innerR + 4, 'rgba(214, 228, 240, 0.27)', 1);
  strokeRing(ctx, innerR - 4, 'rgba(214, 228, 240, 0.16)', 0.9);

  if (heat.sweepRatio > 0.001) {
    const isHot = heat.tier === 'red';
    const isWarm = heat.tier === 'yellow';
    const pulse = heat.isHeatExceeded ? 0.65 + 0.35 * Math.sin(nowMs * 0.014) : 1;

    const glow = isHot
      ? `rgba(255, 59, 66, ${(0.38 * pulse).toFixed(3)})`
      : isWarm
        ? 'rgba(246, 212, 85, 0.30)'
        : 'rgba(200, 238, 250, 0.28)';
    const endDeg = -90 + 360 * heat.sweepRatio;

    ctx.strokeStyle = glow;
    ctx.lineWidth = isHot ? 12.5 : 11;
    drawArc(ctx, innerR, innerR, -90, endDeg);
    ctx.strokeStyle = heat.color;
    ctx.lineWidth = 8;
    drawArc(ctx, innerR, innerR, -90, endDeg);
  }

  // Permanent / timed fire-lock ring & red label MUST render independently of overheat banner.
  if (lock.locked) drawFireLock(ctx, lock, isEn);

  if (heat.isHeatExceeded) {
    const t = createLanguageTranslator(isEn ? 'en-US' : 'zh-CN');
    ctx.font = '700 15px "Microsoft YaHei UI", "Segoe UI", sans-serif';
    ctx.fillStyle = '#FF5258';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(t('web.reticle.overheat'), cx, cy);
  } else {
    drawCrosshair(ctx, lock.locked);
  }
}
