import * as THREE from 'three';

export const RUNE_ALONG_MIN = 0.14;
export const RUNE_ALONG_SPAN = 0.76;
export const RUNE_ACROSS_MAX = 0.18;

const RUNE_TARGET_CENTER_ALONG = 0.698;
const RUNE_TARGET_RADIUS_MAX = 0.151;

/** Unified crisp emerald green matching HUD `已脱战` status (`robotRosterMeta.ts`). */
export const OUT_OF_COMBAT_GREEN_HEX = '#1CE08A';

function peakNormalizedSrgbColor(hex: string): THREE.Color {
  const c = new THREE.Color(hex);
  const peak = Math.max(c.r, c.g, c.b, 1e-6);
  return c.multiplyScalar(1 / peak);
}

// Pure saturated linear LED primaries matching backend/render/shaders/props.hlsli:75-77,
// with green LED strips unified to the HUD `已脱战` (#1CE08A) crisp emerald palette.
export const TEAM_RED = new THREE.Color(1.0, 0.006, 0.002);
export const TEAM_BLUE = new THREE.Color(0.008, 0.055, 1.0);
export const UNIFIED_GREEN_LED = peakNormalizedSrgbColor(OUT_OF_COMBAT_GREEN_HEX);
export const DART_GREEN = UNIFIED_GREEN_LED.clone();
export const CORE_ALIGN_GREEN = UNIFIED_GREEN_LED.clone();
export const WHITE = new THREE.Color(1.0, 1.0, 1.0);
export const OFF = new THREE.Color(0.0, 0.0, 0.0);

export const DIFFUSER_DARK = new THREE.Color(0.005, 0.006, 0.009);
export const CORE_UNLIT_FROSTED = new THREE.Color(0.145, 0.152, 0.165);
export const CRYSTAL_GLASS_TINT = new THREE.Color(0.055, 0.078, 0.105);

/**
 * Double-buffered 4x64 RGBA `DataTexture` strip for vertical HP fill columns (`role 2, 3, 16`).
 * Ping-ponging two pre-allocated `DataTexture` slots on bucket change triggers synchronous GPU
 * upload + bind-group refresh across Three.js WebGPU and WebGL2 with zero per-frame allocations.
 */
export interface HpDataStrip {
  width: number;
  height: number;
  buffers: [Uint8Array, Uint8Array];
  textures: [THREE.DataTexture, THREE.DataTexture];
  activeSlot: 0 | 1;
  lastBucket: number;
}

export interface CrystalSleeveStrip {
  width: number;
  height: number;
  emissiveBuffers: [Uint8Array, Uint8Array];
  emissiveTextures: [THREE.DataTexture, THREE.DataTexture];
  alphaBuffers: [Uint8Array, Uint8Array];
  alphaTextures: [THREE.DataTexture, THREE.DataTexture];
  activeSlot: 0 | 1;
  lastKey: string;
}

export interface EnergyRunePatternTextures {
  readonly textures: readonly THREE.DataTexture[];
  smallBullseye: THREE.DataTexture;
  largeBullseye: THREE.DataTexture;
  lockedBullseye: THREE.DataTexture;
  completedBullseye: THREE.DataTexture;
  lockedArm: THREE.DataTexture;
  completedArm: THREE.DataTexture;
  progressArmBuffer: Uint8Array;
  progressArmTexture: THREE.DataTexture;
  lockedLargeArmBuffer: Uint8Array;
  lockedLargeArmTexture: THREE.DataTexture;
  flowArmBuffer: Uint8Array;
  flowArmTexture: THREE.DataTexture;
  lastFlowBucket: number;
  lastLargeMode: boolean;
  lastProgress: number;
  lastSpineProgress: number;
  dispose(): void;
}

