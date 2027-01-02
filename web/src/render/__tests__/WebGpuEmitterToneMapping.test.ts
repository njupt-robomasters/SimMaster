import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { emitterColor } from '@/render/three/EmitterToneMapping';

interface Vec3Val {
  r: number;
  g: number;
  b: number;
  x: number;
  y: number;
  z: number;
  rgb: Vec3Val;
  a: ScalarVal;
  add(other: Vec3Val | ScalarVal | number): Vec3Val;
  sub(other: Vec3Val | ScalarVal | number): Vec3Val;
  mul(other: Vec3Val | ScalarVal | number): Vec3Val;
  div(other: Vec3Val | ScalarVal | number): Vec3Val;
  negate(): Vec3Val;
}

interface ScalarVal {
  v: number;
  add(other: ScalarVal | number): ScalarVal;
  sub(other: ScalarVal | number): ScalarVal;
  mul(other: ScalarVal | number): ScalarVal;
  div(other: ScalarVal | number): ScalarVal;
}

function makeScalar(v: number): ScalarVal {
  const num = (x: ScalarVal | number) => (typeof x === 'number' ? x : x.v);
  return {
    v,
    add: (o) => makeScalar(v + num(o)),
    sub: (o) => makeScalar(v - num(o)),
    mul: (o) => makeScalar(v * num(o)),
    div: (o) => makeScalar(v / num(o)),
  };
}

function makeVec3(r: number, g: number, b: number, alpha = 1): Vec3Val {
  const unpack = (o: Vec3Val | ScalarVal | number): [number, number, number] => {
    if (typeof o === 'number') return [o, o, o];
    if ('v' in o) return [o.v, o.v, o.v];
    return [o.r, o.g, o.b];
  };
  const self: Vec3Val = {
    r,
    g,
    b,
    x: r,
    y: g,
    z: b,
    get rgb() {
      return self;
    },
    a: makeScalar(alpha),
    add(o) {
      const [or, og, ob] = unpack(o);
      return makeVec3(r + or, g + og, b + ob, alpha);
    },
    sub(o) {
      const [or, og, ob] = unpack(o);
      return makeVec3(r - or, g - og, b - ob, alpha);
    },
    mul(o) {
      const [or, og, ob] = unpack(o);
      return makeVec3(r * or, g * og, b * ob, alpha);
    },
    div(o) {
      const [or, og, ob] = unpack(o);
      return makeVec3(r / or, g / og, b / ob, alpha);
    },
    negate() {
      return makeVec3(-r, -g, -b, alpha);
    },
  };
  return self;
}

function isVec3(x: unknown): x is Vec3Val {
  return typeof x === 'object' && x !== null && 'r' in x && 'g' in x && 'b' in x;
}

function asNum(x: ScalarVal | number): number {
  return typeof x === 'number' ? x : x.v;
}

