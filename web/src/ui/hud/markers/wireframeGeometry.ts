import type { QuatTuple as Quat, Vec3Tuple as Vec3 } from '@/contracts';
import { ARMOR_HIT_AREA } from '@/contracts/Armor';
import {
  DEG_TO_RAD,
  addVec3 as add,
  crossVec3 as cross,
  dotVec3 as dot,
  rotateVec3ByQuat,
  scaleVec3 as scale,
  subVec3 as sub,
} from '@/sim/math3d';
import type { RobotMarkerItem } from '@/ui/panels/oscilloscope/oscilloscopeTypes';
import {
  normalize,
  projectPoint,
  projectPolygon,
  projectSegment,
  type LineStyle,
  type PerspectiveCameraBasis,
  type ProjectedLine2D,
  type ProjectedPolygon2D,
} from './perspective';

export interface ProjectedAxisTag2D {
  x: number;
  y: number;
  text: string;
  color: string;
}

export interface MarkerGeometry {
  lines: ProjectedLine2D[];
  polygons: ProjectedPolygon2D[];
  axisTags: ProjectedAxisTag2D[];
}

type Axes = readonly [Vec3, Vec3, Vec3];

function stroke(color: string, width: number, opacity: number, dashed = false): LineStyle {
  return { stroke: color, strokeWidth: width, opacity, dashed };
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

/** Accumulates screen primitives in draw order, clipping each edge in camera space. */
class Wireframe {
  readonly geometry: MarkerGeometry = { lines: [], polygons: [], axisTags: [] };
  readonly axes: Axes;

  constructor(
    private readonly camera: PerspectiveCameraBasis,
    readonly origin: Vec3,
    readonly worldQuat: Quat,
  ) {
    this.axes = [
      normalize(rotateVec3ByQuat({ x: 1, y: 0, z: 0 }, worldQuat)),
      normalize(rotateVec3ByQuat({ x: 0, y: 1, z: 0 }, worldQuat)),
      normalize(rotateVec3ByQuat({ x: 0, y: 0, z: 1 }, worldQuat)),
    ];
  }

  line(a: Vec3, b: Vec3, style: LineStyle) {
    const segment = projectSegment(this.camera, a, b, style);
    if (segment) this.geometry.lines.push(segment);
  }

  face(vertices: readonly Vec3[], color: string, opacity: number) {
    const polygon = projectPolygon(this.camera, vertices, color, opacity);
    if (polygon) this.geometry.polygons.push(polygon);
  }

  tag(point: Vec3, text: string, color: string) {
    const tag = projectPoint(this.camera, point);
    if (tag) this.geometry.axisTags.push({ x: tag.x, y: tag.y, text, color });
  }

  arrowhead(tip: Vec3, [dir, orthoA, orthoB]: Axes, size: number, style: LineStyle) {
    const back = sub(tip, scale(dir, size));
    const spread = size * 0.42;
    const wings = [
      add(back, scale(orthoA, spread)),
      sub(back, scale(orthoA, spread)),
      add(back, scale(orthoB, spread)),
      sub(back, scale(orthoB, spread)),
    ];
    for (const wing of wings) this.line(tip, wing, style);
  }

  ring([xAxis, yAxis, zAxis]: Axes, radius: number, zOffset: number, steps: number, style: LineStyle) {
    const center = this.origin;
    let prev = add(add(center, scale(xAxis, radius)), scale(zAxis, zOffset));
    for (let i = 1; i <= steps; i += 1) {
      const a = (i * Math.PI * 2) / steps;
      const radial = add(scale(xAxis, Math.cos(a)), scale(yAxis, Math.sin(a)));
      const cur = add(add(center, scale(radial, radius)), scale(zAxis, zOffset));
      this.line(prev, cur, style);
      prev = cur;
    }
  }
}

function drawOrigin(frame: Wireframe) {
  const { origin, axes: [ex, ey, ez] } = frame;
  const armLen = 0.38;
  const negStub = 0.065;
  const axes: ReadonlyArray<{ basis: Axes; color: string; tag: string }> = [
    { basis: [ex, ey, ez], color: '#FF4D5E', tag: 'X' },
    { basis: [ey, ez, ex], color: '#34D399', tag: 'Y' },
    { basis: [ez, ex, ey], color: '#38BDF8', tag: 'Z' },
  ];
  for (const { basis, color, tag } of axes) {
    const [dir] = basis;
    const negPt = sub(origin, scale(dir, negStub));
    const tipPt = add(origin, scale(dir, armLen));
    frame.line(negPt, origin, stroke(color, 1.3, 0.38, true));
    frame.line(origin, tipPt, stroke(color, 2.7, 0.98));
    frame.arrowhead(tipPt, basis, 0.044, stroke(color, 2.1, 0.98));
    frame.tag(add(origin, scale(dir, armLen + 0.045)), tag, color);
  }
}

function drawCamera(frame: Wireframe, marker: RobotMarkerItem) {
  const { origin, axes: [ex, ey, ez] } = frame;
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
  frame.face(farRect, color, 0.09);

  for (const corner of farRect) {
    frame.line(origin, corner, stroke(color, 1.45, 0.78));
  }
  for (let i = 0; i < 4; i += 1) {
    const next = (i + 1) % 4;
    frame.line(nearRect[i], nearRect[next], stroke(color, 1.15, 0.52));
    frame.line(farRect[i], farRect[next], stroke(color, 1.9, 0.94));
  }

  // Top-of-frame orientation chevron on far rectangle
  const topMid = scale(add(farRect[0], farRect[1]), 0.5);
  const topNotch = add(topMid, scale(ez, 0.042));
  const topL = add(topMid, scale(camRight, -0.028));
  const topR = add(topMid, scale(camRight, 0.028));
  frame.line(topL, topNotch, stroke('#EAF9FF', 1.4, 0.85));
  frame.line(topR, topNotch, stroke('#EAF9FF', 1.4, 0.85));

  const axisTip = add(origin, scale(ex, farDist * 1.12));
  frame.line(origin, axisTip, stroke('#EAF9FF', 1.5, 0.88, true));
  frame.arrowhead(axisTip, [ex, ez, camRight], 0.032, stroke(color, 1.7, 0.95));
}

function drawLidar(frame: Wireframe, marker: RobotMarkerItem) {
  const { origin, axes: [ex, ey, ez] } = frame;
  // Livox MID-360: 360° horizontal scan ring + upward +52° & downward -7° vertical FOV cone ribs
  const [minElevDeg, maxElevDeg] = marker.lidarElevDeg ?? [-7, 52];
  const minRad = minElevDeg * DEG_TO_RAD;
  const maxRad = maxElevDeg * DEG_TO_RAD;
  const radius = 0.28;
  const teal = '#2DD4BF';
  const amber = '#FBBF24';

  // Dome normal (+Z) shaft showing tilt angle + azimuth 0° forward (+X) arrow
  const zTip = add(origin, scale(ez, 0.18));
  frame.line(origin, zTip, stroke(amber, 2.2, 0.96));
  frame.arrowhead(zTip, [ez, ex, ey], 0.028, stroke(amber, 1.8, 0.96));

  const xTip = add(origin, scale(ex, 0.31));
  frame.line(origin, xTip, stroke(teal, 1.9, 0.92));
  frame.arrowhead(xTip, [ex, ez, ey], 0.025, stroke(teal, 1.6, 0.92));

  // Horizontal scan ring and the upper and lower boundaries of the field of view.
  frame.ring(frame.axes, radius, 0, 36, stroke(teal, 2, 0.92));
  frame.ring(
    frame.axes, radius * Math.cos(maxRad), radius * Math.sin(maxRad),
    28, stroke(amber, 1.45, 0.78, true),
  );
  frame.ring(
    frame.axes, radius * Math.cos(minRad), radius * Math.sin(minRad),
    28, stroke(teal, 1.25, 0.58, true),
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
    frame.line(origin, hi, stroke(amber, 1.25, 0.62, true));
    frame.line(origin, lo, stroke(teal, 1.1, 0.48, true));
    if (i % 2 === 0) {
      frame.line(lo, mid, stroke(teal, 1.15, 0.55));
      frame.line(mid, hi, stroke(amber, 1.15, 0.55));
    }
  }
}

function drawArmor(frame: Wireframe, marker: RobotMarkerItem) {
  const { origin, axes: [ex, ey, ez] } = frame;
  const [w, h] = marker.plateSizeM ?? [ARMOR_HIT_AREA.widthM, ARMOR_HIT_AREA.heightM];
  const hw = w * 0.5;
  const hh = h * 0.5;
  const bevel = ARMOR_HIT_AREA.chamferM;
  const color = marker.color;
  const corners = [
    [hw - bevel, hh], [-hw + bevel, hh], [-hw, hh - bevel], [-hw, -hh + bevel],
    [-hw + bevel, -hh], [hw - bevel, -hh], [hw, -hh + bevel], [hw, hh - bevel],
  ].map(([x, y]) => add(add(origin, scale(ey, x)), scale(ez, y)));
  frame.face(corners, color, 0.18);
  for (let i = 0; i < corners.length; i++) {
    frame.line(corners[i], corners[(i + 1) % corners.length], stroke(color, 2, 0.95));
  }
  const normalTip = add(origin, scale(ex, 0.16));
  frame.line(origin, normalTip, stroke(color, 2.2, 0.96));
  frame.arrowhead(normalTip, frame.axes, 0.028, stroke(color, 1.8, 0.96));
}

function drawMotor(frame: Wireframe, marker: RobotMarkerItem) {
  const { origin, worldQuat } = frame;
  // Compact 3D joint rotation axis arrow + dashed circle indicator
  const localAx = marker.axisLocal ?? [0, 0, 1];
  const axis = normalize(
    rotateVec3ByQuat({ x: localAx[0], y: localAx[1], z: localAx[2] }, worldQuat),
  );
  const { u, v } = orthonormalBasis(axis);
  const color = marker.color;

  const negEnd = sub(origin, scale(axis, 0.055));
  const posEnd = add(origin, scale(axis, 0.11));
  frame.line(negEnd, posEnd, stroke(color, 2.2, 0.96));
  frame.arrowhead(posEnd, [axis, u, v], 0.024, stroke(color, 1.8, 0.96));

  const ringR = 0.052;
  frame.ring([u, v, axis], ringR, 0, 20, stroke(color, 1.45, 0.82, true));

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
  frame.arrowhead(arrowPos, [tangent, axis, inward], 0.017, stroke(color, 1.5, 0.9));
}

function drawModule(frame: Wireframe, marker: RobotMarkerItem) {
  const { origin, axes: [ex, ey, ez] } = frame;
  const arm = 0.088;
  frame.line(origin, add(origin, scale(ex, arm)), stroke('#FF5C6C', 1.7, 0.92));
  frame.line(origin, add(origin, scale(ey, arm)), stroke('#34D399', 1.7, 0.92));
  frame.line(origin, add(origin, scale(ez, arm)), stroke('#38BDF8', 1.7, 0.92));

  const d = 0.032;
  const diamond: [Vec3, Vec3, Vec3, Vec3] = [
    add(origin, scale(ex, d)),
    add(origin, scale(ey, d)),
    sub(origin, scale(ex, d)),
    sub(origin, scale(ey, d)),
  ];
  frame.face(diamond, marker.color, 0.22);
  for (let i = 0; i < 4; i += 1) {
    frame.line(diamond[i], diamond[(i + 1) % 4], stroke(marker.color, 1.5, 0.92));
  }
}

export function projectMarkerGeometry(
  camera: PerspectiveCameraBasis,
  marker: RobotMarkerItem,
  origin: Vec3,
  worldQuat: Quat,
): MarkerGeometry {
  const frame = new Wireframe(camera, origin, worldQuat);
  switch (marker.shape) {
    case 'origin':
      drawOrigin(frame);
      break;
    case 'camera-fov':
      drawCamera(frame, marker);
      break;
    case 'lidar-360':
      drawLidar(frame, marker);
      break;
    case 'armor':
      drawArmor(frame, marker);
      break;
    case 'motor':
      drawMotor(frame, marker);
      break;
    case 'module':
    default:
      drawModule(frame, marker);
  }
  return frame.geometry;
}
