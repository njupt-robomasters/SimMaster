import * as THREE from 'three';
import { RobotLedState, type RenderRobotState } from '@/contracts';
import { OUT_OF_COMBAT_GREEN_HEX } from '../props/arenaPropTextures';
import { tagRobotDynamicCacheKey } from './RobotLights';
import type { LoadedRobotProfile } from './RobotProfile';

interface OverheadBarHandle {
  sprite: THREE.Sprite;
  canvases: [HTMLCanvasElement, HTMLCanvasElement];
  ctxs: [CanvasRenderingContext2D | null, CanvasRenderingContext2D | null];
  textures: [THREE.CanvasTexture, THREE.CanvasTexture];
  activeSlot: 0 | 1;
  lastKey: string;
}

const CONTACT_SHADOW_BASE_OPACITY = 0.54;
const CONTACT_SHADOW_FADE_HEIGHT_M = 0.35;
const CONTACT_SHADOW_FLOOR_Y_M = 0.0035;

/** Snug low-hanging overhead 3D HP bar center clearance above the turret roof (bottom edge 0.088 m, matching Native 0.082 m). */
export const OVERHEAD_BAR_ROOF_CLEARANCE_M = 0.12;
/** Compact 5.0:1 overhead 3D HP bar world dimensions (~30% sleeker than legacy 0.45 × 0.092 m). */
export const OVERHEAD_BAR_WIDTH_M = 0.32;
export const OVERHEAD_BAR_HEIGHT_M = 0.064;
/** Unified `已脱战` crisp emerald green palette (`#1CE08A`) shared by overhead bar & green LED strips. */
export const OVERHEAD_BAR_GREEN_HEX = OUT_OF_COMBAT_GREEN_HEX;
export const OVERHEAD_BAR_GREEN_BRIGHT_HEX = '#4DF2A8';
export const OVERHEAD_BAR_GREEN_BORDER = 'rgba(28, 224, 138, 0.88)';

const _tmpInvQuat = new THREE.Quaternion();

function createCanvas2D(width: number, height: number): HTMLCanvasElement {
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  return { width, height, getContext: () => null } as unknown as HTMLCanvasElement;
}

/**
 * Shared soft radial ambient-occlusion contact shadow decal texture (pure black RGB + radial alpha
 * tapering strictly to 0 before the quad edge so tires look physically planted on the PVC court).
 */
