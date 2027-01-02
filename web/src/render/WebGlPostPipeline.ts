import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import type { PostPipelineOptions } from './PostProcessingSettings';

export const WEBGL_PEAK_BLOOM_HIGHPASS_FRAG = /* glsl */ `
  uniform sampler2D tDiffuse;
  uniform float luminosityThreshold;
  varying vec2 vUv;

  void main() {
    vec4 texel = texture2D(tDiffuse, vUv);
    vec3 c = max(texel.rgb, vec3(0.0));
    float peak = max(c.r, max(c.g, c.b));
    float knee = max(0.001, 0.25 * luminosityThreshold);
    float soft = clamp(peak - luminosityThreshold + knee, 0.0, 2.0 * knee);
    float energy = max((soft * soft) / (4.0 * knee), peak - luminosityThreshold);
    vec3 outCol = c * (min(energy, 16.0) / max(0.001, peak));
    gl_FragColor = vec4(outCol, texel.a);
  }
`;

export const WEBGL_EMITTER_OUTPUT_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D tDiffuse;
  uniform float uGamma;
  uniform float uSaturation;
  uniform float uContrast;
  uniform float uTemperature;
  uniform float uTint;
  uniform float uExposure;

  #include <tonemapping_pars_fragment>
  #include <colorspace_pars_fragment>

  varying vec2 vUv;

  void main() {
    vec4 hdrSample = texture2D(tDiffuse, vUv);
    // Linear White Balance BEFORE tone mapping (port of backend/render/shaders/post.hlsl:297)
    vec3 wbGain = vec3(1.0 + uTemperature, 1.0 - uTint, 1.0 - uTemperature);
    vec3 hdrBalanced = max(hdrSample.rgb, vec3(0.0)) * wbGain;
    gl_FragColor = vec4(hdrBalanced, hdrSample.a);

    #ifdef LINEAR_TONE_MAPPING
      gl_FragColor.rgb = LinearToneMapping(gl_FragColor.rgb);
    #elif defined(REINHARD_TONE_MAPPING)
      gl_FragColor.rgb = ReinhardToneMapping(gl_FragColor.rgb);
    #elif defined(CINEON_TONE_MAPPING)
      gl_FragColor.rgb = CineonToneMapping(gl_FragColor.rgb);
    #elif defined(ACES_FILMIC_TONE_MAPPING)
      gl_FragColor.rgb = ACESFilmicToneMapping(gl_FragColor.rgb);
    #elif defined(AGX_TONE_MAPPING)
      gl_FragColor.rgb = AgXToneMapping(gl_FragColor.rgb);
    #elif defined(NEUTRAL_TONE_MAPPING)
      gl_FragColor.rgb = NeutralToneMapping(gl_FragColor.rgb);
    #elif defined(CUSTOM_TONE_MAPPING)
      gl_FragColor.rgb = CustomToneMapping(gl_FragColor.rgb);
    #endif

    #ifdef SRGB_TRANSFER
      gl_FragColor = sRGBTransferOETF(gl_FragColor);
    #endif

    // Match WebGPU gradedLdr emitter chroma preservation (backend/render/shaders/post.hlsl:236-243)
    // Guard pow(0.0, y) against driver NaN propagation into 5-tap RCAS.
    vec3 lin = hdrBalanced * max(uExposure, 0.0);
    float peak = max(lin.r, max(lin.g, lin.b));
    vec3 chroma = lin / max(peak, 0.0001);
    float purity = 1.0 - min(chroma.r, min(chroma.g, chroma.b));
    float emitter = smoothstep(1.1, 4.2, peak) * smoothstep(0.58, 0.94, purity);
    vec3 chromaClamped = clamp(chroma, 0.0, 1.0);
    vec3 chromaSrgb = mix(
      vec3(0.0),
      pow(max(chromaClamped, vec3(1e-6)), vec3(1.0 / 2.2)),
      step(vec3(1e-6), chromaClamped)
    );
    vec3 col = mix(gl_FragColor.rgb, chromaSrgb, emitter * 0.78);

    // GPU-native gamma, saturation & contrast matching WebGPU gradedLdr bit-for-bit
    float safeGamma = max(uGamma, 0.5);
    vec3 clampedCol = clamp(col, 0.0, 1.0);
    col = mix(
      vec3(0.0),
      pow(max(clampedCol, vec3(1e-6)), vec3(1.0 / safeGamma)),
      step(vec3(1e-6), clampedCol)
    );
    float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(lum), col, uSaturation);
    col = clamp((col - 0.5) * uContrast + 0.5, 0.0, 1.0);
    gl_FragColor.rgb = col;
  }
