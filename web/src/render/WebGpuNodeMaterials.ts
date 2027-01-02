import type { PostPipelineOptions } from './PostProcessingSettings';
import * as THREE from 'three';
import { createDrawingBufferGrade } from './nodes/DrawingBufferGrade';

export {
  createWebGpuFloorPrintMaterial, createWebGpuLabGridMaterial, createWebGpuLabSkyMaterial,
} from './nodes/ArenaNodeMaterials';

export interface WebGpuPostSharpPipelineHandle {
  postProcessing: { render(): unknown; dispose?: () => void };
  scenePass: { dispose?: () => void };
  warm(width: number, height: number, scale: number): void;
  disposeResources(): void;
  bloomStrengthUniform: { value: number };
  bloomThresholdUniform: { value: number };
  bloomRadiusUniform: { value: number };
  contrastUniform: { value: number };
  saturationUniform: { value: number };
  gammaUniform: { value: number };
  temperatureUniform: { value: number };
  tintUniform: { value: number };
  exposureUniform: { value: number };
  sharpnessUniform: { value: number };
  bloomEnabled?: boolean;
  rcasEnabled?: boolean;
  msaaEnabled: boolean;
  smaaEnabled: boolean;
}

/**
 * Full drawing-buffer-resolution WebGPU post-processing pipeline:
 *   1. `PassNode` (4x hardware MSAA when enabled) at exact `width * pixelRatio`
 *   2. Tight HDR `BloomNode`
 *   3. Custom `DrawingBufferPassNode` (replaces Three.js `RTTNode` whose `autoSize` freezes after frame 1!)
 *      running ACES Filmic + native `post.hlsl:236-243` emitter chroma preservation + GPU contrast/sat/gamma
 *   4. Optional full-resolution `SMAANode` (for A/B testing vs pure 4x MSAA)
 *   5. 5-tap AMD FSR 1.0 RCAS (port of native `backend/render/shaders/post.hlsl:126-152`) directly in the final
 *      PostProcessing quad — restores crisp fine detail with strict local `[min, max]` anti-ringing clamping.
 */
