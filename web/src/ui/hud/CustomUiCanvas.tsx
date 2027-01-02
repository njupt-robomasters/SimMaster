import React, { useCallback, useEffect, useRef } from 'react';
import { isLandscapeFallback, subscribePhoneViewport } from '@/app/PhoneViewport';
import type { SightGraphicPrimitive } from '@/contracts';
import {
  computeVirtualViewportTransform,
  customUiArcPoint,
  customUiToCanvasPoint,
  getCustomUiColor,
  HUD_VIRTUAL_HEIGHT,
  HUD_VIRTUAL_WIDTH,
  sortCustomUiGraphics,
} from './hudUtils';

export interface CustomUiCanvasProps {
  graphics: readonly SightGraphicPrimitive[];
  /** Shown only in FPV (cameraMode === 1) for possessed robot */
  visible: boolean;
  isBlueTeam: boolean;
}

export function areCustomUiGraphicsEqual(
  a: readonly SightGraphicPrimitive[],
  b: readonly SightGraphicPrimitive[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ga = a[i];
    const gb = b[i];
    if (ga === gb) continue;
    if (
      ga.name !== gb.name ||
      ga.type !== gb.type ||
      ga.layer !== gb.layer ||
      ga.color !== gb.color ||
      ga.width !== gb.width ||
      ga.x !== gb.x ||
      ga.y !== gb.y ||
      ga.endX !== gb.endX ||
      ga.endY !== gb.endY ||
      ga.radius !== gb.radius ||
      ga.startAngle !== gb.startAngle ||
      ga.endAngle !== gb.endAngle ||
      ga.fontSize !== gb.fontSize ||
      ga.text !== gb.text
    ) {
      return false;
    }
  }
  return true;
}

function areCustomUiPropsEqual(prev: CustomUiCanvasProps, next: CustomUiCanvasProps): boolean {
  if (prev.visible !== next.visible) return false;
  if (!next.visible) return true;
  if (prev.isBlueTeam !== next.isBlueTeam) return false;
  return areCustomUiGraphicsEqual(prev.graphics, next.graphics);
}

/**
 * Official 2027 0x0301 MCU Custom UI renderer on a 1920x1080 virtual canvas.
 * Supports all 8 official graphic primitive types:
 * 0=line, 1=rect, 2=circle, 3=ellipse, 4=arc, 5=float, 6=int, 7=char
 * and all 9 official RM colors (color index 0 overrides to blue `#4398FF` for Blue team).
 * Content-deduplicated via `React.memo` + persistent `ResizeObserver` so 25 Hz identical
 * snapshots trigger 0 canvas redraws.
 */
export const CustomUiCanvas = React.memo(function CustomUiCanvas({
  graphics,
  visible,
  isBlueTeam,
}: CustomUiCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const active = visible && graphics.length > 0;
  const drawPropsRef = useRef({ graphics, isBlueTeam, active });
  drawPropsRef.current = { graphics, isBlueTeam, active };

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const { graphics: curGraphics, isBlueTeam: curBlue, active: curActive } = drawPropsRef.current;
    if (!canvas || !curActive) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const fallback = isLandscapeFallback();
    const cssW = canvas.clientWidth || (fallback ? window.innerHeight : window.innerWidth);
    const cssH = canvas.clientHeight || (fallback ? window.innerWidth : window.innerHeight);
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

    // Clip strictly to official 1920x1080 virtual canvas
    ctx.beginPath();
    ctx.rect(0, 0, HUD_VIRTUAL_WIDTH, HUD_VIRTUAL_HEIGHT);
    ctx.clip();

    const sorted = sortCustomUiGraphics(curGraphics);
    for (const g of sorted) {
      if (g.width <= 0) continue;

      const color = getCustomUiColor(g.color, curBlue);
      const start = customUiToCanvasPoint(g.x, g.y);

      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = Math.max(0.5, g.width);
      ctx.lineCap = 'butt';
      ctx.lineJoin = 'miter';

      switch (g.type) {
        case 0: {
          // Line
          const end = customUiToCanvasPoint(g.endX, g.endY);
          ctx.beginPath();
          ctx.moveTo(start.x, start.y);
          ctx.lineTo(end.x, end.y);
          ctx.stroke();
          break;
        }
        case 1: {
          // Rectangle
          const end = customUiToCanvasPoint(g.endX, g.endY);
          const rx = Math.min(start.x, end.x);
          const ry = Math.min(start.y, end.y);
          const rw = Math.abs(end.x - start.x);
          const rh = Math.abs(end.y - start.y);
          ctx.strokeRect(rx, ry, rw, rh);
          break;
        }
        case 2: {
          // Circle
          if (g.radius <= 0) break;
          ctx.beginPath();
          ctx.arc(start.x, start.y, g.radius, 0, Math.PI * 2);
          ctx.stroke();
          break;
        }
        case 3: {
          // Ellipse (endX = rx, endY = ry)
          if (g.endX <= 0 || g.endY <= 0) break;
          ctx.beginPath();
          ctx.ellipse(start.x, start.y, g.endX, g.endY, 0, 0, Math.PI * 2);
          ctx.stroke();
          break;
        }
        case 4: {
          // Arc (0 deg = 12 o'clock clockwise, endX = rx, endY = ry)
          if (g.endX <= 0 || g.endY <= 0) break;
          let sweep = g.endAngle - g.startAngle;
          if (sweep < 0) sweep += 360;
          if (sweep === 0) break;
          if (sweep === 360) {
            ctx.beginPath();
            ctx.ellipse(start.x, start.y, g.endX, g.endY, 0, 0, Math.PI * 2);
            ctx.stroke();
            break;
          }
          const steps = Math.max(12, Math.ceil(sweep / 3));
          ctx.beginPath();
          for (let i = 0; i <= steps; i++) {
            const deg = g.startAngle + (sweep * i) / steps;
            const pt = customUiArcPoint(start.x, start.y, g.endX, g.endY, deg);
            if (i === 0) ctx.moveTo(pt.x, pt.y);
            else ctx.lineTo(pt.x, pt.y);
          }
          ctx.stroke();
          break;
        }
        case 5:
        case 6:
        case 7: {
          // Float / Int / Char text
          if (g.fontSize <= 0 || !g.text) break;
          // Wire position is top-left of capital box (capHeight ≈ 0.70 em);
          // placing alphabetic baseline at start.y + fontSize matches native OfficialCustomUiLayer.cs:82.
          const em = g.fontSize / 0.7;
          ctx.font = `600 ${em.toFixed(1)}px "Chakra Petch", "Consolas", "Microsoft YaHei", sans-serif`;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'alphabetic';
          ctx.fillText(g.text, start.x, start.y + g.fontSize);
          break;
        }
        default:
          break;
      }
    }

    ctx.restore();
  }, []);

  useEffect(() => {
    if (!active) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    draw();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(draw) : null;
    observer?.observe(canvas);
    window.addEventListener('resize', draw);
    const unsubPhone = subscribePhoneViewport(draw);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', draw);
      unsubPhone();
    };
  }, [active, graphics, isBlueTeam, draw]);

  if (!active) return null;

  return (
    <canvas
      ref={canvasRef}
      data-custom-ui-canvas
      data-custom-ui-count={graphics.length}
      className="pointer-events-none fixed inset-0 z-[12] h-full w-full"
      aria-label="0x0301 Custom UI"
    />
  );
}, areCustomUiPropsEqual);