function makeLinearDataTexture(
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

export function createHpDataStrip(disposableSink: Array<{ dispose(): void }>): HpDataStrip {
  const width = 4;
  const height = 64;
  const buf0 = new Uint8Array(width * height * 4);
  const buf1 = new Uint8Array(width * height * 4);
  const tex0 = makeLinearDataTexture(buf0, width, height);
  const tex1 = makeLinearDataTexture(buf1, width, height);
  disposableSink.push(tex0, tex1);
  return {
    width,
    height,
    buffers: [buf0, buf1],
    textures: [tex0, tex1],
    activeSlot: 0,
    lastBucket: -1,
  };
}

/**
 * Redraw vertical HP fill strip into the inactive ping-pong `DataTexture` buffer and return
 * the active texture when changed (or `null` when unchanged).
 */
export function updateHpDataStrip(
  strip: HpDataStrip,
  fraction: number,
  withHotCore: boolean,
  team: 0 | 1,
): THREE.DataTexture | null {
  const clamped = THREE.MathUtils.clamp(fraction, 0, 1);
  // Encode both fraction bucket and owning team so owner flips (e.g. enemy outpost destroyed and
  // rebuilt at 500/1000 = 50% HP) ALWAYS swap the ping-pong DataTexture and refresh WebGPU bindings.
  const bucket = Math.round(clamped * 64) + (team === 0 ? 0 : 1000) + (withHotCore ? 2000 : 0);
  if (bucket === strip.lastBucket) return null;
  strip.lastBucket = bucket;

  const nextSlot: 0 | 1 = strip.activeSlot === 0 ? 1 : 0;
  strip.activeSlot = nextSlot;
  const data = strip.buffers[nextSlot];
  const w = strip.width;
  const h = strip.height;

  const base = team === 0 ? TEAM_RED : TEAM_BLUE;
  // Crisp physical inner-tube luminance tint (keeps sRGB chroma pure vivid crimson-red & electric cobalt-blue
  // instead of shifting toward coral/periwinkle under ACES + emitter chroma preservation)
  const hotR = team === 0 ? 0.0 : 0.004;
  const hotG = team === 0 ? 0.012 : 0.075;
  const hotB = team === 0 ? 0.004 : 0.0;

  for (let y = 0; y < h; y++) {
    const heightNorm = (y + 0.5) / h;
    let lit = 0;
    let bleed = 0;
    if (clamped > 0) {
      const t = THREE.MathUtils.clamp((heightNorm - (clamped - 0.018)) / 0.03, 0, 1);
      const smooth = t * t * (3 - 2 * t);
      lit = 1 - smooth;
      bleed = withHotCore
        ? Math.pow(2, -28 * Math.max(0, heightNorm - clamped)) * 0.18
        : Math.pow(2, -40 * Math.max(0, heightNorm - clamped)) * 0.08;
    }

    let rByte: number;
    let gByte: number;
    let bByte: number;
    if (withHotCore) {
      // Grayscale vertical fill + gentle waterline bleed (tinted cleanly by `material.emissive = teamCol`)
      const lvl = THREE.MathUtils.clamp(lit + bleed, 0, 1);
      const byte = Math.round(lvl * 255);
      rByte = byte;
      gByte = byte;
      bByte = byte;
    } else {
      const lvl = THREE.MathUtils.clamp(lit + bleed, 0, 1);
      const byte = Math.round(lvl * 255);
      rByte = byte;
      gByte = byte;
      bByte = byte;
    }

    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      data[idx] = rByte;
      data[idx + 1] = gByte;
      data[idx + 2] = bByte;
      data[idx + 3] = 255;
    }
  }

  const tex = strip.textures[nextSlot];
  tex.needsUpdate = true;
  return tex;
}

export function createCrystalSleeveStrip(
  disposableSink: Array<{ dispose(): void }>,
): CrystalSleeveStrip {
  const width = 4;
  const height = 64;
  const e0 = new Uint8Array(width * height * 4);
  const e1 = new Uint8Array(width * height * 4);
  const a0 = new Uint8Array(width * height * 4);
  const a1 = new Uint8Array(width * height * 4);
  const et0 = makeLinearDataTexture(e0, width, height);
  const et1 = makeLinearDataTexture(e1, width, height);
  const at0 = makeLinearDataTexture(a0, width, height);
  const at1 = makeLinearDataTexture(a1, width, height);
  disposableSink.push(et0, et1, at0, at1);
  return {
    width,
    height,
    emissiveBuffers: [e0, e1],
    emissiveTextures: [et0, et1],
    alphaBuffers: [a0, a1],
    alphaTextures: [at0, at1],
    activeSlot: 0,
    lastKey: '',
  };
}

