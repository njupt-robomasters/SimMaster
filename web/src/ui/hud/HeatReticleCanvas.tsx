import React, { useEffect, useRef } from 'react';
import { exposureEvToMs, type MatchRobotSnapshot } from '@/contracts';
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
  aimbotExposureMs?: number;
  isMatchFinished?: boolean;
}

export interface ReticleTelemetryDisplay {
  speedLabel: '射击初速度';
  speedText: string;
  overspeed: boolean;
  ammoLabel: '允许发弹量';
  ammoValue: number;
  ammoText: string;
  ammoAlert: boolean;
  reserveText: string | null;
}

const RETICLE_LABEL_FONT =
  '500 13.5px "Microsoft YaHei UI", "PingFang SC", "Segoe UI", sans-serif';
const RETICLE_NUMERIC_FONT =
  '700 22px "DIN Alternate", "Bahnschrift", "Segoe UI", "Helvetica Neue", Arial, sans-serif';
const RETICLE_RESERVE_FONT =
  '700 18px "DIN Alternate", "Bahnschrift", "Segoe UI", "Helvetica Neue", Arial, sans-serif';

/** Formats official FPV right-flank muzzle velocity, allowed ammo & Fortress reserve ammo (+N). */
export function formatReticleTelemetry(
  robot: Pick<MatchRobotSnapshot, 'ammoRemaining' | 'ammoReserve'> | undefined,
  muzzleSpeedMps: number,
  isMatchFinished = false,
): ReticleTelemetryDisplay {
  const validSpeed = Number.isFinite(muzzleSpeedMps) && muzzleSpeedMps > 0;
  const overspeed = validSpeed && muzzleSpeedMps > RM_17MM_SPEED_LIMIT_MPS + 0.001;
  const speedText = validSpeed ? muzzleSpeedMps.toFixed(1) : '0.0';
  const ammoValue = isMatchFinished ? 0 : Math.trunc(robot?.ammoRemaining ?? 0);
  const reserveValue = isMatchFinished ? 0 : Math.max(0, Math.trunc(robot?.ammoReserve ?? 0));

  return {
    speedLabel: '射击初速度',
    speedText,
    overspeed,
    ammoLabel: '允许发弹量',
    ammoValue,
    ammoText: String(ammoValue),
    ammoAlert: ammoValue <= 0,
    reserveText: reserveValue > 0 ? `+${reserveValue}` : null,
  };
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

/**
 * 1:1 port of `SimMaster.DesignSystem.Controls.HeatReticleControl` (`06-native-arena-lab-flat.png`):
 * - Curved outer bracket arcs (976/992 aspect) + right-flank telemetry box (`射击初速度` & `允许发弹量`).
 * - Full 360° barrel heat gauge ring (`r = 76`, mint -> yellow -> red + overheat red pulse + centered `热量超限`).
 * - Fire-lock recovery outer ring (`r = 90`, `已超限，锁定 Xs`).
 * - Crisp FPV crosshair + Web Simple Auto-Aim lock diamond & corner brackets (target ID & distance).
 * - Low-exposure industrial aimbot camera framing overlay when previewing.
 */
export function HeatReticleCanvas({
  robot,
  muzzleSpeedMps,
  visible,
  showOuterArcs = true,
  autoAimLock,
  hitMarker,
  previewAimbotCamera = false,
  aimbotExposureEv = -3.0,
  aimbotExposureMs,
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
      const nowMs = performance.now();
      let needNextFrame = false;

      // Low-exposure industrial aimbot camera framing ticks
      if (previewAimbotCamera) {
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

        const resolvedExposureMs =
          aimbotExposureMs !== undefined && Number.isFinite(aimbotExposureMs)
            ? aimbotExposureMs
            : exposureEvToMs(aimbotExposureEv);
        const badgeText = `AIMBOT CAM · HIKVISION LOW-EXP · ${resolvedExposureMs.toFixed(1)} ms`;
        ctx.font = '700 16px "Consolas", "Cascadia Mono", monospace';
        const tw = ctx.measureText(badgeText).width + 28;
        ctx.fillStyle = 'rgba(9, 27, 45, 0.84)';
        ctx.fillRect(cx - tw * 0.5, ly - 40, tw, 28);
        ctx.strokeStyle = 'rgba(124, 230, 252, 0.72)';
        ctx.lineWidth = 1.2;
        ctx.strokeRect(cx - tw * 0.5, ly - 40, tw, 28);
        ctx.fillStyle = '#ADF2FF';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(badgeText, cx, ly - 26);
      }

      if (visible) {
        // Outer curved arcs, horizontal crosshair hairlines & official ultra-light right-flank telemetry cluster
        if (showOuterArcs) {
          const radiusY = 399;
          const radiusX = (radiusY * 976) / 992;
          ctx.strokeStyle = 'rgba(189, 189, 189, 0.28)';
          ctx.lineWidth = 2;
          drawArc(ctx, cx, cy, radiusX, radiusY, -42.5, 42.5);
          drawArc(ctx, cx, cy, radiusX, radiusY, 137.5, 222.5);

          // Crisp subtle left & right horizontal crosshair hairlines connecting heat ring <-> outer arc
          ctx.strokeStyle = 'rgba(208, 220, 232, 0.24)';
          ctx.lineWidth = 1.1;
          ctx.beginPath();
          ctx.moveTo(cx - radiusX, cy);
          ctx.lineTo(cx - (innerR + 6), cy);
          ctx.moveTo(cx + (innerR + 6), cy);
          ctx.lineTo(cx + radiusX, cy);
          ctx.stroke();

          const boxW = 99;
          const boxH = 164;
          const boxX = cx + 386;
          const boxY = cy - boxH * 0.5;
          const boxCx = boxX + boxW * 0.5;

          // Ultra-light translucent scrim matching 4K official look
          ctx.fillStyle = 'rgba(10, 14, 20, 0.22)';
          ctx.beginPath();
          ctx.roundRect(boxX, boxY, boxW, boxH, 4);
          ctx.fill();
          ctx.strokeStyle = 'rgba(210, 224, 238, 0.08)';
          ctx.lineWidth = 0.8;
          ctx.stroke();

          const telemetry = formatReticleTelemetry(robot, muzzleSpeedMps, isMatchFinished);

          ctx.save();
          ctx.shadowColor = 'rgba(0, 0, 0, 0.72)';
          ctx.shadowBlur = 3;
          ctx.shadowOffsetX = 0;
          ctx.shadowOffsetY = 1;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';

          ctx.font = RETICLE_LABEL_FONT;
          ctx.fillStyle = '#E4ECF5';
          ctx.fillText(telemetry.speedLabel, boxCx, cy - 55);

          ctx.font = RETICLE_NUMERIC_FONT;
          ctx.fillStyle = telemetry.overspeed ? '#FF4545' : '#F8FBFF';
          ctx.fillText(telemetry.speedText, boxCx, cy - 28);

          ctx.font = RETICLE_LABEL_FONT;
          ctx.fillStyle = '#E4ECF5';
          ctx.fillText(telemetry.ammoLabel, boxCx, cy - 1);

          ctx.font = RETICLE_NUMERIC_FONT;
          ctx.fillStyle = telemetry.ammoAlert ? '#FF4545' : '#FFFFFF';
          ctx.fillText(telemetry.ammoText, boxCx, cy + 26);

          if (telemetry.reserveText !== null) {
            ctx.font = RETICLE_RESERVE_FONT;
            ctx.fillStyle = '#5EE878';
            ctx.fillText(telemetry.reserveText, boxCx, cy + 55);
          }
          ctx.restore();
        }

        // Full 360-degree barrel heat ring (r = 76)
        const heatLimit = Math.max(1, robot?.heatLimit ?? 100);
        const currentHeat = Math.max(0, robot?.currentHeat ?? 0);
        const heatRatio = Math.max(0, Math.min(1, currentHeat / heatLimit));
        const overheated = Boolean(
          !isMatchFinished && robot && (robot.isHeatLocked || currentHeat > heatLimit),
        );

        ctx.lineCap = 'butt';
        ctx.strokeStyle = 'rgba(18, 26, 36, 0.40)';
        ctx.lineWidth = 7.5;
        ctx.beginPath();
        ctx.arc(cx, cy, innerR, 0, Math.PI * 2);
        ctx.stroke();

        ctx.strokeStyle = 'rgba(214, 228, 240, 0.27)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(cx, cy, innerR + 4.0, 0, Math.PI * 2);
        ctx.stroke();

        ctx.strokeStyle = 'rgba(214, 228, 240, 0.16)';
        ctx.lineWidth = 0.9;
        ctx.beginPath();
        ctx.arc(cx, cy, innerR - 4.0, 0, Math.PI * 2);
        ctx.stroke();

        if (heatRatio > 0.001 || overheated) {
          const isHot = overheated || heatRatio >= 0.75;
          const isWarm = heatRatio >= 0.5;
          const pulse = overheated ? 0.65 + 0.35 * Math.sin(nowMs * 0.014) : 1;
          if (overheated) needNextFrame = true;

          const color = isHot ? '#F54248' : isWarm ? '#F6D455' : '#91F2D2';
          const glow = isHot
            ? `rgba(255, 59, 66, ${(0.38 * pulse).toFixed(3)})`
            : isWarm
              ? 'rgba(246, 212, 85, 0.30)'
              : 'rgba(200, 238, 250, 0.28)';
          const sweepRatio = overheated ? 1 : heatRatio;
          const endDeg = -90 + 360 * sweepRatio;

          ctx.strokeStyle = glow;
          ctx.lineWidth = isHot ? 12.5 : 11;
          drawArc(ctx, cx, cy, innerR, innerR, -90, endDeg);
          ctx.strokeStyle = color;
          ctx.lineWidth = 8;
          drawArc(ctx, cx, cy, innerR, innerR, -90, endDeg);
        }

        // Fire-lock recovery ring (r = innerR + 14)
        const fireLockRem = Math.max(0, robot?.fireLockRemainingSeconds ?? 0);
        const locked = !isMatchFinished && fireLockRem > 0.05;
        if (locked && !overheated) {
          const lockRadius = innerR + 14;
          const progress = Math.max(0, Math.min(1, 1 - fireLockRem / Math.max(2, fireLockRem)));
          ctx.strokeStyle = 'rgba(18, 26, 36, 0.45)';
          ctx.lineWidth = 7.5;
          ctx.beginPath();
          ctx.arc(cx, cy, lockRadius, 0, Math.PI * 2);
          ctx.stroke();

          ctx.strokeStyle = '#F54248';
          ctx.lineWidth = 8;
          drawArc(ctx, cx, cy, lockRadius, lockRadius, -90, -90 + 360 * progress);

          ctx.font = '700 16px "Microsoft YaHei UI", sans-serif';
          ctx.fillStyle = '#FF5258';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.fillText(`已超限，锁定 ${Math.ceil(fireLockRem)}s`, cx, cy + innerR + 28);
        }

        if (overheated) {
          ctx.font = '700 15px "Microsoft YaHei UI", sans-serif';
          ctx.fillStyle = '#FF5258';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('热量超限', cx, cy);
        } else {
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

        // Web Simple Auto-Aim Lock Diamond + Corner Brackets + Target ID & Distance
        if (autoAimLock?.locked) {
          const ax = cx + (autoAimLock.offsetXNorm ?? 0) * HUD_VIRTUAL_WIDTH;
          const ay = cy + (autoAimLock.offsetYNorm ?? 0) * HUD_VIRTUAL_HEIGHT;
          const half = (autoAimLock.bracketSizePx ?? 64) * 0.5;
          const corner = 16;

          ctx.strokeStyle = '#39E2FF';
          ctx.lineWidth = 2.6;
          ctx.shadowColor = 'rgba(57, 226, 255, 0.72)';
          ctx.shadowBlur = 10;

          // Corner brackets
          ctx.beginPath();
          ctx.moveTo(ax - half, ay - half + corner);
          ctx.lineTo(ax - half, ay - half);
          ctx.lineTo(ax - half + corner, ay - half);
          ctx.moveTo(ax + half - corner, ay - half);
          ctx.lineTo(ax + half, ay - half);
          ctx.lineTo(ax + half, ay - half + corner);
          ctx.moveTo(ax - half, ay + half - corner);
          ctx.lineTo(ax - half, ay + half);
          ctx.lineTo(ax - half + corner, ay + half);
          ctx.moveTo(ax + half - corner, ay + half);
          ctx.lineTo(ax + half, ay + half);
          ctx.lineTo(ax + half, ay + half - corner);
          ctx.stroke();

          // Inner lock diamond
          const dR = 12;
          ctx.beginPath();
          ctx.moveTo(ax, ay - dR);
          ctx.lineTo(ax + dR, ay);
          ctx.lineTo(ax, ay + dR);
          ctx.lineTo(ax - dR, ay);
          ctx.closePath();
          ctx.lineWidth = 1.6;
          ctx.stroke();
          ctx.shadowBlur = 0;

          const labelParts: string[] = ['LOCK'];
          if (autoAimLock.targetRobotId !== undefined) labelParts.push(`#${autoAimLock.targetRobotId}`);
          if (autoAimLock.distanceM !== undefined) labelParts.push(`${autoAimLock.distanceM.toFixed(1)}m`);
          ctx.font = '700 13px "Consolas", "Cascadia Mono", monospace';
          ctx.fillStyle = '#7CE6FC';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'bottom';
          ctx.fillText(labelParts.join(' · '), ax, ay - half - 6);
        }

        // Outgoing Hitmarker X-flash (Incoming directional arc handled by OfficialHitFeedbackOverlay)
        if (hitMarker && hitMarker.relativeAngleRad === undefined) {
          const ageMs = nowMs - hitMarker.timestampMs;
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
            needNextFrame = true;
          }
        }
      }

      ctx.restore();

      if (needNextFrame) {
        rafRef.current = window.requestAnimationFrame(renderFrame);
      } else {
        rafRef.current = null;
      }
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
    aimbotExposureMs,
    isMatchFinished,
  ]);

  if (!visible && !previewAimbotCamera) return null;

  return (
    <canvas
      ref={canvasRef}
      className="pointer-events-none fixed inset-0 z-10 h-full w-full"
      style={{ fontVariantNumeric: 'tabular-nums' }}
      aria-hidden="true"
    />
  );
}