`;

const WEBGL_RCAS_SHADER = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uInvSize: { value: new THREE.Vector2(1 / 1280, 1 / 720) },
    uSharpness: { value: 0.0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 uInvSize;
    uniform float uSharpness;
    varying vec2 vUv;

    float rcasLuma(vec3 c) { return 0.5 * c.g + 0.25 * (c.r + c.b); }

    void main() {
      vec4 eSample = texture2D(tDiffuse, vUv);
      vec3 e = eSample.rgb;
      vec3 b = texture2D(tDiffuse, clamp(vUv - vec2(0.0, uInvSize.y), 0.0, 1.0)).rgb;
      vec3 d = texture2D(tDiffuse, clamp(vUv - vec2(uInvSize.x, 0.0), 0.0, 1.0)).rgb;
      vec3 f = texture2D(tDiffuse, clamp(vUv + vec2(uInvSize.x, 0.0), 0.0, 1.0)).rgb;
      vec3 h = texture2D(tDiffuse, clamp(vUv + vec2(0.0, uInvSize.y), 0.0, 1.0)).rgb;

      float bL = rcasLuma(b), dL = rcasLuma(d), eL = rcasLuma(e), fL = rcasLuma(f), hL = rcasLuma(h);
      float nz = 0.25 * (bL + dL + fL + hL) - eL;
      float rangeL = max(max(max(bL, dL), max(fL, hL)), eL) - min(min(min(bL, dL), min(fL, hL)), eL);
      nz = 1.0 - 0.5 * clamp(abs(nz) / max(rangeL, 1e-4), 0.0, 1.0);
      float highContrastDamp = mix(1.0, 0.42, smoothstep(0.55, 0.85, rangeL));

      vec3 mn4 = min(min(b, d), min(f, h));
      vec3 mx4 = max(max(b, d), max(f, h));
      vec3 hitMin = min(mn4, e) / max(4.0 * mx4, vec3(1e-5));
      vec3 hitMax = (1.0 - max(mx4, e)) / min(4.0 * mn4 - 4.0, vec3(-1e-5));
      vec3 lobe3 = max(-hitMin, hitMax);
      float lobe = clamp(max(lobe3.r, max(lobe3.g, lobe3.b)), -0.1875, 0.0) * uSharpness * nz * highContrastDamp;
      vec3 rawOut = (lobe * (b + d + f + h) + e) / (4.0 * lobe + 1.0);
      vec3 outCol = clamp(clamp(rawOut, min(mn4, e) - 0.015, max(mx4, e) + 0.015), 0.0, 1.0);
      gl_FragColor = vec4(outCol, eSample.a);
    }
  `,
};

export type WebGlPost = ReturnType<typeof createWebGlPost>;

/** Collect each visible material map once per handoff, excluding GPU-owned targets. */
export function pendingWebGlMaps(root: THREE.Object3D, uploaded: Set<THREE.Texture>): Set<THREE.Texture> {
  const maps = new Set<THREE.Texture>();
  root.traverseVisible(node => {
    const materials = (node as THREE.Mesh).material;
    if (!materials) return;
    for (const material of Array.isArray(materials) ? materials : [materials]) {
      for (const value of Object.values(material)) {
        if (value instanceof THREE.Texture && !value.isRenderTargetTexture && !uploaded.has(value)) maps.add(value);
      }
    }
  });
  return maps;
}

