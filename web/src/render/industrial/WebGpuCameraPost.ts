import type * as THREE from 'three';
import type { WebGpuOffscreenCaptureHandle } from './WebGpuFormat';

export interface WebGpuPostPassHandle {
  hdrTexture: THREE.Texture;
  exposureUniform: { value: number };
  temperatureUniform: { value: number };
  tintUniform: { value: number };
  gammaUniform: { value: number };
  saturationUniform: { value: number };
  contrastUniform: { value: number };
  invWidthUniform?: { value: number };
  heightUniform?: { value: number };
  render: (renderer: WebGpuOffscreenCaptureHandle['renderer']) => void;
  renderBayer?: (renderer: WebGpuOffscreenCaptureHandle['renderer']) => void;
  dispose: () => void;
}

export interface WebGpuTslModules {
  webgpu: typeof import('three/webgpu');
  tsl: typeof import('three/tsl');
}

/** Load TSL only on a native WebGPU device. Reuses preloaded modules synchronously to avoid frame-1 CPU HDR stalls. */
export class WebGpuCameraPost {
  private pass: WebGpuPostPassHandle | null = null;
  private cachedModules: WebGpuTslModules | null = null;
  private loading = false;
  private failed = false;
  private generation = 0;

  get(hdrTexture: THREE.Texture, modules?: WebGpuTslModules | null): WebGpuPostPassHandle | null {
    if (this.failed) return null;
    if (this.pass?.hdrTexture === hdrTexture) return this.pass;
    const readyModules = modules ?? this.cachedModules;
    if (readyModules) {
      this.cachedModules = readyModules;
      try {
        const pass = buildCameraPost(hdrTexture, readyModules.webgpu, readyModules.tsl);
        this.pass?.dispose();
        this.pass = pass;
        this.loading = false;
        return this.pass;
      } catch {
        this.failed = true;
        return null;
      }
    }
    if (this.loading) return null;
    const generation = ++this.generation;
    this.loading = true;
    void Promise.all([import('three/webgpu'), import('three/tsl')])
      .then(([webgpu, tsl]) => {
        if (generation !== this.generation) return;
        this.cachedModules = { webgpu, tsl };
        const pass = buildCameraPost(hdrTexture, webgpu, tsl);
        this.pass?.dispose();
        this.pass = pass;
      })
      .catch(() => {
        this.failed = true;
      })
      .finally(() => {
        if (generation === this.generation) this.loading = false;
      });
    return null;
  }

  disable(): void { this.failed = true; }

  reset(): void {
    this.generation++;
    this.loading = false;
    this.pass?.dispose();
    this.pass = null;
  }
}

