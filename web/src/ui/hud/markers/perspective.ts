import type { Vec3Tuple as Vec3 } from '@/contracts';
import { crossVec3 as cross, dotVec3 as dot, subVec3 as sub } from '@/sim/math3d';

export interface LineStyle {
  stroke: string;
  strokeWidth: number;
  opacity?: number;
  dashed?: boolean;
}

export interface ProjectedLine2D extends LineStyle {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface ProjectedPolygon2D {
  points: string;
  fill: string;
  fillOpacity: number;
}

export interface MarkerViewport {
  viewportWidth: number;
  viewportHeight: number;
  fovDeg: number;
}

export interface PerspectiveCameraBasis {
  camPos: Vec3;
  forward: Vec3;
  right: Vec3;
  up: Vec3;
  f: number;
  aspect: number;
  width: number;
  height: number;
}

const NEAR_PLANE_M = 0.05;

// A degenerate axis must stay zero so a camera at its target is rejected.
export function normalize(v: Vec3): Vec3 {
  const len = Math.hypot(v.x, v.y, v.z);
  if (len <= 1e-8) return { x: 0, y: 0, z: 0 };
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

export function createCameraBasis(
  camPos: Vec3,
  camTarget: Vec3,
  cameraUp: Vec3,
  { viewportWidth, viewportHeight, fovDeg }: MarkerViewport,
): PerspectiveCameraBasis | null {
  if (viewportWidth <= 0 || viewportHeight <= 0) return null;
  const forward = normalize(sub(camTarget, camPos));
  if (Math.hypot(forward.x, forward.y, forward.z) <= 1e-6) return null;

  let worldUp = normalize(cameraUp);
  if (Math.abs(dot(forward, worldUp)) > 0.998) {
    worldUp = { x: 0, y: 1, z: 0 };
  }
  const right = normalize(cross(forward, worldUp));
  const up = cross(right, forward);
  const clampedFov = Math.max(10, Math.min(140, fovDeg || 60));
  const f = 1 / Math.tan((clampedFov * Math.PI) / 360);
  return {
    camPos,
    forward,
    right,
    up,
    f,
    aspect: viewportWidth / viewportHeight,
    width: viewportWidth,
    height: viewportHeight,
  };
}

function toCamSpace(cam: PerspectiveCameraBasis, p: Vec3): Vec3 {
  const d = sub(p, cam.camPos);
  return {
    x: dot(d, cam.right),
    y: dot(d, cam.up),
    z: dot(d, cam.forward),
  };
}

function camSpaceToScreen(cam: PerspectiveCameraBasis, c: Vec3): { x: number; y: number } {
  const ndcX = (c.x / c.z) * (cam.f / cam.aspect);
  const ndcY = (c.y / c.z) * cam.f;
  return {
    x: (ndcX * 0.5 + 0.5) * cam.width,
    y: (0.5 - ndcY * 0.5) * cam.height,
  };
}

export function projectPoint(
  cam: PerspectiveCameraBasis,
  p: Vec3,
): { x: number; y: number; depth: number } | null {
  const c = toCamSpace(cam, p);
  if (c.z <= NEAR_PLANE_M) return null;
  const s = camSpaceToScreen(cam, c);
  return { x: s.x, y: s.y, depth: c.z };
}

function nearIntersection(a: Vec3, b: Vec3): Vec3 {
  const t = (NEAR_PLANE_M - a.z) / (b.z - a.z);
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    z: NEAR_PLANE_M,
  };
}

export function projectSegment(
  cam: PerspectiveCameraBasis,
  a: Vec3,
  b: Vec3,
  { stroke, strokeWidth, opacity = 1, dashed = false }: LineStyle,
): ProjectedLine2D | null {
  let ca = toCamSpace(cam, a);
  let cb = toCamSpace(cam, b);
  if (ca.z <= NEAR_PLANE_M && cb.z <= NEAR_PLANE_M) return null;
  if (ca.z < NEAR_PLANE_M) ca = nearIntersection(ca, cb);
  else if (cb.z < NEAR_PLANE_M) cb = nearIntersection(cb, ca);

  const sa = camSpaceToScreen(cam, ca);
  const sb = camSpaceToScreen(cam, cb);
  const maxSpan = Math.max(cam.width, cam.height) * 3;
  if (
    !Number.isFinite(sa.x) ||
    !Number.isFinite(sa.y) ||
    !Number.isFinite(sb.x) ||
    !Number.isFinite(sb.y) ||
    Math.abs(sa.x) > maxSpan ||
    Math.abs(sa.y) > maxSpan ||
    Math.abs(sb.x) > maxSpan ||
    Math.abs(sb.y) > maxSpan
  ) {
    return null;
  }

  return {
    x1: sa.x,
    y1: sa.y,
    x2: sb.x,
    y2: sb.y,
    stroke,
    strokeWidth,
    opacity,
    dashed,
  };
}

export function projectPolygon(
  cam: PerspectiveCameraBasis,
  vertices: readonly Vec3[],
  fill: string,
  fillOpacity: number,
): ProjectedPolygon2D | null {
  const camVerts = vertices.map((v) => toCamSpace(cam, v));
  const clipped: Vec3[] = [];
  for (let i = 0; i < camVerts.length; i += 1) {
    const cur = camVerts[i];
    const next = camVerts[(i + 1) % camVerts.length];
    const curIn = cur.z >= NEAR_PLANE_M;
    const nextIn = next.z >= NEAR_PLANE_M;
    if (curIn) clipped.push(cur);
    if (curIn !== nextIn) clipped.push(nearIntersection(cur, next));
  }
  if (clipped.length < 3) return null;
  const pts = clipped.map((c) => {
    const s = camSpaceToScreen(cam, c);
    return `${s.x.toFixed(1)},${s.y.toFixed(1)}`;
  });
  return { points: pts.join(' '), fill, fillOpacity };
}