/**
 * Redraws optical polycarbonate scatter & end-cap light-coupling maps for `Crystal sleeve` (`role 10`),
 * porting `backend/render/shaders/forward.hlsl:4-42` vertical HP fill, exponential bleed, and end-coupling.
 */
export function updateCrystalSleeveStrip(
  strip: CrystalSleeveStrip,
  hpFrac: number,
  opening: number,
): { emissiveTexture: THREE.DataTexture; alphaTexture: THREE.DataTexture } | null {
  const hpBucket = Math.round(THREE.MathUtils.clamp(hpFrac, 0, 1) * 64);
  const openBucket = Math.round(THREE.MathUtils.clamp(opening, 0, 1) * 16);
  const key = `${hpBucket}|${openBucket}`;
  if (key === strip.lastKey) return null;
  strip.lastKey = key;

  const nextSlot: 0 | 1 = strip.activeSlot === 0 ? 1 : 0;
  strip.activeSlot = nextSlot;
  const eData = strip.emissiveBuffers[nextSlot];
  const aData = strip.alphaBuffers[nextSlot];

  const level = hpBucket / 64;
  const openAmt = openBucket / 16;
  const w = strip.width;
  const h = strip.height;
  // Suppress optical scatter when petals are tightly closed so zero 1mm seam leaks show
  const visScale = THREE.MathUtils.smoothstep(openAmt, 0.0, 0.14);

  for (let y = 0; y < h; y++) {
    const heightNorm = (y + 0.5) / h;
    let lit = 0;
    let bleed = 0;
    let endCouple = 0;
    if (level > 0) {
      const t = THREE.MathUtils.clamp((heightNorm - (level - 0.015)) / 0.04, 0, 1);
      const smooth = t * t * (3 - 2 * t);
      lit = 1 - smooth;
      bleed = Math.pow(2, -5.5 * Math.max(0, heightNorm - level));
      // Restrained collar coupling keeps the bottom polycarbonate edge clean above the lower armor plate
      endCouple =
        Math.pow(2, -16 * heightNorm) * 0.22 +
        (level > 0.94 ? Math.pow(2, -16 * (1 - heightNorm)) * 0.18 : 0);
    }

    const scatter = THREE.MathUtils.clamp((0.18 * lit + 0.14 * bleed + endCouple) * visScale, 0, 1);
    const eByte = Math.round(scatter * 255);

    const alphaNorm = THREE.MathUtils.clamp(
      0.24 + 0.14 * lit + 0.08 * bleed + 0.22 * endCouple,
      0.22,
      0.72,
    );
    const aByte = Math.round(alphaNorm * 255);

    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      eData[idx] = eByte;
      eData[idx + 1] = eByte;
      eData[idx + 2] = eByte;
      eData[idx + 3] = 255;

      aData[idx] = aByte;
      aData[idx + 1] = aByte;
      aData[idx + 2] = aByte;
      aData[idx + 3] = 255;
    }
  }

  const emissiveTexture = strip.emissiveTextures[nextSlot];
  const alphaTexture = strip.alphaTextures[nextSlot];
  emissiveTexture.needsUpdate = true;
  alphaTexture.needsUpdate = true;
  return { emissiveTexture, alphaTexture };
}

/**
 * Create pre-baked + animated Energy Rune target bullseye rings & flowing chevron arrow maps
 * ported from `backend/render/shaders/props.hlsli:188-235` as pure `DataTexture`s.
 */
