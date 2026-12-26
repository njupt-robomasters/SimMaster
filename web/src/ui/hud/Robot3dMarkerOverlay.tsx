import React, { useMemo } from 'react';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import {
  createRobotOriginMarker,
  getManifestSync,
  resolveManifestMarkers,
  resolveMarkerWorldPose,
  ROBOT_ORIGIN_MARKER_ID,
  rotateVec3ByQuat,
  toVec3,
  useSelected3dMarkers,
  type LiveRobotPoseContext,
  type Quat,
  type Vec3,
} from '@/ui/panels/oscilloscope/markerSelectionStore';
import type {
  ProjectedRobotMarker,
  QuatLike,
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
  /** Optional full 3D chassis quaternion; auto-enriched from live session frame when available. */
  robotOrientation?: QuatLike;
  /** Optional live gimbal yaw (world rad) & pitch (rad) for articulating gimbal-mounted sensors. */
  gimbalYawRad?: number;
  gimbalPitchRad?: number;
  /** Optional override for testing/SSR; defaults to reactive `useSelected3dMarkers()`. */
  selectedMarkerIds?: ReadonlySet<string>;
  className?: string;
}

export interface ProjectedLine2D {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  stroke: string;
  strokeWidth: number;
  opacity?: number;
  dashed?: boolean;
}

export interface ProjectedPolygon2D {
  points: string;
  fill: string;
  fillOpacity: number;
}

export interface ProjectedAxisTag2D {
  x: number;
  y: number;
  text: string;
  color: string;
}

export interface ProjectedMarkerWireframe {
  marker: RobotMarkerItem;
  anchorX: number;
  anchorY: number;
  worldXyz: [number, number, number];
  worldRpyDeg: [number, number, number];
  depthM: number;
  lines: ProjectedLine2D[];
  polygons: ProjectedPolygon2D[];
  axisTags: ProjectedAxisTag2D[];
  labelX: number;
  labelY: number;
  alignRight: boolean;
}

const NEAR_PLANE_M = 0.05;
const DEG_TO_RAD = Math.PI / 180;

