import * as THREE from 'three';
import { RobotLedState, type RenderRobotState } from '@/contracts';
import { updateRobotArmor, type RobotArmorDisplay } from '../ArmorDisplay';
import { UNIFIED_GREEN_LED } from '../props/arenaPropTextures';

/**
 * Double-buffered 128x4 RGBA `DataTexture` strip for each robot's LI01 rear `health_bar`.
 * Ping-ponging two pre-allocated `DataTexture` slots on bucket change triggers synchronous GPU
 * upload + bind-group refresh across Three.js r175 WebGPU and WebGL2 with zero CanvasTexture
 * driver lag and zero cross-robot bind-group aliasing in multiplayer.
 */
interface RobotHealthStrip {
  width: number;
  height: number;
  buffers: [Uint8Array, Uint8Array];
  textures: [THREE.DataTexture, THREE.DataTexture];
  activeSlot: 0 | 1;
  lastKey: string;
}

/**
 * Calibrated HDR emissive drives aligned with real RMUC/RMUL photos, native `render`,
 * and Web peak-channel studio bloom (`threshold = 1.85`).
 * Keeps armor/LI01 LEDs crisp and richly saturated while restraining bloom spill so
 * adjacent chassis surfaces never wash out in neon haze.
 */
export const ROBOT_LED_EMISSIVE = {
  gameplay: {
    healthBar: 3.2,
    aux: 3.4,
    auxWhite: 3.1,
    healingWavePeak: 3.6,
  },
  aimbotPreview: {
    healthBar: 9.0,
    aux: 9.5,
    auxWhite: 8.5,
    healingWavePeak: 10.0,
  },
} as const;

// Exact linear team & LI01 indicator colors matching backend/render/shaders/props.hlsli:75-85,
// with green LI01 strip unified to the HUD `已脱战` (#1CE08A) crisp emerald palette.
const COL_TEAM_RED = new THREE.Color(1.0, 0.006, 0.002);
const COL_TEAM_BLUE = new THREE.Color(0.008, 0.055, 1.0);
const COL_REAR_YELLOW = new THREE.Color(1.0, 0.69, 0.001);
export const COL_REAR_GREEN = UNIFIED_GREEN_LED.clone();
const COL_WHITE = new THREE.Color(1.0, 1.0, 1.0);
const COL_OFF = new THREE.Color(0.0, 0.0, 0.0);
const COL_HEAT_LOCK = new THREE.Color(0xb040ff);
const COL_DIFFUSER_UNLIT = new THREE.Color(0.014, 0.016, 0.021);

export interface SpeedMonitorMount {
  mountLink: string;
  widthM?: number;
  localPose: { xyz: [number, number, number]; rpyDeg?: [number, number, number] };
}

const HEAT_LENGTH_M = 0.056;
const HEAT_WIDTH_M = 0.046;

const HEALTH_STRIP_WIDTH = 128;
const HEALTH_STRIP_HEIGHT = 4;

function makeLinearHealthStripTexture(
  data: Uint8Array,
  width: number,
  height: number,
): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.flipY = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function createRobotHealthStrip(): RobotHealthStrip {
  const byteLen = HEALTH_STRIP_WIDTH * HEALTH_STRIP_HEIGHT * 4;
  // Pre-fill both buffers to full white (100% strip coverage) so Frame 0 before first redraw
  // can never sample an all-zero transparent texture on WebGPU/WebGL2.
  const buf0 = new Uint8Array(byteLen);
  const buf1 = new Uint8Array(byteLen);
  buf0.fill(255);
  buf1.fill(255);
  const tex0 = makeLinearHealthStripTexture(buf0, HEALTH_STRIP_WIDTH, HEALTH_STRIP_HEIGHT);
  const tex1 = makeLinearHealthStripTexture(buf1, HEALTH_STRIP_WIDTH, HEALTH_STRIP_HEIGHT);
  return {
    width: HEALTH_STRIP_WIDTH,
    height: HEALTH_STRIP_HEIGHT,
    buffers: [buf0, buf1],
    textures: [tex0, tex1],
    activeSlot: 0,
    lastKey: '',
  };
}