export function createEnergyRunePatternTextures(): EnergyRunePatternTextures {
  const W = 128;
  const H = 64;

  const paintStatic = (
    evaluator: (along: number, across: number, radius: number) => number,
  ): THREE.DataTexture => {
    const data = new Uint8Array(W * H * 4);
    for (let py = 0; py < H; py++) {
      const across = ((py + 0.5) / H) * RUNE_ACROSS_MAX;
      for (let px = 0; px < W; px++) {
        const along = RUNE_ALONG_MIN + ((px + 0.5) / W) * RUNE_ALONG_SPAN;
        const radius = Math.hypot(along - RUNE_TARGET_CENTER_ALONG, across);
        const v = THREE.MathUtils.clamp(evaluator(along, across, radius), 0, 1);
        const byte = Math.round(v * 255);
        const idx = (py * W + px) * 4;
        data[idx] = byte;
        data[idx + 1] = byte;
        data[idx + 2] = byte;
        data[idx + 3] = 255;
      }
    }
    return makeLinearDataTexture(data, W, H);
  };

  const ring = (d: number, halfWidth: number, feather = 0.004): number =>
    1 - THREE.MathUtils.smoothstep(d, Math.max(0, halfWidth - feather), halfWidth + feather);

  const smallBullseye = paintStatic((_along, _across, r) => {
    if (r > RUNE_TARGET_RADIUS_MAX) return 0;
    const centerDot = ring(r, 0.023, 0.004);
    const outerRing = ring(Math.abs(r - 0.136), 0.012, 0.004);
    return Math.max(0.015, Math.max(centerDot, outerRing));
  });

  const largeBullseye = paintStatic((along, across, r) => {
    if (r > RUNE_TARGET_RADIUS_MAX) return 0;
    const centerDot = ring(r, 0.022, 0.004);
    const innerRing = ring(Math.abs(r - 0.074), 0.010, 0.004);
    const outerRing = ring(Math.abs(r - 0.136), 0.012, 0.004);
    const cross = ring(Math.min(across, Math.abs(along - RUNE_TARGET_CENTER_ALONG)), 0.008, 0.003);
    return Math.max(0.015, Math.max(centerDot, innerRing, outerRing, cross));
  });

  const lockedBullseye = paintStatic((_along, _across, r) => {
    if (r > RUNE_TARGET_RADIUS_MAX) return 0;
    const outerRing = ring(Math.abs(r - 0.136), 0.015, 0.004);
    return Math.max(0.68, outerRing);
  });

  const completedBullseye = paintStatic((_along, _across, r) => {
    if (r > RUNE_TARGET_RADIUS_MAX) return 0;
    return 1.0;
  });

  const lockedArm = paintStatic((_along, _across, r) => {
    if (r < 0.155) return 0.72;
    return 0.75;
  });

  const completedArm = paintStatic(() => 1.0);

  const flowBuf = new Uint8Array(W * H * 4);
  const flowTex = makeLinearDataTexture(flowBuf, W, H);
  const progressBuf = new Uint8Array(W * H * 4);
  const progressTex = makeLinearDataTexture(progressBuf, W, H);
  const lockedLargeBuf = new Uint8Array(W * H * 4);
  const lockedLargeTex = makeLinearDataTexture(lockedLargeBuf, W, H);

  const textures = [
    smallBullseye, largeBullseye, lockedBullseye, completedBullseye,
    lockedArm, completedArm, progressTex, lockedLargeTex, flowTex,
  ];
  const bundle: EnergyRunePatternTextures = {
    textures,
    smallBullseye,
    largeBullseye,
    lockedBullseye,
    completedBullseye,
    lockedArm,
    completedArm,
    progressArmBuffer: progressBuf,
    progressArmTexture: progressTex,
    lockedLargeArmBuffer: lockedLargeBuf,
    lockedLargeArmTexture: lockedLargeTex,
    flowArmBuffer: flowBuf,
    flowArmTexture: flowTex,
    lastFlowBucket: -1,
    lastLargeMode: false,
    lastProgress: -1,
    lastSpineProgress: -1,
    dispose() {
      for (const texture of textures) texture.dispose();
    },
  };

  redrawEnergyRuneFlowArm(bundle, 0, false, 0);
  redrawEnergyRuneProgressSpine(bundle, 0);
  return bundle;
}

/**
 * Redraws the 5-segment Large Power Rune progress indicator (`props.hlsli:216-219`, RMUC §5.6.3.1
 * Fig. 5-20) onto both unlit (`progressArmTexture`) and locked (`lockedLargeArmTexture`) arm maps
 * only when `progress` (0..5) changes.
 */