export async function createWebGpuPostSharpPipeline(
  renderer: unknown,
  scene: THREE.Scene,
  camera: THREE.Camera,
  options: PostPipelineOptions,
): Promise<WebGpuPostSharpPipelineHandle> {
  const bloomEnabled = options.bloomEnabled !== false;
  const rcasEnabled = options.rcasEnabled !== false && options.sharpness > 1e-4;
  const smaaEnabled = Boolean(options.smaaEnabled && options.msaaEnabled);
  const [webgpuMod, tslMod, bloomMod, smaaMod] = await Promise.all([
    import('three/webgpu'),
    import('three/tsl'),
    bloomEnabled ? import('three/examples/jsm/tsl/display/BloomNode.js') : Promise.resolve(null),
    smaaEnabled ? import('three/examples/jsm/tsl/display/SMAANode.js') : Promise.resolve(null),
  ]);

  const {
    Fn,
    abs,
    clamp,
    dot,
    float,
    max,
    min,
    mix,
    pass,
    pow,
    renderOutput,
    smoothstep,
    step,
    uniform,
    uv,
    vec2,
    vec3,
    vec4,
  } = tslMod;

  const gpu = renderer as InstanceType<typeof webgpuMod.WebGPURenderer>;
  const postProcessing = new webgpuMod.PostProcessing(gpu);
  postProcessing.outputColorTransform = false;

  const scenePass = pass(scene, camera, {
    samples: options.msaaEnabled ? 4 : 0,
  });
  const scenePassColor = scenePass.getTextureNode('output');

  // Peak-channel soft-knee excess extractor (port of backend/render/shaders/post.hlsl:205-208)
  // Avoids Rec.709 luminance() attenuation that killed pure Red/Blue LED bloom, while keeping
  // diffuse white paint (~1.02) and concrete decks (~0.55) strictly below knee start (1.3875).
  const bloomThresholdUniform = uniform(options.bloomThreshold);
  const bloomNode = bloomEnabled && bloomMod
    ? bloomMod.bloom(
        Fn(() => {
          const texel = scenePassColor;
          const c = max(texel.rgb, vec3(0.0, 0.0, 0.0));
          const peak = max(c.r, max(c.g, c.b));
          const knee = max(float(0.001), bloomThresholdUniform.mul(0.25));
          const soft = clamp(peak.sub(bloomThresholdUniform).add(knee), float(0.0), knee.mul(2.0));
          const energy = max(soft.mul(soft).div(knee.mul(4.0)), peak.sub(bloomThresholdUniform));
          const scale = min(energy, float(16.0)).div(max(float(0.001), peak));
          return vec4(c.mul(scale), texel.a);
        })(),
        options.bloomStrength,
        options.bloomRadius,
        -1.0,
      )
    : null;
  const bloomStrengthUniform = bloomNode ? bloomNode.strength : uniform(0.0);
  const bloomRadiusUniform = bloomNode ? bloomNode.radius : uniform(options.bloomRadius);
  if (bloomNode) {
    // Skip all 5-level blur & composite passes when bloomStrength is effectively zero.
    const rawUpdateBefore = bloomNode.updateBefore.bind(bloomNode);
    bloomNode.updateBefore = (frame) => {
      if (bloomStrengthUniform.value <= 1e-4) return;
      rawUpdateBefore(frame);
    };
  }
  const temperatureUniform = uniform(0.0);
  const tintUniform = uniform(0.0);
  const exposureUniform = uniform(1.0);
  const contrastUniform = uniform(1.0);
  const saturationUniform = uniform(1.0);
  const gammaUniform = uniform(1.0);
  const sharpnessUniform = uniform(options.sharpness);

  // Linear White Balance BEFORE tone mapping (port of backend/render/shaders/post.hlsl:297)
  const wbGain = vec3(
    float(1.0).add(temperatureUniform),
    float(1.0).sub(tintUniform),
    float(1.0).sub(temperatureUniform),
  );
  const bloomActive = step(float(1e-4), bloomStrengthUniform);
  const hdrCombined = bloomNode ? scenePassColor.add(bloomNode.mul(bloomActive)) : scenePassColor;
  const hdrBalanced = vec4(
    max(hdrCombined.rgb, vec3(0.0, 0.0, 0.0)).mul(wbGain),
    hdrCombined.a,
  );
  const ldrOutput = renderOutput(hdrBalanced);

  // Port of backend/render/shaders/post.hlsl:236-243 emitter chroma preservation + GPU imaging grade
  const gradedLdr = Fn(() => {
    const lin = max(hdrBalanced.rgb, vec3(0.0, 0.0, 0.0)).mul(max(exposureUniform, float(0.0)));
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
    let col = mix(ldrOutput.rgb, chromaSrgb, emitter.mul(0.78));

    // GPU-native gamma, saturation & contrast (bit-for-bit aligned with WebGL2 OutputPass)
    const safeGamma = max(gammaUniform, float(0.5));
    const clampedCol = clamp(col, float(0.0), float(1.0));
    col = mix(
      vec3(0.0, 0.0, 0.0),
      pow(max(clampedCol, vec3(1e-6, 1e-6, 1e-6)), vec3(float(1.0).div(safeGamma))),
      step(vec3(1e-6, 1e-6, 1e-6), clampedCol),
    );
    const lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(lum, lum, lum), col, saturationUniform);
    col = clamp(col.sub(0.5).mul(contrastUniform).add(0.5), float(0.0), float(1.0));
    return vec4(col, ldrOutput.a);
  })();

  const grade = createDrawingBufferGrade(webgpuMod, tslMod, gradedLdr);
  const { gradedTexNode, invSizeUniform } = grade;

  // Full-drawing-buffer SMAA pass when enabled (Ultra + MSAA) for razor-smooth HDR-resolved LED edges
  const smaaNode =
    smaaEnabled && smaaMod ? smaaMod.smaa(gradedTexNode) : null;
  const rcasSourceTexNode = smaaNode ? smaaNode.getTextureNode() : gradedTexNode;

  // 5-tap AMD FSR 1.0 RCAS (port of backend/render/shaders/post.hlsl:146-166)
  // Skipped completely when rcasEnabled is false (e.g. Hikvision industrial camera preview).
  if (rcasEnabled) {
    const rcasPass = Fn(() => {
      const uvCoord = uv();
      const dx = vec2(invSizeUniform.x, float(0.0));
      const dy = vec2(float(0.0), invSizeUniform.y);

      const eSample = rcasSourceTexNode.sample(uvCoord);
      const e = eSample.rgb;
      const b = rcasSourceTexNode.sample(clamp(uvCoord.sub(dy), vec2(0.0, 0.0), vec2(1.0, 1.0))).rgb;
      const d = rcasSourceTexNode.sample(clamp(uvCoord.sub(dx), vec2(0.0, 0.0), vec2(1.0, 1.0))).rgb;
      const f = rcasSourceTexNode.sample(clamp(uvCoord.add(dx), vec2(0.0, 0.0), vec2(1.0, 1.0))).rgb;
      const h = rcasSourceTexNode.sample(clamp(uvCoord.add(dy), vec2(0.0, 0.0), vec2(1.0, 1.0))).rgb;

      const lumaW = vec3(0.25, 0.5, 0.25);
      const bL = dot(b, lumaW);
      const dL = dot(d, lumaW);
      const eL = dot(e, lumaW);
      const fL = dot(f, lumaW);
      const hL = dot(h, lumaW);

      const nzRaw = bL.add(dL).add(fL).add(hL).mul(0.25).sub(eL);
      const maxL = max(max(max(bL, dL), max(fL, hL)), eL);
      const minL = min(min(min(bL, dL), min(fL, hL)), eL);
      const rangeL = max(maxL.sub(minL), float(1e-4));
      const nz = float(1.0).sub(clamp(abs(nzRaw).div(rangeL), float(0.0), float(1.0)).mul(0.5));
      const highContrastDamp = mix(
        float(1.0),
        float(0.42),
        smoothstep(float(0.55), float(0.85), rangeL),
      );

      const mn4 = min(min(b, d), min(f, h));
      const mx4 = max(max(b, d), max(f, h));
      const hitMin = min(mn4, e).div(max(mx4.mul(4.0), vec3(1e-5, 1e-5, 1e-5)));
      const hitMax = vec3(1.0, 1.0, 1.0)
        .sub(max(mx4, e))
        .div(min(mn4.mul(4.0).sub(4.0), vec3(-1e-5, -1e-5, -1e-5)));
      const lobe3 = max(hitMin.negate(), hitMax);
      const lobePeak = max(lobe3.r, max(lobe3.g, lobe3.b));
      const lobe = clamp(lobePeak, float(-0.1875), float(0.0))
        .mul(sharpnessUniform)
        .mul(nz)
        .mul(highContrastDamp);

      const rawOut = b.add(d).add(f).add(h).mul(lobe).add(e).div(lobe.mul(4.0).add(1.0));
      const outRgb = clamp(
        clamp(rawOut, min(mn4, e).sub(0.015), max(mx4, e).add(0.015)),
        float(0.0),
        float(1.0),
      );
      return vec4(outRgb, eSample.a);
    })();
    postProcessing.outputNode = rcasPass;
  } else {
    postProcessing.outputNode = rcasSourceTexNode;
  }
  postProcessing.needsUpdate = true;

  return {
    postProcessing,
    scenePass,
    warm(width, height, scale) {
      // Warm the full scene pass at the future resolution without resizing or
      // drawing over the live canvas. Only the last fullscreen quad is tiny.
      const temporary = new webgpuMod.RenderTarget(4, 4, { type: webgpuMod.HalfFloatType, depthBuffer: false });
      const previous = gpu.getRenderTarget();
      const mapping = gpu.toneMapping;
      const outputSpace = gpu.outputColorSpace;
      const xr = gpu.xr.enabled;
      try {
        scenePass.setResolution(scale);
        grade.setWarmSize({ width, height });
        gpu.setRenderTarget(temporary);
        postProcessing.render();
      } finally {
        grade.setWarmSize(undefined);
        scenePass.setResolution(1);
        gpu.setRenderTarget(previous);
        gpu.toneMapping = mapping;
        gpu.outputColorSpace = outputSpace;
        gpu.xr.enabled = xr;
        temporary.dispose();
      }
    },
    disposeResources() {
      grade.dispose();
      smaaNode?.dispose?.();
      bloomNode?.dispose?.();
      scenePass.dispose?.();
      postProcessing.dispose?.();
    },
    bloomStrengthUniform,
    bloomThresholdUniform,
    bloomRadiusUniform,
    contrastUniform,
    saturationUniform,
    gammaUniform,
    temperatureUniform,
    tintUniform,
    exposureUniform,
    sharpnessUniform,
    bloomEnabled,
    rcasEnabled,
    msaaEnabled: options.msaaEnabled,
    smaaEnabled,
  };
}
