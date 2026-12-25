import React, { useMemo } from 'react';
import {
  resolveManifestMarkers,
  useSelected3dMarkers,
} from '@/ui/panels/oscilloscope/markerSelectionStore';
import type {
  ProjectedRobotMarker,
  RobotMarkerItem,
  Vec3Like,
} from '@/ui/panels/oscilloscope/oscilloscopeTypes';

export interface Robot3dMarkerOverlayProps {
  cameraPos: Vec3Like;
  cameraLookAt: Vec3Like;
  cameraUp?: Vec3Like;
  fovDeg: number;
  viewportWidth: number;
  viewportHeight: number;
  robotWorldPos: Vec3Like;
  robotYaw: number;
  profileId: string;
  /** Optional override for testing/SSR; defaults to reactive `useSelected3dMarkers()`. */
  selectedMarkerIds?: ReadonlySet<string>;
  className?: string;
}

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

function toVec3(v: Vec3Like): Vec3 {
  if (Array.isArray(v)) {
    return { x: v[0] ?? 0, y: v[1] ?? 0, z: v[2] ?? 0 };
  }
  const obj = v as { x: number; y: number; z: number };
  return { x: obj.x, y: obj.y, z: obj.z };
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function normalize(v: Vec3): Vec3 {
  const len = Math.hypot(v.x, v.y, v.z);
  if (len <= 1e-8) return { x: 0, y: 0, z: 0 };
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

function formatSignedCoord(val: number): string {
  const s = val.toFixed(2);
  return val >= 0 ? `+${s}` : s;
}

export interface ProjectRobotMarkersParams {
  cameraPos: Vec3Like;
  cameraLookAt: Vec3Like;
  cameraUp?: Vec3Like;
  fovDeg: number;
  viewportWidth: number;
  viewportHeight: number;
  robotWorldPos: Vec3Like;
  robotYaw: number;
  markers: readonly RobotMarkerItem[];
}

/**
 * Pure right-handed Z-up 3D -> 2D perspective projection for robot component markers
 * (zero Three.js or `web/src/render/*` dependency).
 */
export function projectRobotMarkersTo2D(
  params: ProjectRobotMarkersParams,
): ProjectedRobotMarker[] {
  const { viewportWidth, viewportHeight, fovDeg, robotYaw, markers } = params;
  if (viewportWidth <= 0 || viewportHeight <= 0 || markers.length === 0) return [];

  const camPos = toVec3(params.cameraPos);
  const camTarget = toVec3(params.cameraLookAt);
  const robotPos = toVec3(params.robotWorldPos);

  const forward = normalize(sub(camTarget, camPos));
  if (Math.hypot(forward.x, forward.y, forward.z) <= 1e-6) return [];

  let worldUp = normalize(toVec3(params.cameraUp ?? [0, 0, 1]));
  if (Math.abs(dot(forward, worldUp)) > 0.998) {
    worldUp = { x: 0, y: 1, z: 0 };
  }
  const right = normalize(cross(forward, worldUp));
  const up = cross(right, forward);

  const clampedFov = Math.max(10, Math.min(140, fovDeg || 60));
  const f = 1 / Math.tan((clampedFov * Math.PI) / 360);
  const aspect = viewportWidth / viewportHeight;
  const cosY = Math.cos(robotYaw);
  const sinY = Math.sin(robotYaw);

  const raw: ProjectedRobotMarker[] = [];

  for (const marker of markers) {
    const [lx, ly, lz] = marker.localXyz;
    const wx = robotPos.x + lx * cosY - ly * sinY;
    const wy = robotPos.y + lx * sinY + ly * cosY;
    const wz = robotPos.z + lz;

    const delta = { x: wx - camPos.x, y: wy - camPos.y, z: wz - camPos.z };
    const cz = dot(delta, forward);
    if (cz <= 0.05) continue; // Behind camera near plane

    const cx = dot(delta, right);
    const cy = dot(delta, up);
    const ndcX = (cx / cz) * (f / aspect);
    const ndcY = (cy / cz) * f;

    const screenX = (ndcX * 0.5 + 0.5) * viewportWidth;
    const screenY = (0.5 - ndcY * 0.5) * viewportHeight;

    if (
      screenX < -60 ||
      screenX > viewportWidth + 60 ||
      screenY < -60 ||
      screenY > viewportHeight + 60
    ) {
      continue;
    }

    const alignRight = screenX < viewportWidth * 0.68;
    const labelX = alignRight
      ? Math.min(viewportWidth - 210, screenX + 34)
      : Math.max(14, screenX - 34);
    const labelY = Math.max(18, Math.min(viewportHeight - 28, screenY - 14));

    raw.push({
      marker,
      worldXyz: [wx, wy, wz],
      screenX,
      screenY,
      depthM: cz,
      labelX,
      labelY,
      alignRight,
    });
  }

  // Deterministic vertical separation pass so nearby callout pills stay legible
  raw.sort((a, b) => a.screenY - b.screenY);
  const lastYBySide = { left: -100, right: -100 };
  for (const item of raw) {
    const side = item.alignRight ? 'right' : 'left';
    if (item.labelY - lastYBySide[side] < 24) {
      item.labelY = Math.min(viewportHeight - 24, lastYBySide[side] + 24);
    }
    lastYBySide[side] = item.labelY;
  }

  return raw;
}

/**
 * Pure 2D-projected HUD overlay rendering crisp cyan target reticles, leader lines,
 * and coordinate callout pills directly over the 3D robot for all components checked
 * in the Oscilloscope's `3D 位置指示` tab.
 */
export function Robot3dMarkerOverlay({
  cameraPos,
  cameraLookAt,
  cameraUp,
  fovDeg,
  viewportWidth,
  viewportHeight,
  robotWorldPos,
  robotYaw,
  profileId,
  selectedMarkerIds,
  className = '',
}: Robot3dMarkerOverlayProps) {
  const storeSelected = useSelected3dMarkers();
  const activeIds = selectedMarkerIds ?? storeSelected;

  const allMarkers = useMemo(() => resolveManifestMarkers(profileId), [profileId]);
  const activeMarkers = useMemo(
    () => (activeIds.size === 0 ? [] : allMarkers.filter((m) => activeIds.has(m.id))),
    [allMarkers, activeIds],
  );

  const projected = useMemo(
    () =>
      projectRobotMarkersTo2D({
        cameraPos,
        cameraLookAt,
        cameraUp,
        fovDeg,
        viewportWidth,
        viewportHeight,
        robotWorldPos,
        robotYaw,
        markers: activeMarkers,
      }),
    [
      cameraPos,
      cameraLookAt,
      cameraUp,
      fovDeg,
      viewportWidth,
      viewportHeight,
      robotWorldPos,
      robotYaw,
      activeMarkers,
    ],
  );

  if (projected.length === 0) return null;

  return (
    <div
      className={`pointer-events-none fixed inset-0 z-25 overflow-hidden select-none ${className}`}
      data-robot-3d-marker-overlay
    >
      <svg
        width={viewportWidth}
        height={viewportHeight}
        viewBox={`0 0 ${viewportWidth} ${viewportHeight}`}
        className="absolute inset-0 w-full h-full"
        aria-hidden
      >
        {projected.map((p) => {
          const elbowX = p.alignRight ? p.screenX + 16 : p.screenX - 16;
          return (
            <g key={p.marker.id}>
              {/* Outer cyan target reticle */}
              <circle
                cx={p.screenX}
                cy={p.screenY}
                r={7}
                fill="rgba(0, 212, 255, 0.12)"
                stroke="#00D4FF"
                strokeWidth={1.4}
              />
              <circle cx={p.screenX} cy={p.screenY} r={2.2} fill={p.marker.color} />
              <line
                x1={p.screenX - 11}
                y1={p.screenY}
                x2={p.screenX - 5}
                y2={p.screenY}
                stroke="#00D4FF"
                strokeWidth={1.1}
              />
              <line
                x1={p.screenX + 5}
                y1={p.screenY}
                x2={p.screenX + 11}
                y2={p.screenY}
                stroke="#00D4FF"
                strokeWidth={1.1}
              />
              <line
                x1={p.screenX}
                y1={p.screenY - 11}
                x2={p.screenX}
                y2={p.screenY - 5}
                stroke="#00D4FF"
                strokeWidth={1.1}
              />
              <line
                x1={p.screenX}
                y1={p.screenY + 5}
                x2={p.screenX}
                y2={p.screenY + 11}
                stroke="#00D4FF"
                strokeWidth={1.1}
              />

              {/* Angled leader line to callout pill */}
              <polyline
                points={`${p.screenX},${p.screenY} ${elbowX},${p.labelY} ${p.labelX},${p.labelY}`}
                fill="none"
                stroke="rgba(0, 212, 255, 0.78)"
                strokeWidth={1.15}
              />
            </g>
          );
        })}
      </svg>

      {projected.map((p) => {
        const [lx, ly, lz] = p.marker.localXyz;
        return (
          <div
            key={p.marker.id}
            data-marker-callout={p.marker.id}
            className="absolute -translate-y-1/2 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[3px] bg-[#06111E]/90 border border-[#00D4FF]/75 shadow-[0_4px_14px_rgba(0,0,0,0.68)] whitespace-nowrap"
            style={{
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
              [{p.marker.label}]
            </span>
            <span className="font-mono text-[10px] text-[#7CE6FC] sm-tabular">
              ({formatSignedCoord(lx)}, {formatSignedCoord(ly)}, {formatSignedCoord(lz)})
            </span>
          </div>
        );
      })}
    </div>
  );
}