function createStrictWgslTslMock() {
  let powZeroViolations = 0;

  // WGSL pow(x, y) is undefined / NaN whenever x <= 0.
  const strictPow = (base: number, exp: number): number => {
    if (base <= 0) {
      powZeroViolations += 1;
      return Number.NaN;
    }
    return Math.pow(base, exp);
  };

  const tsl = {
    Fn: (fn: () => unknown) => () => fn(),
    float: (x: number) => makeScalar(x),
    uniform: (x: number) => Object.assign(makeScalar(x), { value: x }),
    vec2: (x: ScalarVal | number, y: ScalarVal | number) => makeVec3(asNum(x), asNum(y), 0),
    vec3: (a: Vec3Val | ScalarVal | number, b?: ScalarVal | number, c?: ScalarVal | number) => {
      if (isVec3(a)) return makeVec3(a.r, a.g, a.b);
      const av = asNum(a);
      if (b === undefined) return makeVec3(av, av, av);
      return makeVec3(av, asNum(b), asNum(c ?? b));
    },
    vec4: (rgb: Vec3Val, a: ScalarVal | number) => makeVec3(rgb.r, rgb.g, rgb.b, asNum(a)),
    abs: (x: ScalarVal | number) => makeScalar(Math.abs(asNum(x))),
    dot: (a: Vec3Val, b: Vec3Val) => makeScalar(a.r * b.r + a.g * b.g + a.b * b.b),
    max: (a: Vec3Val | ScalarVal | number, b: Vec3Val | ScalarVal | number) => {
      if (isVec3(a) && isVec3(b)) {
        return makeVec3(Math.max(a.r, b.r), Math.max(a.g, b.g), Math.max(a.b, b.b));
      }
      return makeScalar(Math.max(asNum(a as ScalarVal | number), asNum(b as ScalarVal | number)));
    },
    min: (a: Vec3Val | ScalarVal | number, b: Vec3Val | ScalarVal | number) => {
      if (isVec3(a) && isVec3(b)) {
        return makeVec3(Math.min(a.r, b.r), Math.min(a.g, b.g), Math.min(a.b, b.b));
      }
      return makeScalar(Math.min(asNum(a as ScalarVal | number), asNum(b as ScalarVal | number)));
    },
    clamp: (v: Vec3Val | ScalarVal, lo: Vec3Val | ScalarVal, hi: Vec3Val | ScalarVal) => {
      if (isVec3(v)) {
        const [lr, lg, lb] = isVec3(lo) ? [lo.r, lo.g, lo.b] : [lo.v, lo.v, lo.v];
        const [hr, hg, hb] = isVec3(hi) ? [hi.r, hi.g, hi.b] : [hi.v, hi.v, hi.v];
        return makeVec3(
          Math.min(Math.max(v.r, lr), hr),
          Math.min(Math.max(v.g, lg), hg),
          Math.min(Math.max(v.b, lb), hb),
        );
      }
      return makeScalar(Math.min(Math.max(v.v, (lo as ScalarVal).v), (hi as ScalarVal).v));
    },
    step: (edge: Vec3Val | ScalarVal, x: Vec3Val | ScalarVal) => {
      if (isVec3(edge) && isVec3(x)) {
        return makeVec3(x.r >= edge.r ? 1 : 0, x.g >= edge.g ? 1 : 0, x.b >= edge.b ? 1 : 0);
      }
      return makeScalar((x as ScalarVal).v >= (edge as ScalarVal).v ? 1 : 0);
    },
    smoothstep: (e0: ScalarVal, e1: ScalarVal, x: ScalarVal) => {
      const t = Math.min(Math.max((x.v - e0.v) / (e1.v - e0.v), 0), 1);
      return makeScalar(t * t * (3 - 2 * t));
    },
    pow: (base: Vec3Val, exp: Vec3Val) =>
      makeVec3(strictPow(base.r, exp.r), strictPow(base.g, exp.g), strictPow(base.b, exp.b)),
    mix: (a: Vec3Val | ScalarVal, b: Vec3Val | ScalarVal, t: Vec3Val | ScalarVal) => {
      if (isVec3(a) && isVec3(b)) {
        const [tr, tg, tb] = isVec3(t) ? [t.r, t.g, t.b] : [t.v, t.v, t.v];
        return makeVec3(a.r + (b.r - a.r) * tr, a.g + (b.g - a.g) * tg, a.b + (b.b - a.b) * tb);
      }
      const av = (a as ScalarVal).v;
      const bv = (b as ScalarVal).v;
      const tv = (t as ScalarVal).v;
      return makeScalar(av + (bv - av) * tv);
    },
    uv: () => makeVec3(0.5, 0.5, 0),
    pass: () => ({
      getTextureNode: () => makeVec3(5.0, 0.0, 0.0),
      setResolution: vi.fn(),
      dispose: vi.fn(),
    }),
    renderOutput: (color: Vec3Val) => makeVec3(Math.min(color.r, 1), Math.min(color.g, 1), Math.min(color.b, 1), 1),
  };

  return { tsl, getPowZeroViolations: () => powZeroViolations };
}

