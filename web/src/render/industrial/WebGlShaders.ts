const POST_UNIFORMS = /* glsl */ `
  precision highp float;

  uniform sampler2D tHdr;
  uniform float uExposure;
  uniform float uTemperature;
  uniform float uTint;
  uniform float uGamma;
  uniform float uSaturation;
  uniform float uContrast;
  uniform float uFlipY;
`;

const ACES_AND_SRGB = /* glsl */ `
  varying vec2 vUv;

  vec3 rrtAndOdtFit(vec3 v) {
    vec3 a = v * (v + 0.0245786) - 0.000090537;
    vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
    return a / b;
  }

  vec3 acesFilmicToneMap(vec3 color, float exposure) {
    const mat3 ACESInputMat = mat3(
      vec3(0.59719, 0.07600, 0.02840),
      vec3(0.35458, 0.90834, 0.13383),
      vec3(0.04823, 0.01566, 0.83777)
    );
    const mat3 ACESOutputMat = mat3(
      vec3( 1.60475, -0.10208, -0.00327),
      vec3(-0.53108,  1.10813, -0.07276),
      vec3(-0.07367, -0.00605,  1.07602)
    );
    vec3 c = color * (max(exposure, 0.0) / 0.6);
    c = ACESInputMat * c;
    c = rrtAndOdtFit(c);
    c = ACESOutputMat * c;
    return clamp(c, 0.0, 1.0);
  }

  vec3 linearToSrgb(vec3 c) {
    vec3 clamped = clamp(c, 0.0, 1.0);
    vec3 lo = clamped * 12.92;
    vec3 hi = 1.055 * pow(max(clamped, vec3(0.0031308)), vec3(1.0 / 2.4)) - 0.055;
    return mix(hi, lo, step(clamped, vec3(0.0031308)));
  }
`;

const EMITTER_GRADING = /* glsl */ `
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
    vec3 col = mix(srgb, chromaSrgb, emitter * 0.78);

    float safeGamma = max(uGamma, 0.5);
    col = clamp(col, 0.0, 1.0);
    col = mix(
      vec3(0.0),
      pow(max(col, vec3(1e-6)), vec3(1.0 / safeGamma)),
      step(vec3(1e-6), col)
    );
    float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(lum), col, uSaturation);
`;

export const INDUSTRIAL_POST_VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

export const INDUSTRIAL_POST_FRAGMENT_SHADER = /* glsl */ `${POST_UNIFORMS}${ACES_AND_SRGB}
  void main() {
    vec2 sampleUv = uFlipY > 0.5 ? vec2(vUv.x, 1.0 - vUv.y) : vUv;
    vec4 hdrSample = texture2D(tHdr, sampleUv);
    vec3 wbGain = vec3(1.0 + uTemperature, 1.0 - uTint, 1.0 - uTemperature);
    vec3 hdrBalanced = max(hdrSample.rgb, vec3(0.0)) * wbGain;

    vec3 toneMapped = acesFilmicToneMap(hdrBalanced, uExposure);
    vec3 srgb = linearToSrgb(toneMapped);
${EMITTER_GRADING}    col = clamp((col - 0.5) * uContrast + 0.5, 0.0, 1.0);

    gl_FragColor = vec4(col, 1.0);
  }
`;

/**
 * 4x-packed GPU BayerRG8 post-pass fragment shader for WebGL2.
 * Renders into a `(width / 4) x height` RGBA8 target where each output texel packs 4 horizontally
 * adjacent BayerRG8 samples (`even row: R0, G1, R2, G3`; `odd row: G0, B1, G2, B3`), cutting
 * GPU->CPU PCIe readback and WebSocket wire bandwidth by 4x at full resolution (e.g. 1440x1080).
 */
export const INDUSTRIAL_BAYER_POST_FRAGMENT_SHADER = /* glsl */ `${POST_UNIFORMS}  uniform float uInvWidth;
  uniform float uHeight;
${ACES_AND_SRGB}
  vec3 gradeHdr(vec3 hdrRgb) {
    vec3 wbGain = vec3(1.0 + uTemperature, 1.0 - uTint, 1.0 - uTemperature);
    vec3 hdrBalanced = max(hdrRgb, vec3(0.0)) * wbGain;
    vec3 toneMapped = acesFilmicToneMap(hdrBalanced, uExposure);
    vec3 srgb = linearToSrgb(toneMapped);
${EMITTER_GRADING}    return clamp((col - 0.5) * uContrast + 0.5, 0.0, 1.0);
  }

  void main() {
    float sampleV = uFlipY > 0.5 ? (1.0 - vUv.y) : vUv.y;
    float topDownY = uFlipY > 0.5 ? floor(vUv.y * uHeight) : floor((1.0 - vUv.y) * uHeight);
    float isOddRow = mod(topDownY, 2.0);

    vec3 c0 = gradeHdr(texture2D(tHdr, vec2(vUv.x - 1.5 * uInvWidth, sampleV)).rgb);
    vec3 c1 = gradeHdr(texture2D(tHdr, vec2(vUv.x - 0.5 * uInvWidth, sampleV)).rgb);
    vec3 c2 = gradeHdr(texture2D(tHdr, vec2(vUv.x + 0.5 * uInvWidth, sampleV)).rgb);
    vec3 c3 = gradeHdr(texture2D(tHdr, vec2(vUv.x + 1.5 * uInvWidth, sampleV)).rgb);

    vec4 evenOut = vec4(c0.r, c1.g, c2.r, c3.g);
    vec4 oddOut = vec4(c0.g, c1.b, c2.g, c3.b);
    gl_FragColor = mix(evenOut, oddOut, step(0.5, isOddRow));
  }
`;
