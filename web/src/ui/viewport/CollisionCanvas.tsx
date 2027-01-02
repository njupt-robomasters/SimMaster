import { useEffect, useRef } from 'react';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { useAppStore } from '@/store';
import type { CollisionDebugFrame, CollisionShape } from '@/sim/physics/collisionDebug';
import { ArenaGeomType } from '@/sim/physics/arenaGeometry';
import { rotateVec3ByQuat, vec3 } from '@/sim/math3d';
import { createCameraBasis, projectPoint, type PerspectiveCameraBasis } from '../hud/markers/perspective';
import { contactPolygon, wireEdges } from '../hud/markers/collisionWireframe';

const colors = { arena: '#3aff78', ballistic: '#ffdc26', robot: '#00edff' };
type Wire = { layer: CollisionShape['layer']; edges: Float32Array };

// Transform each edge directly into camera space, clipping the near plane before dividing.
function trace(ctx: CanvasRenderingContext2D, cam: PerspectiveCameraBasis, edges: Float32Array,
  transforms: Float32Array, offset: number) {
  const p = offset + 1, m = offset + 4;
  const dx = transforms[p] - cam.camPos.x, dy = transforms[p + 1] - cam.camPos.y, dz = transforms[p + 2] - cam.camPos.z;
  const half = cam.height * cam.f * .5;
  const near = .04;
  let x0 = 0, y0 = 0, z0 = 0;
  for (let i = 0; i < edges.length; i += 3) {
    const a = edges[i], b = edges[i + 1], c = edges[i + 2];
    const x = dx + transforms[m]*a + transforms[m+1]*b + transforms[m+2]*c;
    const y = dy + transforms[m+3]*a + transforms[m+4]*b + transforms[m+5]*c;
    const z = dz + transforms[m+6]*a + transforms[m+7]*b + transforms[m+8]*c;
    let u = x*cam.right.x + y*cam.right.y + z*cam.right.z;
    let v = x*cam.up.x + y*cam.up.y + z*cam.up.z;
    let depth = x*cam.forward.x + y*cam.forward.y + z*cam.forward.z;
    if (i % 6 === 0) {
      x0 = u; y0 = v; z0 = depth;
      continue;
    }
    if (z0 < near && depth < near) continue;
    if (z0 < near || depth < near) {
      const t = (near - z0) / (depth - z0);
      const nx = x0 + t*(u-x0), ny = y0 + t*(v-y0);
      if (z0 < near) { x0 = nx; y0 = ny; z0 = near; }
      else { u = nx; v = ny; depth = near; }
    }
    const x1 = cam.width / 2 + x0*half/z0, x2 = cam.width / 2 + u*half/depth;
    const y1 = cam.height / 2 - y0*half/z0, y2 = cam.height / 2 - v*half/depth;
    if (Math.max(x1, x2) < 0 || Math.min(x1, x2) > cam.width || Math.max(y1, y2) < 0 || Math.min(y1, y2) > cam.height) continue;
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
  }
}

function draw(ctx: CanvasRenderingContext2D, wires: Wire[], packet: CollisionDebugFrame, reversed: boolean) {
  const { session } = simMasterRuntime;
  const frame = session.getLatestRenderFrame();
  const { position, target, up, fovDeg } = frame.mainCamera;
  const { canvas } = ctx;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  ctx.clearRect(0, 0, w, h);
  const cam = createCameraBasis(position, target, reversed && frame.cameraMode === 1 ? vec3(-up.x,-up.y,-up.z) : up,
    { viewportWidth: w, viewportHeight: h, fovDeg });
  if (!cam) return;
  const localVisible = frame.robots.some(r => r.isLocalPlayer);
  for (const layer of ['arena', 'ballistic', 'robot'] as const) {
    ctx.beginPath();
    ctx.strokeStyle = colors[layer];
    ctx.globalAlpha = layer === 'arena' ? .42 : .85;
    ctx.lineWidth = layer === 'ballistic' ? 1.5 : 1;
    for (let index = 0; index < wires.length; ++index) {
      const wire = wires[index];
      if (wire.layer === layer && (layer !== 'robot' || localVisible)) {
        trace(ctx, cam, wire.edges, packet.transforms, index * 13);
      }
    }
    if (layer === 'robot') {
      // Remote colliders are the active physics proxies, including live fold height.
      for (const robot of frame.robots) {
        if (robot.isLocalPlayer) continue;
        const proxy = session.getPhysicsBridge().buildRobotObstacle(robot.robotId);
        if (!proxy) continue;
        const { position: p, orientation: q } = proxy;
        const x = rotateVec3ByQuat(vec3(1,0,0), q), y = rotateVec3ByQuat(vec3(0,1,0), q), z = rotateVec3ByQuat(vec3(0,0,1), q);
        const transform = new Float32Array([0,p.x,p.y,p.z, x.x,y.x,z.x, x.y,y.y,z.y, x.z,y.z,z.z]);
        trace(ctx, cam, wireEdges({ layer, type: ArenaGeomType.Cylinder, size: [proxy.radiusM, proxy.halfHeightM, 0] }), transform, 0);
      }
    }
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = 'rgba(255,32,50,.54)';
  ctx.strokeStyle = '#ff3046';
  for (const combat of session.getCollisionTargets()) {
    if (!combat.isAlive) continue;
    for (const plate of combat.armorPlates) {
      const points = contactPolygon(combat, plate).map(p => projectPoint(cam, p));
      if (!points[0] || points.includes(null)) continue;
      ctx.beginPath();
      ctx.moveTo(points[0].x, points[0].y);
      for (const p of points.slice(1)) if (p) ctx.lineTo(p.x, p.y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
  }
}

export default function CollisionCanvas() {
  const surface = useRef<HTMLCanvasElement>(null);
  const arena = useAppStore(s => s.arenaId);
  const profile = useAppStore(s => s.selectedProfileId);
  useEffect(() => {
    const ctx = surface.current?.getContext('2d');
    if (!ctx) return;
    const bridge = simMasterRuntime.session.getPhysicsBridge();
    let scene: number | undefined;
    let wires: Wire[] = [];
    let lastRequest = -Infinity;
    const receive = (packet: CollisionDebugFrame) => {
      if (packet.shapes) {
        scene = packet.sceneId;
        wires = packet.shapes.map(shape => ({ layer: shape.layer, edges: wireEdges(shape) }));
      }
      const reversed = ctx.canvas.parentElement?.querySelector('[data-arena-viewport]')
        ?.getAttribute('data-video-orientation') === 'reversed';
      draw(ctx, wires, packet, reversed);
    };
    let raf = 0;
    const update = (time: number) => {
      if (time - lastRequest >= 1000 / 30) {
        lastRequest = time;
        bridge.requestCollisionDebug(scene, receive);
      }
      raf = requestAnimationFrame(update);
    };
    raf = requestAnimationFrame(update);
    return () => {
      cancelAnimationFrame(raf);
      bridge.stopCollisionDebug();
      ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    };
  }, [arena, profile]);
  return <canvas ref={surface} data-collision-overlay aria-hidden className="pointer-events-none absolute inset-0 w-full h-full z-[2]" />;
}