export function redrawEnergyRuneProgressSpine(
  bundle: EnergyRunePatternTextures,
  progress: number,
): void {
  const progInt = Math.max(0, Math.min(5, Math.floor(progress)));
  if (progInt === bundle.lastSpineProgress) return;
  bundle.lastSpineProgress = progInt;

  const W = 128;
  const H = 64;
  const pData = bundle.progressArmBuffer;
  const lData = bundle.lockedLargeArmBuffer;

  for (let py = 0; py < H; py++) {
    const across = ((py + 0.5) / H) * RUNE_ACROSS_MAX;
    for (let px = 0; px < W; px++) {
      const along = RUNE_ALONG_MIN + ((px + 0.5) / W) * RUNE_ALONG_SPAN;
      const radius = Math.hypot(along - RUNE_TARGET_CENTER_ALONG, across);
      const inSpine = along > 0.205 && along < 0.525 && across < 0.028;

      let unlitV = 0;
      let lockedV = radius < 0.155 ? 0.72 : 0.75;
      if (inSpine) {
        const seg = (along - 0.205) / 0.064;
        const fracSeg = seg - Math.floor(seg);
        const litSeg = Math.floor(seg) < progInt && fracSeg < 0.83;
        unlitV = litSeg ? 1.0 : 0.015;
        lockedV = litSeg ? 1.0 : 0.04;
      }

      const pByte = Math.round(THREE.MathUtils.clamp(unlitV, 0, 1) * 255);
      const lByte = Math.round(THREE.MathUtils.clamp(lockedV, 0, 1) * 255);
      const idx = (py * W + px) * 4;
      pData[idx] = pByte;
      pData[idx + 1] = pByte;
      pData[idx + 2] = pByte;
      pData[idx + 3] = 255;

      lData[idx] = lByte;
      lData[idx + 1] = lByte;
      lData[idx + 2] = lByte;
      lData[idx + 3] = 255;
    }
  }
  bundle.progressArmTexture.needsUpdate = true;
  bundle.lockedLargeArmTexture.needsUpdate = true;
}

/**
 * Redraws the flowing outward chevron arrow stripes on active Energy Rune arms (`props.hlsli:226-227`)
 * plus the 5-segment progress indicator on Large Rune mode (`props.hlsli:216-219`) in-place via
 * `flowArmTexture.needsUpdate = true` (zero per-frame material swaps / bind-group churn).
 */
export function redrawEnergyRuneFlowArm(
  bundle: EnergyRunePatternTextures,
  timeSec: number,
  largeMode: boolean,
  progress: number,
): void {
  const phase = ((timeSec * 3.2) % 1 + 1) % 1;
  const bucket = Math.floor(phase * 16) % 16;
  const progInt = Math.max(0, Math.min(5, Math.floor(progress)));
  if (
    bucket === bundle.lastFlowBucket &&
    largeMode === bundle.lastLargeMode &&
    progInt === bundle.lastProgress
  ) {
    return;
  }
  bundle.lastFlowBucket = bucket;
  bundle.lastLargeMode = largeMode;
  bundle.lastProgress = progInt;

  const data = bundle.flowArmBuffer;
  const W = 128;
  const H = 64;
  const quantPhase = bucket / 16;

  for (let py = 0; py < H; py++) {
    const across = ((py + 0.5) / H) * RUNE_ACROSS_MAX;
    for (let px = 0; px < W; px++) {
      const along = RUNE_ALONG_MIN + ((px + 0.5) / W) * RUNE_ALONG_SPAN;
      const radius = Math.hypot(along - RUNE_TARGET_CENTER_ALONG, across);

      let v: number;
      if (largeMode && along > 0.205 && along < 0.525 && across < 0.028) {
        const seg = (along - 0.205) / 0.064;
        const fracSeg = seg - Math.floor(seg);
        v = Math.floor(seg) < progInt && fracSeg < 0.83 ? 1.0 : 0.04;
      } else if (radius < 0.155) {
        const dRing = Math.abs(radius - 0.138);
        v = dRing < 0.014 ? 1.0 : 0.03;
      } else {
        const raw = (along + across * 0.92) * 8.0 - quantPhase;
        const flow = raw - Math.floor(raw);
        const stripe = 1 - THREE.MathUtils.smoothstep(flow, 0.22, 0.44);
        v = 0.04 + 0.96 * stripe;
      }

      const byte = Math.round(THREE.MathUtils.clamp(v, 0, 1) * 255);
      const idx = (py * W + px) * 4;
      data[idx] = byte;
      data[idx + 1] = byte;
      data[idx + 2] = byte;
      data[idx + 3] = 255;
    }
  }
  bundle.flowArmTexture.needsUpdate = true;
}