function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function add(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

function scale(v: Vec3, s: number): Vec3 {
  return { x: v.x * s, y: v.y * s, z: v.z * s };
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

function orthonormalBasis(axis: Vec3): { u: Vec3; v: Vec3 } {
  const ref: Vec3 =
    Math.abs(dot(axis, { x: 0, y: 0, z: 1 })) < 0.9
      ? { x: 0, y: 0, z: 1 }
      : { x: 1, y: 0, z: 0 };
  const u = normalize(cross(axis, ref));
  const v = normalize(cross(axis, u));
  return { u, v };
}

interface PerspectiveCameraBasis {
  camPos: Vec3;
  forward: Vec3;
  right: Vec3;
  up: Vec3;
  f: number;
  aspect: number;
  width: number;
  height: number;
}

function createCameraBasis(
  cameraPos: Vec3Like,
  cameraLookAt: Vec3Like,
  cameraUp: Vec3Like | undefined,
  fovDeg: number,
  viewportWidth: number,
  viewportHeight: number,
): PerspectiveCameraBasis | null {
  if (viewportWidth <= 0 || viewportHeight <= 0) return null;
  const camPos = toVec3(cameraPos);
  const camTarget = toVec3(cameraLookAt);
  const forward = normalize(sub(camTarget, camPos));
  if (Math.hypot(forward.x, forward.y, forward.z) <= 1e-6) return null;

  let worldUp = normalize(toVec3(cameraUp ?? [0, 0, 1]));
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

function projectPoint(
  cam: PerspectiveCameraBasis,
  p: Vec3,
): { x: number; y: number; depth: number } | null {
  const c = toCamSpace(cam, p);
  if (c.z <= NEAR_PLANE_M) return null;
  const s = camSpaceToScreen(cam, c);
  return { x: s.x, y: s.y, depth: c.z };
}

function projectSegment(
  cam: PerspectiveCameraBasis,
  a: Vec3,
  b: Vec3,
  stroke: string,
  strokeWidth: number,
  opacity = 1,
  dashed = false,
): ProjectedLine2D | null {
  let ca = toCamSpace(cam, a);
  let cb = toCamSpace(cam, b);
  if (ca.z <= NEAR_PLANE_M && cb.z <= NEAR_PLANE_M) return null;

  if (ca.z < NEAR_PLANE_M) {
    const t = (NEAR_PLANE_M - ca.z) / (cb.z - ca.z);
    ca = {
      x: ca.x + (cb.x - ca.x) * t,
      y: ca.y + (cb.y - ca.y) * t,
      z: NEAR_PLANE_M,
    };
  } else if (cb.z < NEAR_PLANE_M) {
    const t = (NEAR_PLANE_M - cb.z) / (ca.z - cb.z);
    cb = {
      x: cb.x + (ca.x - cb.x) * t,
      y: cb.y + (ca.y - cb.y) * t,
      z: NEAR_PLANE_M,
    };
  }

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

function projectPolygon(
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
    if (curIn !== nextIn) {
      const t = (NEAR_PLANE_M - cur.z) / (next.z - cur.z);
      clipped.push({
        x: cur.x + (next.x - cur.x) * t,
        y: cur.y + (next.y - cur.y) * t,
        z: NEAR_PLANE_M,
      });
    }
  }
  if (clipped.length < 3) return null;
  const pts = clipped.map((c) => {
    const s = camSpaceToScreen(cam, c);
    return `${s.x.toFixed(1)},${s.y.toFixed(1)}`;
  });
  return { points: pts.join(' '), fill, fillOpacity };
}

function pushArrowBarbs(
  cam: PerspectiveCameraBasis,
  lines: ProjectedLine2D[],
  tip: Vec3,
  dir: Vec3,
  orthoA: Vec3,
  orthoB: Vec3,
  size: number,
  color: string,
  width: number,
  opacity = 0.95,
): void {
  const back = sub(tip, scale(dir, size));
  const spread = size * 0.42;
  const wings = [
    add(back, scale(orthoA, spread)),
    sub(back, scale(orthoA, spread)),
    add(back, scale(orthoB, spread)),
    sub(back, scale(orthoB, spread)),
  ];
  for (const w of wings) {
    const seg = projectSegment(cam, tip, w, color, width, opacity);
    if (seg) lines.push(seg);
  }
}

function pushRing(
  cam: PerspectiveCameraBasis,
  lines: ProjectedLine2D[],
  center: Vec3,
  xAxis: Vec3,
  yAxis: Vec3,
  zAxis: Vec3,
  radius: number,
  zOffset: number,
  steps: number,
  color: string,
  width: number,
  opacity: number,
  dashed = false,
): void {
  let prev = add(add(center, scale(xAxis, radius)), scale(zAxis, zOffset));
  for (let i = 1; i <= steps; i += 1) {
    const a = (i * Math.PI * 2) / steps;
    const radial = add(scale(xAxis, Math.cos(a)), scale(yAxis, Math.sin(a)));
    const cur = add(add(center, scale(radial, radius)), scale(zAxis, zOffset));
    const seg = projectSegment(cam, prev, cur, color, width, opacity, dashed);
    if (seg) lines.push(seg);
    prev = cur;
  }
}

function appendWireframeGeometry(
  cam: PerspectiveCameraBasis,
  marker: RobotMarkerItem,
  origin: Vec3,
  worldQuat: Quat,
  lines: ProjectedLine2D[],
  polygons: ProjectedPolygon2D[],
  axisTags: ProjectedAxisTag2D[],
): void {
  const ex = normalize(rotateVec3ByQuat({ x: 1, y: 0, z: 0 }, worldQuat));
  const ey = normalize(rotateVec3ByQuat({ x: 0, y: 1, z: 0 }, worldQuat));
  const ez = normalize(rotateVec3ByQuat({ x: 0, y: 0, z: 1 }, worldQuat));

  const pushSeg = (
    a: Vec3,
    b: Vec3,
    color: string,
    width: number,
    opacity = 0.95,
    dashed = false,
  ) => {
    const seg = projectSegment(cam, a, b, color, width, opacity, dashed);
    if (seg) lines.push(seg);
  };

  switch (marker.shape) {
    case 'origin': {
      // Bold right-handed RGB 3D XYZ triad (0.38 m arms) strictly at base_link
      const armLen = 0.38;
      const negStub = 0.065;
      const axes: ReadonlyArray<{
        dir: Vec3;
        orthoA: Vec3;
        orthoB: Vec3;
        color: string;
        tag: string;
      }> = [
        { dir: ex, orthoA: ey, orthoB: ez, color: '#FF4D5E', tag: 'X' },
        { dir: ey, orthoA: ez, orthoB: ex, color: '#34D399', tag: 'Y' },
        { dir: ez, orthoA: ex, orthoB: ey, color: '#38BDF8', tag: 'Z' },
      ];
      for (const ax of axes) {
        const negPt = sub(origin, scale(ax.dir, negStub));
        const tipPt = add(origin, scale(ax.dir, armLen));
        pushSeg(negPt, origin, ax.color, 1.3, 0.38, true);
        pushSeg(origin, tipPt, ax.color, 2.7, 0.98, false);
        pushArrowBarbs(cam, lines, tipPt, ax.dir, ax.orthoA, ax.orthoB, 0.044, ax.color, 2.1, 0.98);
        const tagPt = projectPoint(cam, add(origin, scale(ax.dir, armLen + 0.045)));
        if (tagPt) {
          axisTags.push({ x: tagPt.x, y: tagPt.y, text: ax.tag, color: ax.color });
        }
      }
      break;
    }

    case 'camera-fov': {
      // True 3D FOV frustum pyramid from manifest FOV & aspect ratio (4:3 industrial / 16:9 FPV)
      const fovDeg = Math.max(15, Math.min(130, marker.fovDeg ?? 60));
      const aspect = marker.aspectRatio ?? 16 / 9;
      const tanHalfV = Math.tan(fovDeg * 0.5 * DEG_TO_RAD);
      const tanHalfH = tanHalfV * aspect;
      const camRight = scale(ey, -1); // +X forward, +Z up, +Y left -> right is -Y

      const nearDist = 0.11;
      const farDist = aspect < 1.5 ? 0.48 : 0.4;
      const color = marker.color;

      const buildRect = (dist: number): [Vec3, Vec3, Vec3, Vec3] => {
        const hh = dist * tanHalfV;
        const hw = dist * tanHalfH;
        const center = add(origin, scale(ex, dist));
        const tl = sub(add(center, scale(ez, hh)), scale(camRight, hw));
        const tr = add(add(center, scale(ez, hh)), scale(camRight, hw));
        const br = add(sub(center, scale(ez, hh)), scale(camRight, hw));
        const bl = sub(sub(center, scale(ez, hh)), scale(camRight, hw));
        return [tl, tr, br, bl];
      };

      const nearRect = buildRect(nearDist);
      const farRect = buildRect(farDist);

      // Translucent far image-plane quad
      const farPoly = projectPolygon(cam, farRect, color, 0.09);
      if (farPoly) polygons.push(farPoly);

      // 4 pyramid edges from optical center to far rectangle corners
      for (const corner of farRect) {
        pushSeg(origin, corner, color, 1.45, 0.78, false);
      }

      // Near & far rectangle wireframes
      for (let i = 0; i < 4; i += 1) {
        const next = (i + 1) % 4;
        pushSeg(nearRect[i], nearRect[next], color, 1.15, 0.52, false);
        pushSeg(farRect[i], farRect[next], color, 1.9, 0.94, false);
      }

      // Top-of-frame orientation chevron on far rectangle
      const topMid = scale(add(farRect[0], farRect[1]), 0.5);
      const topNotch = add(topMid, scale(ez, 0.042));
      const topL = add(topMid, scale(camRight, -0.028));
      const topR = add(topMid, scale(camRight, 0.028));
      pushSeg(topL, topNotch, '#EAF9FF', 1.4, 0.85, false);
      pushSeg(topR, topNotch, '#EAF9FF', 1.4, 0.85, false);

      // Optical centerline axis with 3D arrow barbs
      const axisTip = add(origin, scale(ex, farDist * 1.12));
      pushSeg(origin, axisTip, '#EAF9FF', 1.5, 0.88, true);
      pushArrowBarbs(cam, lines, axisTip, ex, ez, camRight, 0.032, color, 1.7, 0.95);
      break;
    }

    case 'lidar-360': {
      // Livox MID-360: 360° horizontal scan ring + upward +52° & downward -7° vertical FOV cone ribs
      const [minElevDeg, maxElevDeg] = marker.lidarElevDeg ?? [-7, 52];
      const minRad = minElevDeg * DEG_TO_RAD;
      const maxRad = maxElevDeg * DEG_TO_RAD;
      const radius = 0.28;
      const teal = '#2DD4BF';
      const amber = '#FBBF24';

      // Dome normal (+Z) shaft showing tilt angle + azimuth 0° forward (+X) arrow
      const zTip = add(origin, scale(ez, 0.18));
      pushSeg(origin, zTip, amber, 2.2, 0.96, false);
      pushArrowBarbs(cam, lines, zTip, ez, ex, ey, 0.028, amber, 1.8, 0.96);

      const xTip = add(origin, scale(ex, 0.31));
      pushSeg(origin, xTip, teal, 1.9, 0.92, false);
      pushArrowBarbs(cam, lines, xTip, ex, ez, ey, 0.025, teal, 1.6, 0.92);

      // Primary 360° horizontal scan ring (0° elevation)
      pushRing(cam, lines, origin, ex, ey, ez, radius, 0, 36, teal, 2.0, 0.92, false);
      // Upward +52° boundary ring
      pushRing(
        cam,
        lines,
        origin,
        ex,
        ey,
        ez,
        radius * Math.cos(maxRad),
        radius * Math.sin(maxRad),
        28,
        amber,
        1.45,
        0.78,
        true,
      );
      // Downward -7° boundary ring
      pushRing(
        cam,
        lines,
        origin,
        ex,
        ey,
        ez,
        radius * Math.cos(minRad),
        radius * Math.sin(minRad),
        28,
        teal,
        1.25,
        0.58,
        true,
      );

      // 8 vertical FOV cone ribs (-7° and +52° boundaries)
      for (let i = 0; i < 8; i += 1) {
        const az = (i * Math.PI * 2) / 8;
        const radial = add(scale(ex, Math.cos(az)), scale(ey, Math.sin(az)));
        const hi = add(
          add(origin, scale(radial, radius * Math.cos(maxRad))),
          scale(ez, radius * Math.sin(maxRad)),
        );
        const mid = add(origin, scale(radial, radius));
        const lo = add(
          add(origin, scale(radial, radius * Math.cos(minRad))),
          scale(ez, radius * Math.sin(minRad)),
        );
        pushSeg(origin, hi, amber, 1.25, 0.62, true);
        pushSeg(origin, lo, teal, 1.1, 0.48, true);
        if (i % 2 === 0) {
          pushSeg(lo, mid, teal, 1.15, 0.55, false);
          pushSeg(mid, hi, amber, 1.15, 0.55, false);
        }
      }
      break;
    }

    case 'armor': {
      // Oriented 3D armor plate rectangle + light-bar strips + outward normal vector arrow
      const [w, h] = marker.plateSizeM ?? [0.135, 0.125];
      const hw = w * 0.5;
      const hh = h * 0.5;
      const color = marker.color;
      const corners: [Vec3, Vec3, Vec3, Vec3] = [
        add(add(origin, scale(ey, hw)), scale(ez, hh)),
        add(sub(origin, scale(ey, hw)), scale(ez, hh)),
        sub(sub(origin, scale(ey, hw)), scale(ez, hh)),
        sub(add(origin, scale(ey, hw)), scale(ez, hh)),
      ];
      const poly = projectPolygon(cam, corners, color, 0.18);
      if (poly) polygons.push(poly);
      for (let i = 0; i < 4; i += 1) {
        pushSeg(corners[i], corners[(i + 1) % 4], color, 2.0, 0.95, false);
      }
      // Subtle twin vertical light-bar indicators
      const barY = hw * 0.8;
      const barH = hh * 0.68;
      pushSeg(
        add(add(origin, scale(ey, barY)), scale(ez, barH)),
        sub(add(origin, scale(ey, barY)), scale(ez, barH)),
        '#FFE4E9',
        1.6,
        0.85,
        false,
      );
      pushSeg(
        add(sub(origin, scale(ey, barY)), scale(ez, barH)),
        sub(sub(origin, scale(ey, barY)), scale(ez, barH)),
        '#FFE4E9',
        1.6,
        0.85,
        false,
      );
      // Outward normal vector arrow (+ex)
      const normalTip = add(origin, scale(ex, 0.16));
      pushSeg(origin, normalTip, color, 2.2, 0.96, false);
      pushArrowBarbs(cam, lines, normalTip, ex, ey, ez, 0.028, color, 1.8, 0.96);
      break;
    }

    case 'motor': {
      // Compact 3D joint rotation axis arrow + dashed circle indicator
      const localAx = marker.axisLocal ?? [0, 0, 1];
      const axis = normalize(
        rotateVec3ByQuat({ x: localAx[0], y: localAx[1], z: localAx[2] }, worldQuat),
      );
      const { u, v } = orthonormalBasis(axis);
      const color = marker.color;

      const negEnd = sub(origin, scale(axis, 0.055));
      const posEnd = add(origin, scale(axis, 0.11));
      pushSeg(negEnd, posEnd, color, 2.2, 0.96, false);
      pushArrowBarbs(cam, lines, posEnd, axis, u, v, 0.024, color, 1.8, 0.96);

      // Dashed 3D rotation circle around joint axis
      const ringR = 0.052;
      pushRing(cam, lines, origin, u, v, axis, ringR, 0, 20, color, 1.45, 0.82, true);

      // Positive rotation direction tangent arrowhead at 270°
      const arcAngle = Math.PI * 1.5;
      const arrowPos = add(
        origin,
        scale(add(scale(u, Math.cos(arcAngle)), scale(v, Math.sin(arcAngle))), ringR),
      );
      const tangent = normalize(
        add(scale(u, -Math.sin(arcAngle)), scale(v, Math.cos(arcAngle))),
      );
      const inward = normalize(
        scale(add(scale(u, Math.cos(arcAngle)), scale(v, Math.sin(arcAngle))), -1),
      );
      pushArrowBarbs(cam, lines, arrowPos, tangent, axis, inward, 0.017, color, 1.5, 0.9);
      break;
    }

    case 'module':
    default: {
      // Oriented 3D local mini-XYZ triad + node diamond
      const arm = 0.088;
      pushSeg(origin, add(origin, scale(ex, arm)), '#FF5C6C', 1.7, 0.92, false);
      pushSeg(origin, add(origin, scale(ey, arm)), '#34D399', 1.7, 0.92, false);
      pushSeg(origin, add(origin, scale(ez, arm)), '#38BDF8', 1.7, 0.92, false);

      const d = 0.032;
      const diamond: [Vec3, Vec3, Vec3, Vec3] = [
        add(origin, scale(ex, d)),
        add(origin, scale(ey, d)),
        sub(origin, scale(ex, d)),
        sub(origin, scale(ey, d)),
      ];
      const poly = projectPolygon(cam, diamond, marker.color, 0.22);
      if (poly) polygons.push(poly);
      for (let i = 0; i < 4; i += 1) {
        pushSeg(diamond[i], diamond[(i + 1) % 4], marker.color, 1.5, 0.92, false);
      }
      break;
    }
  }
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
  profileId?: string;
  robotOrientation?: QuatLike;
  gimbalYawRad?: number;
  gimbalPitchRad?: number;
  joints?: Record<string, number>;
  markers: readonly RobotMarkerItem[];
}

/**
 * Pure right-handed Z-up 3D -> 2D perspective projection for robot component markers
 * (zero Three.js or `web/src/render/*` dependency).
 */
export function projectRobotMarkersTo2D(
  params: ProjectRobotMarkersParams,
): ProjectedRobotMarker[] {
  const wireframes = projectRobotMarkerWireframesTo2D(params);
  return wireframes.map((w) => ({
    marker: w.marker,
    worldXyz: w.worldXyz,
    worldRpyDeg: w.worldRpyDeg,
    screenX: w.anchorX,
    screenY: w.anchorY,
    depthM: w.depthM,
    labelX: w.labelX,
    labelY: w.labelY,
    alignRight: w.alignRight,
  }));
}

/**
 * Projects each active marker AND its full 3D wireframe geometry (camera FOV frustum,
 * MID-360 vertical cone + 360° scan ring, oriented armor plate, joint rotation axis,
 * mini-XYZ module triad, or 0.38 m robot origin triad) into 2D viewport coordinates.
 */
export function projectRobotMarkerWireframesTo2D(
  params: ProjectRobotMarkersParams,
): ProjectedMarkerWireframe[] {
  const { viewportWidth, viewportHeight, fovDeg, robotYaw, markers } = params;
  if (viewportWidth <= 0 || viewportHeight <= 0 || markers.length === 0) return [];

  const cam = createCameraBasis(
    params.cameraPos,
    params.cameraLookAt,
    params.cameraUp,
    fovDeg,
    viewportWidth,
    viewportHeight,
  );
  if (!cam) return [];

  const manifest = getManifestSync(params.profileId ?? 'wheel_leg');
  const robotCtx: LiveRobotPoseContext = {
    position: params.robotWorldPos,
    yawRad: robotYaw,
    orientation: params.robotOrientation,
    gimbalYawRad: params.gimbalYawRad,
    gimbalPitchRad: params.gimbalPitchRad,
    joints: params.joints,
  };

  const results: ProjectedMarkerWireframe[] = [];

  for (const marker of markers) {
    const resolved = resolveMarkerWorldPose(marker, manifest, robotCtx);
    const anchor = projectPoint(cam, resolved.worldPos);
    if (!anchor) continue;

    if (
      anchor.x < -80 ||
      anchor.x > viewportWidth + 80 ||
      anchor.y < -80 ||
      anchor.y > viewportHeight + 80
    ) {
      continue;
    }

    const lines: ProjectedLine2D[] = [];
    const polygons: ProjectedPolygon2D[] = [];
    const axisTags: ProjectedAxisTag2D[] = [];

    appendWireframeGeometry(
      cam,
      marker,
      resolved.worldPos,
      resolved.worldQuat,
      lines,
      polygons,
      axisTags,
    );

    const alignRight = anchor.x < viewportWidth * 0.66;
    const labelX = alignRight
      ? Math.min(viewportWidth - 210, anchor.x + 38)
      : Math.max(14, anchor.x - 38);
    const labelY = Math.max(20, Math.min(viewportHeight - 28, anchor.y - 16));

    results.push({
      marker,
      anchorX: anchor.x,
      anchorY: anchor.y,
      worldXyz: resolved.pose6Dof.xyz,
      worldRpyDeg: resolved.pose6Dof.rpyDeg,
      depthM: anchor.depth,
      lines,
      polygons,
      axisTags,
      labelX,
      labelY,
      alignRight,
    });
  }

  // Deterministic vertical separation pass so callout pills never overlap
  results.sort((a, b) => a.anchorY - b.anchorY);
  const lastYBySide = { left: -100, right: -100 };
  for (const item of results) {
    const side = item.alignRight ? 'right' : 'left';
    if (item.labelY - lastYBySide[side] < 26) {
      item.labelY = Math.min(viewportHeight - 24, lastYBySide[side] + 26);
    }
    lastYBySide[side] = item.labelY;
  }

  return results;
}

function tryReadMatchingLivePose(
  profileId: string,
  robotWorldPos: Vec3Like,
  robotYaw: number,
): Pick<LiveRobotPoseContext, 'orientation' | 'gimbalYawRad' | 'gimbalPitchRad' | 'joints'> | null {
  try {
    const frame = simMasterRuntime?.session?.getLatestRenderFrame?.();
    if (!frame || !frame.robots || frame.robots.length === 0) return null;
    const target = toVec3(robotWorldPos);
    for (const r of frame.robots) {
      if (r.profileId !== profileId) continue;
      const dist = Math.hypot(
        r.position.x - target.x,
        r.position.y - target.y,
        r.position.z - target.z,
      );
      if (dist > 0.03) continue;
      const q = r.orientation;
      const rYaw = Math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y * q.y + q.z * q.z));
      const yawDiff = Math.abs(Math.atan2(Math.sin(rYaw - robotYaw), Math.cos(rYaw - robotYaw)));
      if (yawDiff > 0.04) continue;
      return {
        orientation: r.orientation,
        gimbalYawRad: r.gimbalYawRad,
        gimbalPitchRad: r.gimbalPitchRad,
        joints: r.joints,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function formatCompactCoord(v: number): string {
  const safe = Math.abs(v) < 0.005 ? 0 : v;
  const s = safe.toFixed(2);
  return safe >= 0 ? `+${s}` : s;
}

/**
 * Pure 3D->2D SVG HUD overlay rendering crisp wireframe visualizations over the 3D arena
 * viewport for all components checked in the Oscilloscope's `3D 位置指示` tab:
 * - Robot Center Origin (`base_link`): 0.38 m right-handed RGB XYZ triad
 * - FPV (16:9) & Industrial Camera (4:3): true 3D FOV frustum pyramid + optical centerline
 * - Livox MID-360: 360° scan ring + upward +52° & downward -7° vertical FOV cone ribs
 * - Armor plates: oriented 3D plate rectangle + outward normal arrow
 * - Motors / actuators: 3D rotation axis arrow + dashed rotation circle
 * - Modules (MCU / IMU / RFID / UWB / Detector): mini-XYZ triad + oriented node diamond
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
  robotOrientation,
  gimbalYawRad,
  gimbalPitchRad,
  selectedMarkerIds,
  className = '',
}: Robot3dMarkerOverlayProps) {
  const storeSelected = useSelected3dMarkers();
  const activeIds = selectedMarkerIds ?? storeSelected;

  const allMarkers = useMemo(() => resolveManifestMarkers(profileId), [profileId]);
  const originMarker = useMemo(() => createRobotOriginMarker(), []);

  const activeMarkers = useMemo(() => {
    if (activeIds.size === 0) return [];
    const list: RobotMarkerItem[] = [];
    if (activeIds.has(ROBOT_ORIGIN_MARKER_ID)) {
      list.push(originMarker);
    }
    for (const m of allMarkers) {
      if (activeIds.has(m.id)) list.push(m);
    }
    return list;
  }, [allMarkers, originMarker, activeIds]);

  const enrichedLive = useMemo(() => {
    if (
      robotOrientation !== undefined ||
      gimbalYawRad !== undefined ||
      gimbalPitchRad !== undefined
    ) {
      return {
        orientation: robotOrientation,
        gimbalYawRad,
        gimbalPitchRad,
        joints: undefined,
      };
    }
    return tryReadMatchingLivePose(profileId, robotWorldPos, robotYaw);
  }, [robotOrientation, gimbalYawRad, gimbalPitchRad, profileId, robotWorldPos, robotYaw]);

  const projected = useMemo(
    () =>
      projectRobotMarkerWireframesTo2D({
        cameraPos,
        cameraLookAt,
        cameraUp,
        fovDeg,
        viewportWidth,
        viewportHeight,
        robotWorldPos,
        robotYaw,
        profileId,
        robotOrientation: enrichedLive?.orientation,
        gimbalYawRad: enrichedLive?.gimbalYawRad,
        gimbalPitchRad: enrichedLive?.gimbalPitchRad,
        joints: enrichedLive?.joints,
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
      profileId,
      enrichedLive,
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
          const isOrigin = p.marker.shape === 'origin';
          const elbowX = p.alignRight ? p.anchorX + 16 : p.anchorX - 16;
          return (
            <g
              key={p.marker.id}
              data-marker-shape={p.marker.shape}
              data-marker-id={p.marker.id}
              data-camera-fov={p.marker.fovDeg}
              data-camera-aspect={
                p.marker.aspectRatio ? p.marker.aspectRatio.toFixed(3) : undefined
              }
            >
              {/* Translucent 3D polygons (far frustum plane, armor plate, module diamond) */}
              {p.polygons.map((poly, idx) => (
                <polygon
                  key={idx}
                  points={poly.points}
                  fill={poly.fill}
                  fillOpacity={poly.fillOpacity}
                  stroke="none"
                />
              ))}

              {/* 3D wireframe line segments */}
              {p.lines.map((ln, idx) => (
                <line
                  key={idx}
                  x1={ln.x1}
                  y1={ln.y1}
                  x2={ln.x2}
                  y2={ln.y2}
                  stroke={ln.stroke}
                  strokeWidth={ln.strokeWidth}
                  strokeOpacity={ln.opacity ?? 1}
                  strokeDasharray={ln.dashed ? '4 3' : undefined}
                  strokeLinecap="round"
                />
              ))}

              {/* Crisp center anchor reticle */}
              {isOrigin ? (
                <>
                  <circle
                    cx={p.anchorX}
                    cy={p.anchorY}
                    r={6.5}
                    fill="rgba(7, 19, 32, 0.55)"
                    stroke="#EBF8FF"
                    strokeWidth={1.5}
                  />
                  <circle cx={p.anchorX} cy={p.anchorY} r={2.3} fill="#00D4FF" />
                </>
              ) : (
                <>
                  <circle
                    cx={p.anchorX}
                    cy={p.anchorY}
                    r={5.2}
                    fill="rgba(6, 17, 30, 0.45)"
                    stroke={p.marker.color}
                    strokeWidth={1.3}
                  />
                  <circle cx={p.anchorX} cy={p.anchorY} r={2.2} fill={p.marker.color} />
                </>
              )}

              {/* Axis tip tags (X / Y / Z for robot origin) */}
              {p.axisTags.map((tag) => (
                <g key={tag.text} data-origin-axis-tip={tag.text}>
                  <circle
                    cx={tag.x}
                    cy={tag.y}
                    r={8}
                    fill="rgba(6, 17, 30, 0.85)"
                    stroke={tag.color}
                    strokeWidth={1.2}
                  />
                  <text
                    x={tag.x}
                    y={tag.y + 3.5}
                    textAnchor="middle"
                    fill={tag.color}
                    fontSize={10}
                    fontWeight={700}
                    fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                  >
                    {tag.text}
                  </text>
                </g>
              ))}

              {/* Sleek leader line to floating callout pill */}
              <polyline
                points={`${p.anchorX},${p.anchorY} ${elbowX},${p.labelY} ${p.labelX},${p.labelY}`}
                fill="none"
                stroke={p.marker.color}
                strokeOpacity={0.62}
                strokeWidth={1.05}
              />
            </g>
          );
        })}
      </svg>

      {/* Sleek, non-overlapping callout pills */}
      {projected.map((p) => {
        const [wx, wy, wz] = p.worldXyz;
        const isOrigin = p.marker.shape === 'origin';
        return (
          <div
            key={p.marker.id}
            data-marker-callout={p.marker.id}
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
            {isOrigin ? (
              <span className="font-mono text-[9.8px] text-[#8CE8FF]">base_link</span>
            ) : (
              <span className="font-mono text-[9.8px] text-[#89C8E8] tabular-nums sm-tabular">
                {formatCompactCoord(wx)}, {formatCompactCoord(wy)}, {formatCompactCoord(wz)}m
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