/**
 * Isolates dynamic per-robot emissive/sprite materials in Three.js r175 WebGPU's
 * `Nodes.nodeBuilderCache` (where `RenderObject.getMaterialCacheKey()` hashes only
 * `texture.mapping`, ignoring `texture.uuid` and `material.uuid`), preventing Red and Blue
 * multiplayer robots from sharing one `NodeMaterialObserver` / `MaterialReferenceNode`.
 */
export function tagRobotDynamicCacheKey(mat: THREE.Material, tag: string): void {
  const prevCacheKey = mat.customProgramCacheKey.bind(mat);
  mat.customProgramCacheKey = () => {
    const base = prevCacheKey();
    if (!base) return tag;
    if (base.includes(tag)) return base;
    return `${tag}|${base}`;
  };
}

/**
 * Pure reference evaluator for the continuous LI01 main health strip mask,
 * matching `backend/render/shaders/props.hlsli:118-132` 1:1 (left-anchored unidirectional
 * progress bar across team HP, green healing sweep / full-supply solid green, and respawn).
 */
export function evaluateHealthStripMask(
  u: number,
  fraction: number,
  wavePhase: number,
  _unidirectional: boolean,
  uvReversed: boolean,
): number {
  const clampedFrac = THREE.MathUtils.clamp(fraction, 0, 1);
  if (clampedFrac <= 0.001) return 0;

  // lateral in [-1, +1] along link-local Z (-Z = left from behind, +Z = right from behind).
  // Always anchor at the left root (position = 0) and shrink from right to left like a progress bar.
  const lateral = uvReversed ? 1 - 2 * u : 2 * u - 1;
  const position = 0.5 + 0.5 * lateral;

  if (clampedFrac >= 0.999 && wavePhase < 0) {
    return 1;
  }

  const edge = 1 - THREE.MathUtils.smoothstep(position, clampedFrac - 0.004, clampedFrac + 0.004);
  if (edge <= 0.001) return 0;

  if (wavePhase >= 0) {
    const raw = wavePhase - position / clampedFrac;
    const sweep = raw - Math.floor(raw);
    const waveGain =
      (0.58 + 1.25 * (1 - THREE.MathUtils.smoothstep(sweep, 0.02, 0.39))) / 1.83;
    return edge * waveGain;
  }

  return edge;
}

// Each robot keeps its own pair of textures across placeholder/model swaps.
// The instance owns and disposes the material clones bound to those textures.
export class RobotLights {
  private readonly healthBarMats: THREE.MeshStandardMaterial[] = [];
  private readonly auxLedMats: THREE.MeshStandardMaterial[] = [];
  private strip: RobotHealthStrip | null = null;
  private monitor?: { lamps: THREE.Mesh[]; geometry: THREE.PlaneGeometry; material: THREE.MeshStandardMaterial };

  mountHeatStrip(
    mounts: { speedMonitor?: SpeedMonitorMount; muzzle?: SpeedMonitorMount } | undefined,
    nodes: ReadonlyMap<string, THREE.Object3D>, robotId: number, isWebGpu = true,
  ): void {
    const mount = mounts?.speedMonitor ?? mounts?.muzzle;
    if (!mount) return;
    const parent = nodes.get(mount.mountLink);
    if (!parent) return;
    const [x, y, z] = mount.localPose.xyz;
    const bore = mounts?.muzzle?.localPose.xyz ?? mount.localPose.xyz;
    const pose = new THREE.Group();
    pose.name = 'speed-monitor';
    pose.position.set(x, z, -y);
    const angles = mount.localPose.rpyDeg;
    if (angles) {
      const [roll, pitch, yaw] = angles.map(THREE.MathUtils.degToRad);
      pose.rotation.set(roll, yaw, -pitch, 'YZX');
    } else {
      pose.rotation.y = Math.atan2(bore[1], bore[0]);
    }
    // A dedicated mount locates the module center. A bare muzzle is the forward end.
    if (!mounts?.speedMonitor) pose.translateX(-HEAT_LENGTH_M / 2);
    const geometry = new THREE.PlaneGeometry(HEAT_LENGTH_M, .007);
    const material = new THREE.MeshStandardMaterial({ color: COL_DIFFUSER_UNLIT, roughness: .3 });
    if (isWebGpu) tagRobotDynamicCacheKey(material, 'speed-monitor:' + robotId);
    const lamps = [-1, 1].map(side => {
      const lamp = new THREE.Mesh(geometry, material);
      lamp.position.z = side * (mount.widthM ?? HEAT_WIDTH_M) / 2;
      lamp.rotation.y = side < 0 ? Math.PI : 0;
      pose.add(lamp);
      return lamp;
    });
    parent.add(pose);
    this.monitor = { lamps, geometry, material };
  }

