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
 * Double-buffered 32x64 RGBA `DataTexture` strip for vertical HP fill columns (`role 2, 3, 16`).
 * Ping-pong pixel buffers under one texture per strip. Its ID is part of the WebGPU
 * program cache key, so replacing the texture on damage would rebuild the render object.
 */
export interface HpDataStrip {
  width: number;
  height: number;
  buffers: [Uint8Array, Uint8Array];
  texture: THREE.DataTexture;
  activeSlot: 0 | 1;
  lastBucket: number;
}

export interface CrystalSleeveStrip {
  width: number;
  height: number;
  emissiveBuffers: [Uint8Array, Uint8Array];
  emissiveTexture: THREE.DataTexture;
  alphaBuffers: [Uint8Array, Uint8Array];
  alphaTexture: THREE.DataTexture;
  activeSlot: 0 | 1;
  lastKey: number;
}

const RUNE_WIDTH = 128;
const RUNE_HEIGHT = 64;
const RUNE_PHASES = 16;

/** Immutable CPU templates shared across both teams, separate from each blade's GPU texture. */
export interface EnergyRunePatterns {
  smallBullseye: Uint8Array;
  largeBullseye: Uint8Array;
  lockedBullseye: Uint8Array;
  completedBullseye: Uint8Array;
  lockedArm: Uint8Array;
  completedArm: Uint8Array;
  progressArms: Uint8Array[];
  lockedLargeArms: Uint8Array[];
  flowArms: Uint8Array[];
  spineOffsets: number[];
}

export interface RuneDisplay {
  texture: THREE.DataTexture;
  buffers: [Uint8Array, Uint8Array];
  activeSlot: 0 | 1;
  pattern?: Uint8Array;
  spine?: Uint8Array;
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
  const width = 32;
  const height = 64;
  const buf0 = new Uint8Array(width * height * 4);
  const buf1 = new Uint8Array(width * height * 4);
  const texture = makeLinearDataTexture(buf0, width, height);
  disposableSink.push(texture);
  return {
    width,
    height,
    buffers: [buf0, buf1],
    texture,
    activeSlot: 0,
    lastBucket: -1,
  };
}

function publishStrip(texture: THREE.DataTexture, pixels: Uint8Array): void {
  texture.image.data = pixels;
  texture.needsUpdate = true;
}