describe('WebGPU emitterColor and post-processing WGSL pow(0, y) NaN guards', () => {
  it('never passes <= 0 channels to WGSL pow() for pure black or single-channel saturated LEDs in emitterColor', () => {
    const { tsl, getPowZeroViolations } = createStrictWgslTslMock();
    const cases: Array<[Vec3Val, Vec3Val]> = [
      [makeVec3(0, 0, 0), makeVec3(0, 0, 0)],
      [makeVec3(5.0, 0.0, 0.0), makeVec3(0.95, 0.0, 0.0)],
      [makeVec3(0.0, 0.0, 6.0), makeVec3(0.0, 0.0, 0.95)],
      [makeVec3(-0.1, 0.0, 0.0), makeVec3(0.0, 0.0, 0.0)],
    ];

    for (const [lin, srgb] of cases) {
      const out = emitterColor(tsl as never, lin as never, srgb as never) as unknown as Vec3Val;
      expect(Number.isFinite(out.r)).toBe(true);
      expect(Number.isFinite(out.g)).toBe(true);
      expect(Number.isFinite(out.b)).toBe(true);
    }
    expect(getPowZeroViolations()).toBe(0);

    // Pure black stays black; saturated red emitter preserves strong red channel with zero green/blue bleed.
    const blackOut = emitterColor(tsl as never, makeVec3(0, 0, 0) as never, makeVec3(0, 0, 0) as never) as unknown as Vec3Val;
    expect(blackOut.r).toBe(0);
    expect(blackOut.g).toBe(0);
    expect(blackOut.b).toBe(0);

    const redOut = emitterColor(tsl as never, makeVec3(5.0, 0, 0) as never, makeVec3(0.85, 0, 0) as never) as unknown as Vec3Val;
    expect(redOut.r).toBeGreaterThan(0.9);
    expect(redOut.g).toBe(0);
    expect(redOut.b).toBe(0);
  });

  it('evaluates createWebGpuPostSharpPipeline gradedLdr with zero-channel pixels without triggering WGSL pow(0, y) NaN', async () => {
    const { tsl, getPowZeroViolations } = createStrictWgslTslMock();
    let capturedOutput: Vec3Val | null = null;

    vi.resetModules();
    vi.doMock('three/tsl', () => tsl);
    vi.doMock('three/webgpu', () => ({
      PostProcessing: class {
        outputColorTransform = true;
        outputNode: unknown = null;
        needsUpdate = false;
        render() {}
        dispose() {}
      },
      RenderTarget: class {
        dispose() {}
      },
    }));
    vi.doMock('@/render/nodes/DrawingBufferGrade', () => ({
      createDrawingBufferGrade: (_webgpu: unknown, _tsl: unknown, gradedLdr: Vec3Val) => {
        capturedOutput = gradedLdr;
        return {
          gradedTexNode: gradedLdr,
          invSizeUniform: makeVec3(1 / 1280, 1 / 720, 0),
          setWarmSize: vi.fn(),
          dispose: vi.fn(),
        };
      },
    }));

    try {
      const { createWebGpuPostSharpPipeline } = await import('@/render/WebGpuNodeMaterials');
      const handle = await createWebGpuPostSharpPipeline(
        {},
        new THREE.Scene(),
        new THREE.PerspectiveCamera(),
        {
          bloomEnabled: false,
          rcasEnabled: false,
          smaaEnabled: false,
          msaaEnabled: false,
          bloomThreshold: 1.85,
          bloomStrength: 0,
          bloomRadius: 0.3,
          sharpness: 0,
        },
      );

      expect(getPowZeroViolations()).toBe(0);
      expect(capturedOutput).not.toBeNull();
      expect(Number.isFinite(capturedOutput!.r)).toBe(true);
      expect(Number.isFinite(capturedOutput!.g)).toBe(true);
      expect(Number.isFinite(capturedOutput!.b)).toBe(true);
      expect(capturedOutput!.g).toBe(0);
      expect(capturedOutput!.b).toBe(0);
      handle.disposeResources();
    } finally {
      vi.doUnmock('three/tsl');
      vi.doUnmock('three/webgpu');
      vi.doUnmock('@/render/nodes/DrawingBufferGrade');
      vi.resetModules();
    }
  });
});