function createContactShadowTexture(): THREE.CanvasTexture {
  const size = 128;
  const canvas = createCanvas2D(size, size);
  const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;

  if (ctx && typeof ImageData !== 'undefined') {
    const img = ctx.createImageData(size, size);
    const data = img.data;
    for (let y = 0; y < size; y++) {
      const ny = ((y + 0.5) / size) * 2 - 1;
      for (let x = 0; x < size; x++) {
        const nx = ((x + 0.5) / size) * 2 - 1;
        const r = Math.hypot(nx, ny);
        let alpha = 0;
        if (r < 0.96) {
          const core = r < 0.62 ? Math.pow(1 - r / 0.62, 2.0) * 0.55 : 0;
          const penumbra = Math.pow(1 - r / 0.96, 2.4) * 0.45;
          alpha = THREE.MathUtils.clamp(core + penumbra, 0, 1);
        }
        const idx = (y * size + x) * 4;
        data[idx] = 0;
        data[idx + 1] = 0;
        data[idx + 2] = 0;
        data[idx + 3] = Math.round(alpha * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function createOverheadBar(robotId: number, isWebGpu: boolean): OverheadBarHandle {
  const mkSlot = () => {
    const canvas = createCanvas2D(320, 64);
    const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;
    return { canvas, ctx, texture };
  };
  const s0 = mkSlot();
  const s1 = mkSlot();

  const mat = new THREE.SpriteMaterial({
    map: s0.texture,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    toneMapped: false,
  });
  if (isWebGpu) tagRobotDynamicCacheKey(mat, `robot-overhead-hp:${robotId}`);
  const sprite = new THREE.Sprite(mat);
  sprite.name = 'RobotOverheadHealthBar';
  sprite.userData.isOverheadHealthBar = true;
  sprite.userData.excludeFromIndustrialCamera = true;
  // Compact 5.0:1 low-profile broadcast bar matching backend/render/shaders/overhead.hlsl proportions
  sprite.scale.set(OVERHEAD_BAR_WIDTH_M, OVERHEAD_BAR_HEIGHT_M, 1);
  sprite.renderOrder = 20;

  return {
    sprite,
    canvases: [s0.canvas, s1.canvas],
    ctxs: [s0.ctx, s1.ctx],
    textures: [s0.texture, s1.texture],
    activeSlot: 0,
    lastKey: '',
  };
}

function redrawOverheadBar(handle: OverheadBarHandle, robot: RenderRobotState): void {
  const isRespawning = robot.ledState === RobotLedState.Respawning;
  const offline =
    !isRespawning &&
    (!robot.isAlive ||
      robot.ledState === RobotLedState.CriticalOffline ||
      robot.ledState === RobotLedState.Off);
  const ratio = THREE.MathUtils.clamp(
    isRespawning ? robot.respawnProgress : robot.hpRatio,
    0,
    1,
  );
  const ratioBucket = Math.round(ratio * 100);
  const unit = robot.armorNumber;
  const key = `${robot.team}|${unit}|${ratioBucket}|${offline ? 1 : 0}|${isRespawning ? 1 : 0}|${Math.round(robot.maxHp)}`;
  if (key === handle.lastKey) return;
  handle.lastKey = key;

  const nextSlot: 0 | 1 = handle.activeSlot === 0 ? 1 : 0;
  const ctx = handle.ctxs[nextSlot];
  if (!ctx) return;
  handle.activeSlot = nextSlot;
  const canvas = handle.canvases[nextSlot];
  const nextTex = handle.textures[nextSlot];
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  const isBlue = robot.team === 'blue';
  const primary = offline
    ? '#5b6472'
    : isRespawning
      ? OVERHEAD_BAR_GREEN_HEX
      : isBlue
        ? '#1898f6'
        : '#eb343d';
  const bright = offline
    ? '#768294'
    : isRespawning
      ? OVERHEAD_BAR_GREEN_BRIGHT_HEX
      : isBlue
        ? '#52c8ff'
        : '#ff5c62';
  const border = offline
    ? 'rgba(130, 144, 165, 0.65)'
    : isRespawning
      ? OVERHEAD_BAR_GREEN_BORDER
      : isBlue
        ? 'rgba(105, 194, 250, 0.85)'
        : 'rgba(245, 112, 118, 0.85)';

  const r = 8;
  ctx.fillStyle = 'rgba(10, 15, 24, 0.88)';
  ctx.strokeStyle = border;
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.roundRect(3, 3, w - 6, h - 6, r);
  ctx.fill();
  ctx.stroke();

  const badgeX = 9;
  const badgeY = 9;
  const badgeW = 56;
  const badgeH = h - 18;
  const gradBadge = ctx.createLinearGradient(badgeX, badgeY, badgeX, badgeY + badgeH);
  gradBadge.addColorStop(0, bright);
  gradBadge.addColorStop(1, primary);
  ctx.fillStyle = gradBadge;
  ctx.beginPath();
  ctx.roundRect(badgeX, badgeY, badgeW, badgeH, 5);
  ctx.fill();

  ctx.fillStyle = offline ? '#cbd5e1' : '#ffffff';
  ctx.font = 'bold 28px ui-sans-serif, system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const badgeText = unit === 7 ? 'AI' : String(unit);
  ctx.fillText(badgeText, badgeX + badgeW * 0.5, badgeY + badgeH * 0.54);

  const trackX = 74;
  const trackY = 13;
  const trackW = w - trackX - 11;
  const trackH = h - 26;

  ctx.fillStyle = 'rgba(24, 32, 46, 0.95)';
  ctx.beginPath();
  ctx.roundRect(trackX, trackY, trackW, trackH, 4);
  ctx.fill();

  const fillW = Math.max(0, Math.round(trackW * ratio));
  if (fillW > 0) {
    const gradFill = ctx.createLinearGradient(trackX, trackY, trackX, trackY + trackH);
    gradFill.addColorStop(0, bright);
    gradFill.addColorStop(1, primary);
    ctx.fillStyle = gradFill;
    ctx.beginPath();
    ctx.roundRect(trackX, trackY, fillW, trackH, 4);
    ctx.fill();
  }

  const segments = Math.max(4, Math.min(10, Math.round(Math.max(100, robot.maxHp) / 100)));
  ctx.strokeStyle = 'rgba(8, 12, 20, 0.78)';
  ctx.lineWidth = 2.5;
  for (let i = 1; i < segments; i++) {
    const sx = trackX + (trackW * i) / segments;
    ctx.beginPath();
    ctx.moveTo(sx, trackY + 1);
    ctx.lineTo(sx, trackY + trackH - 1);
    ctx.stroke();
  }

  nextTex.needsUpdate = true;
  const mat = handle.sprite.material;
  mat.map = nextTex;
  mat.needsUpdate = true;
}

type ShadowMesh = THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;

// One plane and radial mask per rig manager. Each mesh owns a separate
// material because shadow opacity varies with chassis height.
export class RobotShadows {
  private readonly geometry = new THREE.PlaneGeometry(1, 1);
  private readonly texture = createContactShadowTexture();

  constructor() {
    this.geometry.rotateX(-Math.PI * 0.5);
  }

  createMesh(): ShadowMesh {
    const contactShadowMat = new THREE.MeshBasicMaterial({
      map: this.texture,
      transparent: true,
      opacity: CONTACT_SHADOW_BASE_OPACITY,
      blending: THREE.NormalBlending,
      depthTest: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      toneMapped: false,
    });
    const contactShadowMesh = new THREE.Mesh(this.geometry, contactShadowMat);
    contactShadowMesh.name = 'RobotContactShadow';
    contactShadowMesh.castShadow = false;
    contactShadowMesh.receiveShadow = false;
    contactShadowMesh.renderOrder = 3;
    contactShadowMesh.userData.isContactShadow = true;
    return contactShadowMesh;
  }

  dispose(): void {
    this.geometry.dispose();
    this.texture.dispose();
  }
}

export class RobotOverlays {
  private readonly bar: OverheadBarHandle;
  private readonly shadow: ShadowMesh;
  private baseHeightM = 0;
  private roofHeightM = 0.36;
  private shadowDiameterM = 0;

  constructor(
    private readonly root: THREE.Group, robotId: number, shadows: RobotShadows, isWebGpu = true,
  ) {
    this.bar = createOverheadBar(robotId, isWebGpu);
    this.shadow = shadows.createMesh();
    root.add(this.bar.sprite, this.shadow);
  }

  setProfile(profile: LoadedRobotProfile | undefined): void {
    this.baseHeightM = profile?.baseHeightM ?? 0;
    this.roofHeightM = profile?.roofHeightM ?? 0.36;
    this.shadowDiameterM = Math.max(0.42, (profile?.collisionRadiusM ?? 0.3) * 2.6);
  }

  hideBar(): void {
    this.bar.sprite.visible = false;
  }

  update(robot: RenderRobotState, hideEntireSelf: boolean, showBar: boolean): void {
    // Soft radial contact shadow decal anchored on the court floor under chassis;
    // fades smoothly over heightAboveFloor 0..0.35 m during jumps or elevated ramps.
    const heightAboveFloor = Math.max(0, this.root.position.y - this.baseHeightM);
    const shadowFade =
      1 - THREE.MathUtils.smoothstep(heightAboveFloor, 0.0, CONTACT_SHADOW_FADE_HEIGHT_M);
    const shadowOpacity = CONTACT_SHADOW_BASE_OPACITY * shadowFade;
    const showShadow = !hideEntireSelf && shadowOpacity > 0.005;
    this.shadow.visible = showShadow;
    if (showShadow) {
      this.shadow.material.opacity = shadowOpacity;
      _tmpInvQuat.copy(this.root.quaternion).invert();
      this.shadow.quaternion.copy(_tmpInvQuat);
      this.shadow.position.set(0, CONTACT_SHADOW_FLOOR_Y_M - this.root.position.y, 0).applyQuaternion(_tmpInvQuat);
      const scaleD = this.shadowDiameterM * (1 + Math.min(heightAboveFloor, CONTACT_SHADOW_FADE_HEIGHT_M) * 0.42);
      this.shadow.scale.set(scaleD, 1, scaleD);
    }

    this.bar.sprite.visible = showBar;
    if (!showBar) return;
    // Keep the label in world +Y even when the chassis tilts.
    _tmpInvQuat.copy(this.root.quaternion).invert();
    this.bar.sprite.position.set(0, this.roofHeightM + OVERHEAD_BAR_ROOF_CLEARANCE_M, 0).applyQuaternion(_tmpInvQuat);
    redrawOverheadBar(this.bar, robot);
  }

  dispose(): void {
    for (const texture of this.bar.textures) texture.dispose();
    this.bar.sprite.material.dispose();
    this.shadow.material.dispose();
  }
}