  resetBindings(): void {
    this.monitor?.geometry.dispose();
    this.monitor = undefined;
    this.healthBarMats.length = 0;
    this.auxLedMats.length = 0;
    if (this.strip) this.strip.lastKey = '';
  }

  bindMaterial(
    mat: THREE.MeshStandardMaterial, group: 'health_bar' | 'aux_led', robotId: number, isWebGpu = true,
  ): void {
    const isHealth = group === 'health_bar';
    mat.color.copy(COL_DIFFUSER_UNLIT);
    mat.metalness = 0;
    mat.roughness = 0.30;
    mat.envMapIntensity = 0.22;
    mat.emissive.copy(COL_TEAM_RED);
    mat.emissiveIntensity = isHealth ? ROBOT_LED_EMISSIVE.gameplay.healthBar : ROBOT_LED_EMISSIVE.gameplay.aux;
    mat.toneMapped = true;
    mat.side = THREE.FrontSide;
    mat.polygonOffset = true;
    mat.polygonOffsetFactor = -1;
    mat.polygonOffsetUnits = -2;
    mat.needsUpdate = true;

    if (isHealth) {
      // Never let WebGPU alias a GLB placeholder to the emissive map. Install
      // the robot key before the environment hook adds its texture id.
      mat.map = mat.roughnessMap = mat.metalnessMap = null;
      if (isWebGpu) tagRobotDynamicCacheKey(mat, `robot-hp-strip:${robotId}`);
      this.strip ??= createRobotHealthStrip();
      mat.emissiveMap = this.strip.textures[this.strip.activeSlot];
      mat.needsUpdate = true;
      this.healthBarMats.push(mat);
    } else {
      this.auxLedMats.push(mat);
    }
  }

