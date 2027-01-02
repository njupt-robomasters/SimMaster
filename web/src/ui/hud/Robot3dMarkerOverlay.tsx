import React, { useEffect, useRef } from 'react';
import type { ProjectedMarkerWireframe } from './markers/markerLayout';
import { useRobotMarkers, type MarkerOverlayInput } from './markers/useRobotMarkers';

export { projectRobotMarkersTo2D, projectRobotMarkerWireframesTo2D } from './markers/projectRobotMarkers';
export type { ProjectRobotMarkersParams } from './markers/projectRobotMarkers';
export type { ProjectedMarkerWireframe };
export type { ProjectedLine2D, ProjectedPolygon2D } from './markers/perspective';
export type { ProjectedAxisTag2D } from './markers/wireframeGeometry';

export interface Robot3dMarkerOverlayProps extends MarkerOverlayInput {
  className?: string;
}

const SOLID_DASH: number[] = [];
const DASHED_LINE: number[] = [4, 3];

/**
 * Renders all 3D marker wireframes, translucent FOV polygons, anchor dots, axis tip badges,
 * and leader polylines onto a single high-DPI Canvas2D layer (0 SVG DOM nodes).
 */
export function drawProjectedMarkersOnCanvas(
  canvas: HTMLCanvasElement,
  projected: readonly ProjectedMarkerWireframe[],
  viewportWidth: number,
  viewportHeight: number,
): void {
  const cssW = Math.max(1, Math.round(viewportWidth));
  const cssH = Math.max(1, Math.round(viewportHeight));
  const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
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
  if (projected.length === 0) return;

  for (let i = 0; i < projected.length; i += 1) {
    const p = projected[i];
    const isOrigin = p.marker.shape === 'origin';
    const elbowX = p.alignRight ? p.anchorX + 16 : p.anchorX - 16;

    // 1. Translucent FOV / sensor polygons
    for (let j = 0; j < p.polygons.length; j += 1) {
      const poly = p.polygons[j];
      const tokens = poly.points.trim().split(/\s+/);
      if (tokens.length < 3) continue;
      ctx.beginPath();
      let started = false;
      for (let k = 0; k < tokens.length; k += 1) {
        const comma = tokens[k].indexOf(',');
        if (comma <= 0) continue;
        const x = Number(tokens[k].slice(0, comma));
        const y = Number(tokens[k].slice(comma + 1));
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      if (started) {
        ctx.closePath();
        ctx.globalAlpha = poly.fillOpacity;
        ctx.fillStyle = poly.fill;
        ctx.fill();
      }
    }

    // 2. Wireframe lines
    ctx.lineCap = 'round';
    for (let j = 0; j < p.lines.length; j += 1) {
      const ln = p.lines[j];
      ctx.globalAlpha = ln.opacity ?? 1;
      ctx.strokeStyle = ln.stroke;
      ctx.lineWidth = ln.strokeWidth;
      ctx.setLineDash(ln.dashed ? DASHED_LINE : SOLID_DASH);
      ctx.beginPath();
      ctx.moveTo(ln.x1, ln.y1);
      ctx.lineTo(ln.x2, ln.y2);
      ctx.stroke();
    }
    ctx.setLineDash(SOLID_DASH);

    // 3. Anchor target ring + center dot
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.arc(p.anchorX, p.anchorY, isOrigin ? 6.5 : 5.2, 0, Math.PI * 2);
    ctx.fillStyle = isOrigin ? 'rgba(7, 19, 32, 0.55)' : 'rgba(6, 17, 30, 0.45)';
    ctx.fill();
    ctx.strokeStyle = isOrigin ? '#EBF8FF' : p.marker.color;
    ctx.lineWidth = isOrigin ? 1.5 : 1.3;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(p.anchorX, p.anchorY, isOrigin ? 2.3 : 2.2, 0, Math.PI * 2);
    ctx.fillStyle = isOrigin ? '#00D4FF' : p.marker.color;
    ctx.fill();

    // 4. Axis tip tags (X / Y / Z for robot origin)
    if (p.axisTags.length > 0) {
      ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (let j = 0; j < p.axisTags.length; j += 1) {
        const tag = p.axisTags[j];
        ctx.beginPath();
        ctx.arc(tag.x, tag.y, 8, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(6, 17, 30, 0.85)';
        ctx.fill();
        ctx.strokeStyle = tag.color;
        ctx.lineWidth = 1.2;
        ctx.stroke();
        ctx.fillStyle = tag.color;
        ctx.fillText(tag.text, tag.x, tag.y + 0.5);
      }
    }

    // 5. Callout leader polyline
    ctx.globalAlpha = 0.62;
    ctx.strokeStyle = p.marker.color;
    ctx.lineWidth = 1.05;
    ctx.beginPath();
    ctx.moveTo(p.anchorX, p.anchorY);
    ctx.lineTo(elbowX, p.labelY);
    ctx.lineTo(p.labelX, p.labelY);
    ctx.stroke();
  }

  ctx.globalAlpha = 1;
}

/** Render only the selected wireframes (via Canvas2D) and lightweight callout names. */
export const Robot3dMarkerOverlay = React.memo(function Robot3dMarkerOverlay(
  props: Robot3dMarkerOverlayProps,
) {
  const { viewportWidth, viewportHeight, className = '' } = props;
  const projected = useRobotMarkers(props);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    drawProjectedMarkersOnCanvas(canvas, projected, viewportWidth, viewportHeight);
  }, [projected, viewportWidth, viewportHeight]);

  if (projected.length === 0) return null;

  return (
    <div
      className={`pointer-events-none fixed inset-0 z-25 overflow-hidden select-none ${className}`}
      data-robot-3d-marker-overlay
    >
      <canvas
        ref={canvasRef}
        data-robot-3d-marker-canvas
        className="absolute inset-0 w-full h-full"
        style={{ width: viewportWidth, height: viewportHeight }}
        aria-hidden="true"
      />

      {projected.map((p) => {
        const isOrigin = p.marker.shape === 'origin';
        return (
          <div
            key={p.marker.id}
            data-marker-callout={p.marker.id}
            data-marker-id={p.marker.id}
            data-marker-shape={p.marker.shape}
            data-camera-fov={p.marker.fovDeg}
            data-camera-aspect={
              p.marker.aspectRatio ? p.marker.aspectRatio.toFixed(3) : undefined
            }
            data-line-count={p.lines.length}
            data-origin-axis-tips={
              p.axisTags.length > 0 ? p.axisTags.map((t) => t.text).join(',') : undefined
            }
            className="absolute -translate-y-1/2 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[4px] bg-[#06111E]/90 border shadow-[0_4px_14px_rgba(0,0,0,0.68)] whitespace-nowrap"
            style={{
              borderColor: isOrigin ? 'rgba(0, 212, 255, 0.85)' : `${p.marker.color}B8`,
              left: p.alignRight ? `${p.labelX}px` : undefined,
              right: p.alignRight ? undefined : `${Math.max(8, viewportWidth - p.labelX)}px`,
              top: `${p.labelY}px`,
            }}
          >
            <span
              className="w-1.5 h-1.5 rounded-full shrink-0"
              style={{ backgroundColor: p.marker.color }}
            />
            <span className="text-[10.8px] font-semibold text-[#EAF8FF]">
              {p.marker.label}
            </span>
          </div>
        );
      })}
    </div>
  );
});
