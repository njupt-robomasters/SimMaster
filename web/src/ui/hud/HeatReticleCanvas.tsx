import React, { useEffect, useRef } from 'react';
import type { MatchRobotSnapshot } from '@/contracts';
import type { AutoAimLockState, HitMarkerState } from './hudTypes';
import {
  computeVirtualViewportTransform,
  HUD_VIRTUAL_HEIGHT,
  HUD_VIRTUAL_WIDTH,
  RM_17MM_SPEED_LIMIT_MPS,
} from './hudUtils';

export interface HeatReticleCanvasProps {
  robot: MatchRobotSnapshot | undefined;
  muzzleSpeedMps: number;
  visible: boolean;
  showOuterArcs?: boolean;
  autoAimLock?: AutoAimLockState;
  hitMarker?: HitMarkerState | null;
  previewAimbotCamera?: boolean;
  aimbotExposureEv?: number;
  isMatchFinished?: boolean;
}

function drawArc(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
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

export function HeatReticleCanvas({
  robot,
  muzzleSpeedMps,
  visible,
  showOuterArcs = true,
  autoAimLock,
  hitMarker,
  previewAimbotCamera = false,
  aimbotExposureEv = -3.2,
  isMatchFinished = false,
}: HeatReticleCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!visible && !previewAimbotCamera) {
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }

    const renderFrame = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = canvas.clientWidth || window.innerWidth;
      const cssH = canvas.clientHeight || window.innerHeight;
      const targetW = Math.max(1, Math.round(cssW * dpr));
      const targetH = Math.max(1, Math.round(cssH * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);

      const { scale, offsetX, offsetY } = computeVirtualViewportTransform(cssW, cssH);
      ctx.save();
      ctx.translate(offsetX, offsetY);
      ctx.scale(scale, scale);

      const cx = HUD_VIRTUAL_WIDTH * 0.5;
      const cy = HUD_VIRTUAL_HEIGHT * 0.5;
      const innerR = 76;

      // Industrial low-exposure camera framing ticks when aimbot preview is active
      if (previewAimbotCamera) {
        const fw = 840;
        const fh = 520;
        const lx = cx - fw * 0.5;
        const ly = cy - fh * 0.5;
        const tick = 32;
        ctx.strokeStyle = 'rgba(0, 212, 255, 0.72)';
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        // Top-left
        ctx.moveTo(lx, ly + tick);
        ctx.lineTo(lx, ly);
        ctx.lineTo(lx + tick, ly);
        // Top-right
        ctx.moveTo(lx + fw - tick, ly);
        ctx.lineTo(lx + fw, ly);
        ctx.lineTo(lx + fw, ly + tick);
        // Bottom-left
        ctx.moveTo(lx, ly + fh - tick);
        ctx.lineTo(lx, ly + fh);
        ctx.lineTo(lx + tick, ly + fh);
        // Bottom-right
        ctx.moveTo(lx + fw - tick, ly + fh);
        ctx.lineTo(lx + fw, ly + fh);
        ctx.lineTo(lx + fw, ly + fh - tick);
        ctx.stroke();

        // Low-exposure badge above framing box
        const badgeText = `AIMBOT CAM · HIKVISION LOW-EXP · ${aimbotExposureEv >= 0 ? '+' : ''}${aimbotExposureEv.toFixed(1)} EV`;
        ctx.font = '700 18px "Consolas", "Cascadia Mono", monospace';
        const tw = ctx.measureText(badgeText).width + 32;
        ctx.fillStyle = 'rgba(7, 15, 26, 0.86)';
        ctx.fillRect(cx - tw * 0.5, ly - 44, tw, 30);
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.78)';
        ctx.lineWidth = 1.4;
        ctx.strokeRect(cx - tw * 0.5, ly - 44, tw, 30);
        ctx.fillStyle = '#7CE6FC';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(badgeText, cx, ly - 29);
      }

      if (visible) {
        // Outer arcs & right-flank telemetry box
        if (showOuterArcs) {
          const radiusY = 399;
          const radiusX = (radiusY * 976) / 992;
          ctx.strokeStyle = 'rgba(189, 189, 189, 0.28)';
          ctx.lineWidth = 2;
          drawArc(ctx, cx, cy, radiusX, radiusY, -42.5, 42.5);
          drawArc(ctx, cx, cy, radiusX, radiusY, 137.5, 222.5);

          // Telemetry box (Muzzle Speed & Signed Ammo Allowance)
          const boxW = 104;
          const boxH = 148;
          const boxX = cx + 436 - boxW * 0.5;
          const boxY = cy - boxH * 0.5;
          ctx.fillStyle = 'rgba(18, 24, 32, 0.74)';
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.3)';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.roundRect(boxX, boxY, boxW, boxH, 4);
          ctx.fill();
          ctx.stroke();

          const overspeed = muzzleSpeedMps > RM_17MM_SPEED_LIMIT_MPS + 0.001;
          const speedText = muzzleSpeedMps > 0 ? muzzleSpeedMps.toFixed(1) : '-';
          const ammoVal = isMatchFinished ? 0 : (robot?.ammoRemaining ?? 0);
          const ammoText = String(ammoVal);
          const ammoDebt = ammoVal < 0;

          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.font = '600 13px "Microsoft YaHei", "PingFang SC", sans-serif';
          ctx.fillStyle = '#D0DAE6';
          ctx.fillText('弹丸初速', boxX + boxW * 0.5, boxY + 14);

          ctx.font = '700 22px "Consolas", "Cascadia Mono", monospace';
          ctx.fillStyle = overspeed ? '#FF5258' : '#F5F8FC';
          ctx.fillText(speedText, boxX + boxW * 0.5, boxY + 38);

          ctx.font = '600 13px "Microsoft YaHei", "PingFang SC", sans-serif';
          ctx.fillStyle = ammoDebt ? '#FF808A' : '#D0DAE6';
          ctx.fillText(ammoDebt ? '欠弹量' : '允许发弹', boxX + boxW * 0.5, boxY + 78);

          ctx.font = '700 24px "Consolas", "Cascadia Mono", monospace';
          ctx.fillStyle = ammoVal > 0 ? '#FFFFFF' : '#FF4E50';
          ctx.fillText(ammoText, boxX + boxW * 0.5, boxY + 102);

          if (ammoDebt) {
            ctx.font = '700 11px "Microsoft YaHei", sans-serif';
            ctx.fillStyle = '#FF5258';
            ctx.fillText('下次补给扣除', boxX + boxW * 0.5, boxY + 130);
          }
        }

        // 360-degree barrel heat ring
        const heatLimit = Math.max(1, robot?.heatLimit ?? 100);
        const currentHeat = Math.max(0, robot?.currentHeat ?? 0);
        const heatRatio = Math.max(0, Math.min(1, currentHeat / heatLimit));
        const overheated = Boolean(
          !isMatchFinished && robot && (robot.isHeatLocked || currentHeat > heatLimit),
        );

        ctx.lineCap = 'butt';
        ctx.strokeStyle = 'rgba(18, 26, 36, 0.55)';
        ctx.lineWidth = 8;
        ctx.beginPath();
        ctx.arc(cx, cy, innerR, 0, Math.PI * 2);
        ctx.stroke();

        ctx.strokeStyle = 'rgba(214, 228, 240, 0.25)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(cx, cy, innerR + 4.5, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(cx, cy, innerR - 4.5, 0, Math.PI * 2);
        ctx.stroke();

        if (heatRatio > 0.002) {
          const isHot = overheated || heatRatio >= 0.75;
          const isWarm = heatRatio >= 0.5;
          const color = isHot ? '#F54248' : isWarm ? '#F6D455' : '#91F2D2';
          const glow = isHot
            ? 'rgba(255, 59, 66, 0.42)'
            : isWarm
              ? 'rgba(246, 212, 85, 0.35)'
              : 'rgba(145, 242, 210, 0.30)';
          const endDeg = -90 + 360 * heatRatio;
          ctx.strokeStyle = glow;
          ctx.lineWidth = 12.5;
          drawArc(ctx, cx, cy, innerR, innerR, -90, endDeg);
          ctx.strokeStyle = color;
          ctx.lineWidth = 8;
          drawArc(ctx, cx, cy, innerR, innerR, -90, endDeg);
        }

        // Fire-lock recovery ring
        const fireLockRem = Math.max(0, robot?.fireLockRemainingSeconds ?? 0);
        if (!isMatchFinished && fireLockRem > 0.05) {
          const lockRadius = innerR + 15;
          const progress = Math.max(0, Math.min(1, 1 - fireLockRem / 2.0));
          ctx.strokeStyle = 'rgba(18, 26, 36, 0.55)';
          ctx.lineWidth = 6;
          ctx.beginPath();
          ctx.arc(cx, cy, lockRadius, 0, Math.PI * 2);
          ctx.stroke();

          ctx.strokeStyle = '#FF5258';
          ctx.lineWidth = 6;
          drawArc(ctx, cx, cy, lockRadius, lockRadius, -90, -90 + 360 * progress);

          ctx.font = '700 17px "Microsoft YaHei", sans-serif';
          ctx.fillStyle = '#FF5258';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.fillText(`射速锁定 ${Math.ceil(fireLockRem)}s`, cx, cy + innerR + 30);
        }

        if (overheated) {
          ctx.font = '800 18px "Microsoft YaHei", sans-serif';
          ctx.fillStyle = '#FF5258';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('热量超限', cx, cy);
        } else {
          // Crosshair lines + center dot
          const lockedColor = fireLockRem > 0.05 ? '#FF5258' : 'rgba(255, 255, 255, 0.92)';
          const drawCross = (x1: number, y1: number, x2: number, y2: number) => {
            ctx.strokeStyle = 'rgba(10, 16, 22, 0.35)';
            ctx.lineWidth = 4.2;
            ctx.beginPath();
            ctx.moveTo(x1, y1);
            ctx.lineTo(x2, y2);
            ctx.stroke();
            ctx.strokeStyle = lockedColor;
            ctx.lineWidth = 2.2;
            ctx.beginPath();
            ctx.moveTo(x1, y1);
            ctx.lineTo(x2, y2);
            ctx.stroke();
          };
          drawCross(cx - 24, cy, cx - 8, cy);
          drawCross(cx + 8, cy, cx + 24, cy);
          drawCross(cx, cy - 24, cx, cy - 8);
          drawCross(cx, cy + 8, cx, cy + 24);
          ctx.fillStyle = lockedColor;
          ctx.beginPath();
          ctx.arc(cx, cy, 2.2, 0, Math.PI * 2);
          ctx.fill();
        }

        // Auto-aim Lock Bracket
        if (autoAimLock?.locked) {
          const ax = cx + (autoAimLock.offsetXNorm ?? 0) * HUD_VIRTUAL_WIDTH;
          const ay = cy + (autoAimLock.offsetYNorm ?? 0) * HUD_VIRTUAL_HEIGHT;
          const half = (autoAimLock.bracketSizePx ?? 64) * 0.5;
          const corner = 16;
          ctx.strokeStyle = '#39E2FF';
          ctx.lineWidth = 3;
          ctx.shadowColor = 'rgba(57, 226, 255, 0.65)';
          ctx.shadowBlur = 10;
          ctx.beginPath();
          // TL
          ctx.moveTo(ax - half, ay - half + corner);
          ctx.lineTo(ax - half, ay - half);
          ctx.lineTo(ax - half + corner, ay - half);
          // TR
          ctx.moveTo(ax + half - corner, ay - half);
          ctx.lineTo(ax + half, ay - half);
          ctx.lineTo(ax + half, ay - half + corner);
          // BL
          ctx.moveTo(ax - half, ay + half - corner);
          ctx.lineTo(ax - half, ay + half);
          ctx.lineTo(ax - half + corner, ay + half);
          // BR
          ctx.moveTo(ax + half - corner, ay + half);
          ctx.lineTo(ax + half, ay + half);
          ctx.lineTo(ax + half, ay + half - corner);
          ctx.stroke();
          ctx.shadowBlur = 0;

          const labelParts: string[] = ['LOCK'];
          if (autoAimLock.targetRobotId !== undefined) labelParts.push(`#${autoAimLock.targetRobotId}`);
          if (autoAimLock.distanceM !== undefined) labelParts.push(`${autoAimLock.distanceM.toFixed(1)}m`);
          ctx.font = '700 13px "Consolas", "Cascadia Mono", monospace';
          ctx.fillStyle = '#7CE6FC';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'bottom';
          ctx.fillText(labelParts.join(' '), ax, ay - half - 6);
        }

        // Hitmarker Flash & Incoming Damage Arc
        if (hitMarker) {
          const ageMs = performance.now() - hitMarker.timestampMs;
          const durationMs = hitMarker.isKill ? 420 : 280;
          if (ageMs >= 0 && ageMs < durationMs) {
            const alpha = Math.max(0, 1 - ageMs / durationMs);
            const spread = 10 + (1 - alpha) * 8;
            const len = hitMarker.isKill ? 18 : 13;
            ctx.strokeStyle = hitMarker.isKill
              ? `rgba(255, 78, 80, ${alpha.toFixed(3)})`
              : `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
            ctx.lineWidth = hitMarker.isKill ? 3.5 : 2.6;
            ctx.beginPath();
            for (const sx of [-1, 1]) {
              for (const sy of [-1, 1]) {
                ctx.moveTo(cx + sx * spread, cy + sy * spread);
                ctx.lineTo(cx + sx * (spread + len), cy + sy * (spread + len));
              }
            }
            ctx.stroke();

            if (hitMarker.relativeAngleRad !== undefined) {
              const arcDeg = (hitMarker.relativeAngleRad * 180) / Math.PI - 90;
              ctx.strokeStyle = `rgba(230, 57, 70, ${(alpha * 0.9).toFixed(3)})`;
              ctx.lineWidth = 7;
              drawArc(ctx, cx, cy, 136, 136, arcDeg - 22, arcDeg + 22);
            }

            rafRef.current = window.requestAnimationFrame(renderFrame);
          }
        }
      }

      ctx.restore();
    };

    renderFrame();
    const onResize = () => renderFrame();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [
    robot,
    muzzleSpeedMps,
    visible,
    showOuterArcs,
    autoAimLock,
    hitMarker,
    previewAimbotCamera,
    aimbotExposureEv,
    isMatchFinished,
  ]);

  if (!visible && !previewAimbotCamera) return null;

  return (
    <canvas
      ref={canvasRef}
      className="pointer-events-none fixed inset-0 z-10 h-full w-full"
      aria-hidden="true"
    />
  );
}
