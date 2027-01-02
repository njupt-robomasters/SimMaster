import * as THREE from 'three';

type Tsl = typeof import('three/tsl');
type ColorNode = ReturnType<Tsl['vec3']>;

// Preserve saturated light sources after ACES. The direct framebuffer path
// uses the same function as the HDR post pass without a fullscreen draw.
export function emitterColor(tsl: Tsl, lin: ColorNode, srgb: ColorNode) {
  const { clamp, float, max, min, mix, pow, smoothstep, step, vec3 } = tsl;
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
  return mix(srgb, chromaSrgb, emitter.mul(0.78));
}

export function registerEmitterMapping(library: import('three/webgpu').WebGPURenderer['library'], tsl: Tsl): void {
  const { acesFilmicToneMapping, max, vec3, sRGBTransferEOTF, sRGBTransferOETF } = tsl;
  library.addToneMapping((rgb, exposure) => {
    const linear = max(vec3(rgb), vec3(0)).mul(exposure);
    const srgb = sRGBTransferOETF(acesFilmicToneMapping(rgb, exposure));
    return sRGBTransferEOTF(emitterColor(tsl, linear, srgb));
  }, THREE.CustomToneMapping);
}

export const EMITTER_GLSL = /* glsl */ `
#ifndef SIMMASTER_EMITTER_COLOR
  #define SIMMASTER_EMITTER_COLOR
  vec3 emitterColor(vec3 lin, vec3 srgb) {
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
    return mix(srgb, chromaSrgb, emitter * 0.78);
  }
  #endif
`;

// Three r175 reserves the CustomToneMapping shader chunk for applications.
// The colour-space chunk follows it, so forward-declare both transfer functions.
export function registerWebGlEmitterMapping(): void {
  const slot = 'vec3 CustomToneMapping( vec3 color ) { return color; }';
  THREE.ShaderChunk.tonemapping_pars_fragment = THREE.ShaderChunk.tonemapping_pars_fragment.replace(slot, /* glsl */ `
    vec4 sRGBTransferOETF(in vec4 value);
    vec4 sRGBTransferEOTF(in vec4 value);
    ${EMITTER_GLSL}
    vec3 CustomToneMapping(vec3 color) {
      vec3 srgb = sRGBTransferOETF(vec4(ACESFilmicToneMapping(color), 1.0)).rgb;
      vec3 lit = emitterColor(max(color, vec3(0.0)) * toneMappingExposure, srgb);
      return sRGBTransferEOTF(vec4(lit, 1.0)).rgb;
    }
  `);
}