interface Imaging {
  bloomStrength: number;
  bloomThreshold: number;
  gamma: number;
  saturation: number;
  contrast: number;
  temperature: number;
  tint: number;
  exposure: number;
  rcasSharpness: number;
}

/** One independently disposable composer. Its targets always use physical pixels. */
export function createWebGlPost(
  renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera,
  bufferWidth: number, bufferHeight: number, options: PostPipelineOptions,
) {
  let width = Math.max(1, Math.floor(bufferWidth));
  let height = Math.max(1, Math.floor(bufferHeight));
  const resources: { dispose(): void }[] = [];
  const dispose = () => { for (const resource of resources.splice(0)) resource.dispose(); };
  try {
    const target = new THREE.WebGLRenderTarget(width, height, {
      type: THREE.HalfFloatType, samples: options.msaaEnabled ? 4 : 0,
    });
    resources.push(target);
    const composer = new EffectComposer(renderer, target);
    resources[0] = composer; // The composer owns both the supplied target and its clone.
    if (renderer.getPixelRatio() !== 1) composer.setPixelRatio(1);

    const bloom = new UnrealBloomPass(
      new THREE.Vector2(width, height), options.bloomStrength, options.bloomRadius, options.bloomThreshold,
    );
    resources.push(bloom);
    bloom.enabled = options.bloomEnabled !== false && options.bloomStrength > 1e-4;
    bloom.materialHighPassFilter.fragmentShader = WEBGL_PEAK_BLOOM_HIGHPASS_FRAG;
    bloom.materialHighPassFilter.needsUpdate = true;

    const output = new OutputPass();
    resources.push(output);
    const isp = {
      uGamma: { value: 1 }, uSaturation: { value: 1 }, uContrast: { value: 1 },
      uTemperature: { value: 0 }, uTint: { value: 0 }, uExposure: { value: 1 },
    };
    Object.assign(output.material.uniforms, isp);
    output.material.fragmentShader = WEBGL_EMITTER_OUTPUT_FRAG;
    output.material.needsUpdate = true;
    const rcas = new ShaderPass(WEBGL_RCAS_SHADER);
    resources.push(rcas);
    rcas.enabled = options.sharpness > 1e-4;
    rcas.uniforms.uSharpness.value = options.sharpness;
    const inverseSize = rcas.uniforms.uInvSize.value as THREE.Vector2;
    inverseSize.set(1 / width, 1 / height);
    composer.addPass(new RenderPass(scene, camera));
    composer.addPass(bloom);
    composer.addPass(output);
    composer.addPass(rcas);

    return {
      msaaEnabled: options.msaaEnabled,
      get sceneTarget() { return composer.readBuffer; },
      dispose,
      resize(w: number, h: number) {
        w = Math.max(1, Math.floor(w));
        h = Math.max(1, Math.floor(h));
        if (w === width && h === height) return;
        width = w;
        height = h;
        composer.setSize(width, height);
        inverseSize.set(1 / width, 1 / height);
      },
      warm() {
        const target = renderer.getRenderTarget();
        composer.renderToScreen = false;
        try { composer.render(); }
        finally {
          composer.renderToScreen = true;
          renderer.setRenderTarget(target);
        }
      },
      setImaging(next: Imaging) {
        bloom.strength = next.bloomStrength;
        bloom.threshold = next.bloomThreshold;
        bloom.enabled = next.bloomStrength > 1e-4;
        isp.uGamma.value = next.gamma;
        isp.uSaturation.value = next.saturation;
        isp.uContrast.value = next.contrast;
        isp.uTemperature.value = next.temperature;
        isp.uTint.value = next.tint;
        isp.uExposure.value = next.exposure;
        rcas.uniforms.uSharpness.value = next.rcasSharpness;
        rcas.enabled = next.rcasSharpness > 1e-4;
      },
      render() { composer.render(); },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
