import React, { useEffect, useRef } from 'react';
import type { HitMarkerState } from './hudTypes';
import { computeHudScale } from './hudUtils';

export interface OfficialHitFeedbackOverlayProps {
  /** Latest incoming hit event; pulses whenever timestampMs changes and relativeAngleRad is defined */
  hitMarker?: HitMarkerState | null;
  /** Suppressed when local robot screen is blocked by yellow card */
  blocked?: boolean;
  /** Optional deterministic verification pin (relativeAngleRad, progress 0..1) */
  pinnedHit?: { relativeAngleRad: number; progress?: number } | null;
}

interface HitPulse {
  angleRad: number;
  startMs: number;
  durationMs: number;
}

/**
 * 1:1 port of `SimMaster.DesignSystem.Controls.Official.OfficialHitFeedbackOverlay`:
 * - Curved tapered crimson crescent arc around viewport center pointing toward attacker azimuth
 *   (`0 rad` = front/top, `+pi/2` = right, `pi` = back/bottom, `-pi/2` = left).
 * - Outward directional triangle chevron tip + bright inner highlight arc.
 * - Translucent screen-edge red vignette flash weighted toward the impact direction.
 * - Zero idle CPU when no hit pulse is active.
 */
export function OfficialHitFeedbackOverlay({
  hitMarker,
  blocked = false,
  pinnedHit = null,
}: OfficialHitFeedbackOverlayProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pulsesRef = useRef<HitPulse[]>([]);
  const lastSeenTsRef = useRef<number>(-1);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (blocked) {
      pulsesRef.current = [];
      const c = canvasRef.current;
      const ctx = c?.getContext('2d');
      if (c && ctx) ctx.clearRect(0, 0, c.width, c.height);
      return;
    }

    if (
      hitMarker &&
      hitMarker.relativeAngleRad !== undefined &&
      Number.isFinite(hitMarker.relativeAngleRad) &&
      hitMarker.timestampMs !== lastSeenTsRef.current
    ) {
      lastSeenTsRef.current = hitMarker.timestampMs;
      pulsesRef.current.push({
        angleRad: hitMarker.relativeAngleRad,
        startMs: performance.now(),
        durationMs: 720,
      });
      while (pulsesRef.current.length > 6) {
        pulsesRef.current.shift();
      }
    }

    const drawDirectionalArc = (
      ctx: CanvasRenderingContext2D,
      cx: number,
      cy: number,
      radius: number,
      centerAngleRad: number,
      scale: number,
      alpha: number,
    ) => {
      const halfSpan = 0.44; // ~50 deg total curved arc
      const steps = 22;
      const halfThickOuter = 7.5 * scale;
      const halfThickInner = 2.0 * scale;

      ctx.beginPath();
      for (let i = 0; i <= steps; i++) {
        const u = (i / steps) * 2 - 1;
        const angle = centerAngleRad + u * halfSpan;
        const taper = Math.pow(Math.max(0, Math.cos(u * Math.PI * 0.5)), 0.75);
        const r = radius + halfThickOuter * taper;
        const px = cx + Math.cos(angle) * r;
        const py = cy + Math.sin(angle) * r;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      for (let i = steps; i >= 0; i--) {
        const u = (i / steps) * 2 - 1;
        const angle = centerAngleRad + u * halfSpan;
        const taper = Math.pow(Math.max(0, Math.cos(u * Math.PI * 0.5)), 0.75);
        const r = radius - halfThickInner * taper;
        ctx.lineTo(cx + Math.cos(angle) * r, cy + Math.sin(angle) * r);
      }
      ctx.closePath();

      const glowA = Math.max(0, Math.min(1, (115 / 255) * alpha));
      const coreA = Math.max(0, Math.min(1, (240 / 255) * alpha));
      const hotA = Math.max(0, Math.min(1, (175 / 255) * alpha));

      // Outer crimson glow stroke + fill
      ctx.fillStyle = `rgba(255, 36, 48, ${glowA.toFixed(3)})`;
      ctx.strokeStyle = `rgba(255, 42, 54, ${glowA.toFixed(3)})`;
      ctx.lineWidth = 6.5 * scale;
      ctx.lineJoin = 'round';
      ctx.fill();
      ctx.stroke();

      // Core vivid crimson crescent
      ctx.fillStyle = `rgba(255, 50, 60, ${coreA.toFixed(3)})`;
      ctx.fill();

      // Crisp inner highlight arc
      ctx.beginPath();
      for (let i = 0; i <= 14; i++) {
        const u = (i / 14) * 2 - 1;
        const angle = centerAngleRad + u * (halfSpan * 0.68);
        const px = cx + Math.cos(angle) * (radius + 1.2 * scale);
        const py = cy + Math.sin(angle) * (radius + 1.2 * scale);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.strokeStyle = `rgba(255, 210, 214, ${hotA.toFixed(3)})`;
      ctx.lineWidth = 1.8 * scale;
      ctx.lineCap = 'round';
      ctx.stroke();

      // Outward directional triangle chevron tip
      const tipR = radius + 15.5 * scale;
      const baseR = radius + 7.5 * scale;
      const spread = 0.095;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(centerAngleRad) * tipR, cy + Math.sin(centerAngleRad) * tipR);
      ctx.lineTo(
        cx + Math.cos(centerAngleRad - spread) * baseR,
        cy + Math.sin(centerAngleRad - spread) * baseR,
      );
      ctx.lineTo(
        cx + Math.cos(centerAngleRad + spread) * baseR,
        cy + Math.sin(centerAngleRad + spread) * baseR,
      );
      ctx.closePath();
      ctx.fillStyle = `rgba(255, 62, 70, ${coreA.toFixed(3)})`;
      ctx.fill();
    };

    const drawEdgeFlash = (
      ctx: CanvasRenderingContext2D,
      w: number,
      h: number,
      scale: number,
      topW: number,
      bottomW: number,
      leftW: number,
      rightW: number,
    ) => {
      const depthX = Math.max(60, Math.min(w * 0.22, 115 * scale));
      const depthY = Math.max(50, Math.min(h * 0.22, 95 * scale));
      const peakAlpha = 78 / 255;

      const fillEdge = (
        x0: number,
        y0: number,
        x1: number,
        y1: number,
        rx: number,
        ry: number,
        rw: number,
        rh: number,
        weight: number,
      ) => {
        const a = Math.min(120 / 255, peakAlpha * weight);
        const mid = a / 3;
        const grad = ctx.createLinearGradient(x0, y0, x1, y1);
        grad.addColorStop(0, `rgba(232, 24, 34, ${a.toFixed(3)})`);
        grad.addColorStop(0.45, `rgba(220, 20, 30, ${mid.toFixed(3)})`);
        grad.addColorStop(1, 'rgba(220, 20, 30, 0)');
        ctx.fillStyle = grad;
        ctx.fillRect(rx, ry, rw, rh);
      };

      if (topW > 0.02) fillEdge(w * 0.5, 0, w * 0.5, depthY, 0, 0, w, depthY, topW);
      if (bottomW > 0.02) fillEdge(w * 0.5, h, w * 0.5, h - depthY, 0, h - depthY, w, depthY, bottomW);
      if (leftW > 0.02) fillEdge(0, h * 0.5, depthX, h * 0.5, 0, 0, depthX, h, leftW);
      if (rightW > 0.02) fillEdge(w, h * 0.5, w - depthX, h * 0.5, w - depthX, 0, depthX, h, rightW);
    };

    const renderFrame = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = canvas.clientWidth || window.innerWidth;
      const cssH = canvas.clientHeight || window.innerHeight;
      if (cssW < 160 || cssH < 120) return;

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

      const now = performance.now();
      const activeList: Array<{ angleRad: number; t: number }> = [];

      if (pinnedHit) {
        activeList.push({
          angleRad: pinnedHit.relativeAngleRad,
          t: Math.max(0, Math.min(0.98, pinnedHit.progress ?? 0.16)),
        });
      } else {
        for (let i = pulsesRef.current.length - 1; i >= 0; i--) {
          const p = pulsesRef.current[i];
          const t = (now - p.startMs) / p.durationMs;
          if (t >= 1) {
            pulsesRef.current.splice(i, 1);
          } else if (t >= 0) {
            activeList.push({ angleRad: p.angleRad, t });
          }
        }
      }

      if (activeList.length === 0) {
        rafRef.current = null;
        return;
      }

      const cx = cssW * 0.5;
      const cy = cssH * 0.5;
      const scale = Math.max(0.55, computeHudScale(cssW, cssH));
      const arcRadius = 96 * scale;

      let maxEdgeAlpha = 0;
      let topW = 0;
      let bottomW = 0;
      let leftW = 0;
      let rightW = 0;

      for (const p of activeList) {
        const attack = p.t < 0.08 ? p.t / 0.08 : 1;
        const decay = 1 - p.t;
        const alpha = Math.max(0, Math.min(1, attack * decay * decay));
        if (alpha <= 0.005) continue;

        const screenCenterRad = p.angleRad - Math.PI * 0.5;
        drawDirectionalArc(ctx, cx, cy, arcRadius, screenCenterRad, scale, alpha);

        const edgeAlpha = Math.min(1, alpha * 0.85);
        maxEdgeAlpha = Math.max(maxEdgeAlpha, edgeAlpha);
        const cosA = Math.cos(p.angleRad);
        const sinA = Math.sin(p.angleRad);
        topW = Math.max(topW, edgeAlpha * (0.38 + 0.62 * Math.max(0, cosA)));
        bottomW = Math.max(bottomW, edgeAlpha * (0.38 + 0.62 * Math.max(0, -cosA)));
        rightW = Math.max(rightW, edgeAlpha * (0.38 + 0.62 * Math.max(0, sinA)));
        leftW = Math.max(leftW, edgeAlpha * (0.38 + 0.62 * Math.max(0, -sinA)));
      }

      if (maxEdgeAlpha > 0.01) {
        drawEdgeFlash(ctx, cssW, cssH, scale, topW, bottomW, leftW, rightW);
      }

      if (!pinnedHit && pulsesRef.current.length > 0) {
        rafRef.current = window.requestAnimationFrame(renderFrame);
      } else {
        rafRef.current = null;
      }
    };

    renderFrame();
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [hitMarker, blocked, pinnedHit]);

  if (blocked) return null;

  return (
    <canvas
      ref={canvasRef}
      className="pointer-events-none fixed inset-0 z-[15] h-full w-full"
      data-hit-feedback-overlay
      aria-hidden="true"
    />
  );
}