function buildCameraPost(
  hdrTexture: THREE.Texture,
  webgpuMod: typeof import('three/webgpu'),
  tslMod: typeof import('three/tsl'),
): WebGpuPostPassHandle {
  const {
    Fn,
    acesFilmicToneMapping,
    clamp,
    dot,
    float,
    floor,
    max,
    min,
    mix,
    mod,
    pow,
    smoothstep,
    step,
    texture,
    uniform,
    uv,
    vec2,
    vec3,
    vec4,
  } = tslMod;

  const exposureUniform = uniform(0.125);
  const temperatureUniform = uniform(0.0);
  const tintUniform = uniform(0.0);
  const gammaUniform = uniform(1.0);
  const saturationUniform = uniform(1.0);
  const contrastUniform = uniform(1.0);
  const invWidthUniform = uniform(1 / 1440);
  const heightUniform = uniform(1080);

  const gradeHdrRgb = Fn(([rgb]: [ReturnType<typeof vec3>]) => {
    const wbGain = vec3(
      float(1.0).add(temperatureUniform),
      float(1.0).sub(tintUniform),
      float(1.0).sub(temperatureUniform),
    );
    const hdrBalanced = max(rgb, vec3(0.0, 0.0, 0.0)).mul(wbGain);
    const expClamped = max(exposureUniform, float(0.0));
    const toneMapped = clamp(
      acesFilmicToneMapping(hdrBalanced, expClamped),
      float(0.0),
      float(1.0),
    );
    // Safe IEC 61966-2-1 Linear->sRGB OETF (guards pow() against 0.0 in WGSL)
    const lo = toneMapped.mul(12.92);
    const hi = pow(
      max(toneMapped, vec3(0.0031308, 0.0031308, 0.0031308)),
      vec3(1.0 / 2.4),
    )
      .mul(1.055)
      .sub(0.055);
    const srgb = mix(hi, lo, step(toneMapped, vec3(0.0031308, 0.0031308, 0.0031308)));

    const lin = hdrBalanced.mul(expClamped);
    const peak = max(lin.r, max(lin.g, lin.b));
    const chroma = lin.div(max(peak, float(0.0001)));
    const purity = float(1.0).sub(min(chroma.r, min(chroma.g, chroma.b)));
    const emitter = smoothstep(float(1.1), float(4.2), peak).mul(
      smoothstep(float(0.58), float(0.94), purity),
    );
    const chromaClamped = clamp(chroma, float(0.0), float(1.0));
    const chromaSrgb = mix(
      vec3(0.0, 0.0, 0.0),
      pow(max(chromaClamped, vec3(1e-6, 1e-6, 1e-6)), vec3(1.0 / 2.2)),
      step(vec3(1e-6, 1e-6, 1e-6), chromaClamped),
    );
    let col = mix(srgb, chromaSrgb, emitter.mul(0.78));

    const safeGamma = max(gammaUniform, float(0.5));
    const clampedCol = clamp(col, float(0.0), float(1.0));
    col = mix(
      vec3(0.0, 0.0, 0.0),
      pow(max(clampedCol, vec3(1e-6, 1e-6, 1e-6)), vec3(float(1.0).div(safeGamma))),
      step(vec3(1e-6, 1e-6, 1e-6), clampedCol),
    );
    const lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(lum, lum, lum), col, saturationUniform);
    return clamp(col.sub(0.5).mul(contrastUniform).add(0.5), float(0.0), float(1.0));
  });

  const rgbaFragmentNode = Fn(() => {
    const hdrSample = texture(hdrTexture, uv());
    return vec4(gradeHdrRgb(hdrSample.rgb), float(1.0));
  })();

  const bayerFragmentNode = Fn(() => {
    const uvCoord = uv();
    const c0 = gradeHdrRgb(
      texture(hdrTexture, vec2(uvCoord.x.sub(invWidthUniform.mul(1.5)), uvCoord.y)).rgb,
    );
    const c1 = gradeHdrRgb(
      texture(hdrTexture, vec2(uvCoord.x.sub(invWidthUniform.mul(0.5)), uvCoord.y)).rgb,
    );
    const c2 = gradeHdrRgb(
      texture(hdrTexture, vec2(uvCoord.x.add(invWidthUniform.mul(0.5)), uvCoord.y)).rgb,
    );
    const c3 = gradeHdrRgb(
      texture(hdrTexture, vec2(uvCoord.x.add(invWidthUniform.mul(1.5)), uvCoord.y)).rgb,
    );
    const isOddRow = mod(floor(uvCoord.y.mul(heightUniform)), float(2.0));
    const evenOut = vec4(c0.r, c1.g, c2.r, c3.g);
    const oddOut = vec4(c0.g, c1.b, c2.g, c3.b);
    return mix(evenOut, oddOut, step(float(0.5), isOddRow));
  })();

  const rgbaMaterial = new webgpuMod.NodeMaterial();
  rgbaMaterial.name = 'SimMaster.IndustrialPostMat';
  rgbaMaterial.depthTest = false;
  rgbaMaterial.depthWrite = false;
  rgbaMaterial.fragmentNode = rgbaFragmentNode;
  rgbaMaterial.needsUpdate = true;

  const bayerMaterial = new webgpuMod.NodeMaterial();
  bayerMaterial.name = 'SimMaster.IndustrialBayerPostMat';
  bayerMaterial.depthTest = false;
  bayerMaterial.depthWrite = false;
  bayerMaterial.fragmentNode = bayerFragmentNode;
  bayerMaterial.needsUpdate = true;

  const rgbaQuadMesh = new webgpuMod.QuadMesh(rgbaMaterial);
  const bayerQuadMesh = new webgpuMod.QuadMesh(bayerMaterial);

  return {
    hdrTexture,
    exposureUniform,
    temperatureUniform,
    tintUniform,
    gammaUniform,
    saturationUniform,
    contrastUniform,
    invWidthUniform,
    heightUniform,
    render: (renderer) => {
      rgbaQuadMesh.render(renderer as unknown as InstanceType<typeof webgpuMod.WebGPURenderer>);
    },
    renderBayer: (renderer) => {
      bayerQuadMesh.render(renderer as unknown as InstanceType<typeof webgpuMod.WebGPURenderer>);
    },
    dispose: () => {
      // QuadMesh shares one geometry and one camera. The two owned materials are disposable.
      rgbaMaterial.dispose();
      bayerMaterial.dispose();
    },
  };
}