  update(
    robot: RenderRobotState, timeSec: number, previewAimbotCamera: boolean,
    armor: RobotArmorDisplay | undefined, uvReversed: boolean,
  ): void {
    const teamCol = robot.team === 'red' ? COL_TEAM_RED : COL_TEAM_BLUE;
    const state = robot.ledState;
    const palette = previewAimbotCamera
      ? ROBOT_LED_EMISSIVE.aimbotPreview
      : ROBOT_LED_EMISSIVE.gameplay;
    const baseBar = palette.healthBar;
    const baseAux = palette.aux;

    const armorOn =
      robot.isAlive && robot.hp > 0 &&
      state !== RobotLedState.Off &&
      state !== RobotLedState.CriticalOffline &&
      state !== RobotLedState.Respawning;

    if (armor) updateRobotArmor(armor, robot.armorNumber, robot.team, armorOn);
    if (this.monitor) {
      const locked = robot.isHeatLocked || robot.heatRatio >= 1;
      const fraction = locked ? 1 : THREE.MathUtils.clamp(robot.heatRatio, 0, 1);
      const { lamps, material } = this.monitor;
      material.emissive.copy(locked ? COL_HEAT_LOCK : teamCol);
      material.emissiveIntensity = armorOn ? baseBar : 0;
      for (const lamp of lamps) {
        lamp.visible = armorOn && fraction > 0;
        lamp.scale.x = fraction;
        lamp.position.x = (fraction - 1) * HEAT_LENGTH_M / 2;
      }
    }

    // The armor and LI01 strip have independent offline and respawn rules.
    const teamRailOn = robot.isAlive && state !== RobotLedState.Off;
    let auxCol = teamCol;
    let auxIntensity = teamRailOn ? baseAux : 0;
    let barCol = teamCol;
    let barIntensity = teamRailOn ? baseBar : 0;
    let barFraction = THREE.MathUtils.clamp(robot.hpRatio, 0, 1);
    let wavePhase = -1;

    switch (state) {
      case RobotLedState.Normal:
        break;

      case RobotLedState.Buff:
      case RobotLedState.Invulnerable: {
        const frequency = state === RobotLedState.Buff ? 4 : 8;
        const flashOn = ((timeSec * frequency) % 1 + 1) % 1 < 0.55;
        auxCol = flashOn ? COL_WHITE : COL_OFF;
        auxIntensity = flashOn ? palette.auxWhite : 0;
        break;
      }

      case RobotLedState.CriticalOffline:
      case RobotLedState.Penalty:
        // Both warnings are solid yellow. Only a penalty leaves the armor lit.
        auxCol = COL_REAR_YELLOW;
        auxIntensity = baseAux;
        barCol = COL_REAR_YELLOW;
        barIntensity = baseBar;
        barFraction = 1.0;
        break;

      case RobotLedState.Off:
        auxCol = COL_OFF;
        auxIntensity = 0;
        barCol = COL_OFF;
        barIntensity = 0;
        barFraction = 0;
        break;

      case RobotLedState.Warning:
        auxCol = COL_REAR_YELLOW;
        auxIntensity = baseAux;
        break;

      case RobotLedState.Healing:
        // Full supply is steady. Partial recovery sweeps every 1.1 seconds.
        auxCol = COL_REAR_GREEN;
        auxIntensity = baseAux;
        barCol = COL_REAR_GREEN;
        if (barFraction >= 0.999) {
          barFraction = 1.0;
          barIntensity = baseBar;
          wavePhase = -1;
        } else {
          barIntensity = palette.healingWavePeak;
          wavePhase = ((timeSec / 1.1) % 1 + 1) % 1;
        }
        break;

      case RobotLedState.Respawning:
        auxCol = COL_REAR_GREEN;
        auxIntensity = baseAux;
        barCol = COL_REAR_GREEN;
        barIntensity = baseBar;
        barFraction = THREE.MathUtils.clamp(robot.respawnProgress, 0, 1);
        break;
    }

    for (const mat of this.auxLedMats) {
      mat.emissive.copy(auxCol);
      mat.emissiveIntensity = auxIntensity;
      if (auxIntensity > 0) {
        mat.color.copy(auxCol).multiplyScalar(0.16);
      } else {
        mat.color.copy(COL_DIFFUSER_UNLIT);
      }
    }

    for (const mat of this.healthBarMats) {
      mat.emissive.copy(barCol);
      mat.emissiveIntensity = barFraction > 0.001 ? barIntensity : 0;
      // Keep unlit strip sections dark smoked acrylic; lit regions glow via emissive * emissiveMap
      mat.color.copy(COL_DIFFUSER_UNLIT);
    }

    this.redrawHealthStrip(barFraction, wavePhase, uvReversed);
  }

  private redrawHealthStrip(fraction: number, wavePhase: number, uvReversed: boolean): void {
    const strip = this.strip;
    if (!strip) return;

    const fracBucket = Math.round(THREE.MathUtils.clamp(fraction, 0, 1) * 100);
    const waveBucket = wavePhase >= 0 ? Math.round(wavePhase * 32) % 32 : -1;
    const key = `${fracBucket}|${waveBucket}|${uvReversed ? 1 : 0}`;
    if (key === strip.lastKey) return;
    strip.lastKey = key;

    const nextSlot: 0 | 1 = strip.activeSlot === 0 ? 1 : 0;
    strip.activeSlot = nextSlot;
    const data = strip.buffers[nextSlot];
    const w = strip.width;
    const h = strip.height;
    const quantFrac = fracBucket / 100;
    const quantWave = waveBucket >= 0 ? waveBucket / 32 : -1;

    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      const mask = evaluateHealthStripMask(u, quantFrac, quantWave, true, uvReversed);
      const byte = Math.round(THREE.MathUtils.clamp(mask, 0, 1) * 255);
      for (let y = 0; y < h; y++) {
        const idx = (y * w + x) * 4;
        data[idx] = byte;
        data[idx + 1] = byte;
        data[idx + 2] = byte;
        data[idx + 3] = 255;
      }
    }

    const nextTex = strip.textures[nextSlot];
    nextTex.needsUpdate = true;
    for (const mat of this.healthBarMats) {
      mat.emissiveMap = nextTex;
      mat.needsUpdate = true;
    }
  }

  dispose(): void {
    if (!this.strip) return;
    for (const texture of this.strip.textures) texture.dispose();
    this.strip = null;
  }
}