export function updateHpDataStrip(
  strip: HpDataStrip,
  fraction: number,
  withHotCore: boolean,
  team: 0 | 1,
): void {
  const clamped = THREE.MathUtils.clamp(fraction, 0, 1);
  // Owner flips also advance the buffer when a captured outpost stays at 500/1000 HP.
  const bucket = Math.round(clamped * 64) + (team === 0 ? 0 : 1000) + (withHotCore ? 2000 : 0);
  if (bucket === strip.lastBucket) return;
  strip.lastBucket = bucket;

  const nextSlot: 0 | 1 = strip.activeSlot === 0 ? 1 : 0;
  strip.activeSlot = nextSlot;
  const data = strip.buffers[nextSlot];
  const w = strip.width;
  const h = strip.height;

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

    // The vertical fill is shared by all channels. Preserve the saturated
    // perimeter around a narrow line of hot diodes on the two strip types.
    const byte = Math.round(THREE.MathUtils.clamp(lit + bleed, 0, 1) * 255);
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const lateral = Math.abs((x + 0.5) * 2 / w - 1);
      const line = withHotCore ? 0 : 1 - THREE.MathUtils.smoothstep(lateral, 0.08, 0.58);
      data[idx] = withHotCore || team === 0 ? byte : Math.round(byte * (0.05 + 0.95 * line));
      data[idx + 1] = withHotCore ? byte : Math.round(byte * (0.1 + 0.9 * line));
      data[idx + 2] = withHotCore || team === 1 ? byte : Math.round(byte * (0.04 + 0.96 * line));
      data[idx + 3] = 255;
    }
  }

  publishStrip(strip.texture, data);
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
  const emissiveTexture = makeLinearDataTexture(e0, width, height);
  const alphaTexture = makeLinearDataTexture(a0, width, height);
  disposableSink.push(emissiveTexture, alphaTexture);
  return {
    width,
    height,
    emissiveBuffers: [e0, e1],
    emissiveTexture,
    alphaBuffers: [a0, a1],
    alphaTexture,
    activeSlot: 0,
    lastKey: -1,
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
): void {
  const hpBucket = Math.round(THREE.MathUtils.clamp(hpFrac, 0, 1) * 64);
  const openBucket = Math.round(THREE.MathUtils.clamp(opening, 0, 1) * 16);
  const key = hpBucket * 17 + openBucket;
  if (key === strip.lastKey) return;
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

    const scatter = THREE.MathUtils.clamp((0.58 * lit + 0.30 * bleed + endCouple) * visScale, 0, 1);
    const eByte = Math.round(scatter * 255);

    const alphaNorm = THREE.MathUtils.clamp(
      0.24 + 0.28 * lit + 0.12 * bleed + 0.22 * endCouple,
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

  publishStrip(strip.emissiveTexture, eData);
  publishStrip(strip.alphaTexture, aData);
}

export function createRuneDisplay(disposableSink: Array<{ dispose(): void }>): RuneDisplay {
  const front = new Uint8Array(RUNE_WIDTH * RUNE_HEIGHT * 4);
  const texture = makeLinearDataTexture(front, RUNE_WIDTH, RUNE_HEIGHT);
  disposableSink.push(texture);
  return { texture, buffers: [front, new Uint8Array(front.length)], activeSlot: 0 };
}

export function updateRuneDisplay(
  display: RuneDisplay,
  pattern: Uint8Array,
  spineOffsets: readonly number[],
  spine?: Uint8Array,
): void {
  if (display.pattern === pattern && display.spine === spine) return;
  display.pattern = pattern;
  display.spine = spine;
  display.activeSlot = display.activeSlot === 0 ? 1 : 0;
  const pixels = display.buffers[display.activeSlot];
  pixels.set(pattern);
  if (spine) {
    // The active arm and locked arm share the same five-segment overlay.
    for (const i of spineOffsets) pixels[i] = pixels[i + 1] = pixels[i + 2] = spine[i];
  }
  publishStrip(display.texture, pixels);
}

export function runeFlowPhase(timeSec: number): number {
  const phase = ((timeSec * 3.2) % 1 + 1) % 1;
  return Math.floor(phase * RUNE_PHASES) % RUNE_PHASES;
}

/** Bake the 16 chevron phases and six progress levels before any arm is hit. */
export function createEnergyRunePatterns(): EnergyRunePatterns {
  const W = RUNE_WIDTH;
  const H = RUNE_HEIGHT;

  const paintStatic = (
    evaluator: (along: number, across: number, radius: number) => number,
  ): Uint8Array => {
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
    return data;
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

  const flowArms = Array.from({ length: RUNE_PHASES }, (_, phase) =>
    paintStatic((along, across, radius) => {
      if (radius < 0.155) return Math.abs(radius - 0.138) < 0.014 ? 1.0 : 0.03;
      const raw = (along + across * 0.92) * 8.0 - phase / RUNE_PHASES;
      const stripe = 1 - THREE.MathUtils.smoothstep(raw - Math.floor(raw), 0.22, 0.44);
      return 0.04 + 0.96 * stripe;
    }),
  );

  const darkArm = paintStatic(() => 0);
  const progressArms = Array.from({ length: 6 }, () => darkArm.slice());
  const lockedLargeArms = Array.from({ length: 6 }, () => lockedArm.slice());
  const spineOffsets: number[] = [];
  // RMUC §5.6.3.1 Fig. 5-20, matching props.hlsli. Only this narrow strip differs
  // between the active large and small arms at a given animation phase.
  for (let py = 0; py < H; py++) {
    const across = ((py + 0.5) / H) * RUNE_ACROSS_MAX;
    for (let px = 0; px < W; px++) {
      const along = RUNE_ALONG_MIN + ((px + 0.5) / W) * RUNE_ALONG_SPAN;
      if (along <= 0.205 || along >= 0.525 || across >= 0.028) continue;
      const i = (py * W + px) * 4;
      spineOffsets.push(i);
      const seg = (along - 0.205) / 0.064;
      for (let progress = 0; progress <= 5; progress++) {
        const lit = Math.floor(seg) < progress && seg - Math.floor(seg) < 0.83;
        progressArms[progress].fill(lit ? 255 : Math.round(0.015 * 255), i, i + 3);
        lockedLargeArms[progress].fill(lit ? 255 : Math.round(0.04 * 255), i, i + 3);
      }
    }
  }
  return {
    smallBullseye, largeBullseye, lockedBullseye, completedBullseye,
    lockedArm, completedArm, progressArms, lockedLargeArms, flowArms, spineOffsets,
  };
}
