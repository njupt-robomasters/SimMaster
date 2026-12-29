import type { PostPipelineOptions } from './PostProcessingSettings';
import * as THREE from 'three';

/**
 * Lazy-loaded Three.js WebGPU / TSL (`three/webgpu` + `three/tsl`) node material factories.
 * Imported dynamically ONLY when WebGPU is active so WebGL2 & headless Node tests incur zero overhead.
 */

// ACES-calibrated linear scene colors that display as exact sRGB #384557 (horizon) -> #142031 (zenith)
// matching native backend/render/shaders/post.hlsl & 06-native-arena-lab-flat.png with zero horizon seam.
const LAB_HORIZON_COL = new THREE.Color(0x444f5c);
const LAB_ZENITH_COL = new THREE.Color(0x2a3544);

/**
 * Analytic `fwidth()` infinite anti-aliased 1m/5m calibration grid for `lab_flat` on WebGPU.
 * Matches `backend/render/shaders/material.hlsli:158-194` & `06-native-arena-lab-flat.png` with shadow receiving
 * and seamless radial fog blend into the `#384557` horizon.
 */
export async function createWebGpuLabGridMaterial(): Promise<THREE.Material> {
  const [webgpu, tsl] = await Promise.all([import('three/webgpu'), import('three/tsl')]);
  const {
    Fn,
    abs,
    cameraPosition,
    clamp,
    color,
    float,
    floor,
    fract,
    fwidth,
    length,
    max,
    mix,
    mod,
    positionWorld,
    smoothstep,
    step,
    vec2,
    vec3,
  } = tsl;

  const gridAlbedo = Fn(() => {
    const worldXZ = positionWorld.xz;
    const fw = max(fwidth(worldXZ), vec2(1e-5, 1e-5));

    // 1m minor grid (~2.2 cm line width)
    const uv1 = worldXZ.add(0.5);
    const w1 = clamp(vec2(0.022, 0.022), fw, vec2(0.5, 0.5));
    const aa1 = fw.mul(1.5);
    const g1 = float(1.0).sub(abs(fract(uv1).mul(2.0).sub(1.0)));
    const l1 = smoothstep(w1.add(aa1), w1.sub(aa1), g1).mul(
      clamp(vec2(0.022, 0.022).div(w1), vec2(0.0, 0.0), vec2(1.0, 1.0)),
    );
    const minorLine = mix(l1.x, float(1.0), l1.y);

    // 5m major grid (~4.2 cm line width)
    const uv5 = worldXZ.mul(0.2).add(0.5);
    const fw5 = fw.mul(0.2);
    const w5 = clamp(vec2(0.0084, 0.0084), fw5, vec2(0.5, 0.5));
    const aa5 = fw5.mul(1.5);
    const g5 = float(1.0).sub(abs(fract(uv5).mul(2.0).sub(1.0)));
    const l5 = smoothstep(w5.add(aa5), w5.sub(aa5), g5).mul(
      clamp(vec2(0.0084, 0.0084).div(w5), vec2(0.0, 0.0), vec2(1.0, 1.0)),
    );
    const majorLine = mix(l5.x, float(1.0), l5.y);

    // Subtle 1m checker for speed perception
    const tile = floor(worldXZ);
    const checker = mod(abs(tile.x.add(tile.y)), float(2.0));
    const dist = length(worldXZ.sub(cameraPosition.xz));
    const checkerFade = float(1.0).sub(smoothstep(float(14.0), float(44.0), dist));
    const gridFade = float(1.0).sub(smoothstep(float(28.0), float(92.0), dist));

    const baseCol = vec3(0.048, 0.060, 0.078).add(
      vec3(0.008, 0.010, 0.014).mul(checker.mul(checkerFade)),
    );
    const c1 = mix(baseCol, vec3(0.14, 0.175, 0.228), minorLine.mul(0.68).mul(gridFade));
    const c2 = mix(c1, vec3(0.27, 0.335, 0.435), majorLine.mul(0.92).mul(gridFade));

    // Origin X (+X red) / Z (-Z north blue) crosshairs + white origin pad
    const xAxisMask = float(1.0)
      .sub(smoothstep(float(0.025), float(0.025).add(fw.y.mul(1.5)), abs(worldXZ.y)))
      .mul(clamp(float(0.035).div(max(fw.y, float(0.035))), float(0.0), float(1.0)));
    const zAxisMask = float(1.0)
      .sub(smoothstep(float(0.025), float(0.025).add(fw.x.mul(1.5)), abs(worldXZ.x)))
      .mul(clamp(float(0.035).div(max(fw.x, float(0.035))), float(0.0), float(1.0)));
    const nearX = float(1.0).sub(smoothstep(float(2.5), float(5.0), abs(worldXZ.x)));
    const nearZ = float(1.0).sub(smoothstep(float(2.5), float(5.0), abs(worldXZ.y)));

    const xCol = mix(vec3(0.45, 0.52, 0.62), vec3(0.86, 0.20, 0.24), step(float(0.0), worldXZ.x));
    const zCol = mix(vec3(0.45, 0.52, 0.62), vec3(0.18, 0.62, 0.92), step(worldXZ.y, float(0.0)));
    const c3 = mix(c2, xCol, xAxisMask.mul(mix(float(0.28), float(0.95), nearX)).mul(gridFade));
    const c4 = mix(c3, zCol, zAxisMask.mul(mix(float(0.28), float(0.95), nearZ)).mul(gridFade));

    const maxFw = max(fw.x, fw.y);
    const originDot = float(1.0).sub(
      smoothstep(float(0.075), float(0.075).add(maxFw.mul(1.5)), max(abs(worldXZ.x), abs(worldXZ.y))),
    );
    const c5 = mix(c4, vec3(0.92, 0.95, 1.0), originDot.mul(gridFade));

    // Radial fog into exact studio horizon color (#384557)
    const fogT = smoothstep(float(36.0), float(115.0), dist);
    return mix(c5, color(LAB_HORIZON_COL), fogT);
  });

  const mat = new webgpu.MeshStandardNodeMaterial({
    roughness: 0.72,
    metalness: 0.04,
  });
  mat.colorNode = gridAlbedo();
  return mat;
}

/**
 * Seamless industrial studio sky-dome gradient (`zenith #142031` -> `horizon #384557`) for `lab_flat` on WebGPU.
 * Matches `backend/render/shaders/post.hlsl:343-351` & `06-native-arena-lab-flat.png`.
 */
export async function createWebGpuLabSkyMaterial(): Promise<THREE.Material> {
  const [webgpu, tsl] = await Promise.all([import('three/webgpu'), import('three/tsl')]);
  const { Fn, color, float, mix, normalize, positionLocal, smoothstep } = tsl;

  const skyCol = Fn(() => {
    const dir = normalize(positionLocal);
    const skyMix = smoothstep(float(-0.02), float(0.24), dir.y);
    return mix(color(LAB_HORIZON_COL), color(LAB_ZENITH_COL), skyMix);
  });

  const mat = new webgpu.MeshBasicNodeMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    toneMapped: false,
  });
  mat.colorNode = skyCol();
  return mat;
}

/**
 * Port of `backend/render/shaders/material.hlsli:fieldPaint` + `props.hlsli:applyFieldPaint` for WebGPU.
 * Decodes the lossless linear 8192x4096 `floor-print.png` atlas where:
 *   R = Red markings coverage, G = White markings coverage, B = Blue markings coverage, A = SDF edge distance.
 * Applies native chart-gutter gradient clamping (`scale = 32 / max(32, span)` + `textureSampleGrad`)
 * and low-coverage anti-noise thresholding to eliminate far-field aliasing and red fringe bleed.
 */
export async function createWebGpuFloorPrintMaterial(
  floorPrintTex: THREE.Texture,
  atlasW: number,
  atlasH: number,
): Promise<THREE.Material> {
  const [webgpu, tsl] = await Promise.all([import('three/webgpu'), import('three/tsl')]);
  const {
    Fn,
    clamp,
    dFdx,
    dFdy,
    float,
    fwidth,
    length,
    max,
    mix,
    smoothstep,
    texture,
    uv,
    vec2,
    vec3,
    vec4,
  } = tsl;

  const atlasSize = vec2(atlasW, atlasH);
  // Calibrated matte broadcast paint albedos matching native 0.75 * teamColor under ACES Filmic
  const redCol = vec3(0.70, 0.016, 0.012);
  const whiteCol = vec3(0.78, 0.80, 0.83);
  const blueCol = vec3(0.014, 0.12, 0.72);

  const sampleDecoded = Fn(() => {
    const uvCoord = uv();
    const dx = dFdx(uvCoord);
    const dy = dFdy(uvCoord);
    const span = length(dx.mul(atlasSize)).add(length(dy.mul(atlasSize)));
    // Keep anisotropic footprint strictly inside the 64-texel chart gutter; attenuate beyond mip 5
    const scale = float(32.0).div(max(float(32.0), span));
    const mask = texture(floorPrintTex, uvCoord).grad(dx.mul(scale), dy.mul(scale));

    const dist = mask.a.sub(0.5).mul(4.0);
    const width = max(fwidth(dist).mul(0.85), float(0.0025));
    const edge = clamp(dist.div(width).add(0.5), float(0.0), float(1.0));

    const rgbSum = mask.r.add(mask.g).add(mask.b);
    const normRgb = mask.rgb.div(max(rgbSum, float(0.001)));
    // Prevent sub-threshold mip fringe traces from normalizing into saturated red/blue specks
    const validRgb = smoothstep(float(0.015), float(0.06), rgbSum);

    const footprint = fwidth(uvCoord).mul(atlasSize);
    const fade = smoothstep(float(0.55), float(1.2), max(footprint.x, footprint.y));
    const finalMask = mix(normRgb.mul(edge).mul(validRgb), mask.rgb, fade).mul(scale);
    const coverage = clamp(finalMask.r.add(finalMask.g).add(finalMask.b), float(0.0), float(1.0));

    const paintRgb = redCol
      .mul(finalMask.r)
      .add(whiteCol.mul(finalMask.g))
      .add(blueCol.mul(finalMask.b))
      .div(max(coverage, float(0.001)));

    return vec4(paintRgb, coverage);
  });

  const decoded = sampleDecoded();
  const mat = new webgpu.MeshStandardNodeMaterial({
    transparent: true,
    depthWrite: false,
    roughness: 0.88,
    metalness: 0.0,
    envMapIntensity: 0.14,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  mat.colorNode = decoded.rgb;
  mat.opacityNode = decoded.a;
  return mat;
}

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
  const smaaEnabled = Boolean(options.smaaEnabled && options.msaaEnabled);
  const [webgpuMod, tslMod, bloomMod, smaaMod] = await Promise.all([
    import('three/webgpu'),
    import('three/tsl'),
    import('three/examples/jsm/tsl/display/BloomNode.js'),
    smaaEnabled ? import('three/examples/jsm/tsl/display/SMAANode.js') : Promise.resolve(null),
  ]);

  const {
    Fn,
    NodeUpdateType,
    abs,
    clamp,
    dot,
    float,
    max,
    min,
    mix,
    nodeObject,
    pass,
    passTexture,
    pow,
    renderOutput,
    smoothstep,
    step,
    texture,
    uniform,
    uv,
    vec2,
    vec3,
    vec4,
  } = tslMod;

  const postProcessing = new webgpuMod.PostProcessing(
    renderer as InstanceType<typeof webgpuMod.WebGPURenderer>,
  );
  postProcessing.outputColorTransform = false;

  const scenePass = pass(scene, camera, {
    samples: options.msaaEnabled ? 4 : 0,
  });
  const scenePassColor = scenePass.getTextureNode('output');

  // Peak-channel soft-knee excess extractor (port of backend/render/shaders/post.hlsl:205-208)
  // Avoids Rec.709 luminance() attenuation that killed pure Red/Blue LED bloom, while keeping
  // diffuse white paint (~1.02) and concrete decks (~0.55) strictly below knee start (1.3875).
  const bloomThresholdUniform = uniform(options.bloomThreshold);
  const peakBloomInput = Fn(() => {
    const texel = scenePassColor;
    const c = max(texel.rgb, vec3(0.0, 0.0, 0.0));
    const peak = max(c.r, max(c.g, c.b));
    const knee = max(float(0.001), bloomThresholdUniform.mul(0.25));
    const soft = clamp(peak.sub(bloomThresholdUniform).add(knee), float(0.0), knee.mul(2.0));
    const energy = max(soft.mul(soft).div(knee.mul(4.0)), peak.sub(bloomThresholdUniform));
    const scale = min(energy, float(16.0)).div(max(float(0.001), peak));
    return vec4(c.mul(scale), texel.a);
  })();

  // Passing threshold=-1.0 bypasses BloomNode's internal Rec.709 luminance gate so peakBloomInput flows cleanly
  const bloomNode = bloomMod.bloom(
    peakBloomInput,
    options.bloomStrength,
    options.bloomRadius,
    -1.0,
  );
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
  const hdrCombined = scenePassColor.add(bloomNode);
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

  // Always-in-sync drawing-buffer render target node (avoids three@0.175.0 RTTNode autoSize freeze bug)
  const sizeScratch = new THREE.Vector2();
  const invSizeUniform = uniform(new THREE.Vector2(1 / 1280, 1 / 720));
  const quadMesh = new webgpuMod.QuadMesh();
  let rendererState: ReturnType<typeof webgpuMod.RendererUtils.resetRendererState> | undefined;

  let warmSize: { width: number; height: number } | undefined;
  class DrawingBufferGradeNode extends webgpuMod.TempNode {
    inputNode: unknown;
    _renderTarget: InstanceType<typeof webgpuMod.RenderTarget>;
    _material: InstanceType<typeof webgpuMod.NodeMaterial>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    _textureNode: any;

    constructor(inputNode: unknown) {
      super('vec4');
      this.inputNode = inputNode;
      this.updateBeforeType = NodeUpdateType.FRAME;
      this._renderTarget = new webgpuMod.RenderTarget(1, 1, {
        depthBuffer: false,
        type: webgpuMod.HalfFloatType,
        minFilter: webgpuMod.LinearFilter,
        magFilter: webgpuMod.LinearFilter,
      });
      const rtTex = this._renderTarget.texture as THREE.Texture;
      rtTex.name = 'SimMaster.gradedLdr';
      rtTex.generateMipmaps = false;
      rtTex.wrapS = webgpuMod.ClampToEdgeWrapping;
      rtTex.wrapT = webgpuMod.ClampToEdgeWrapping;
      this._material = new webgpuMod.NodeMaterial();
      this._material.name = 'SimMaster.gradedLdrMat';
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      this._textureNode = passTexture(this as any, rtTex);
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getTextureNode(): any {
      return this._textureNode;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    override updateBefore(frame: any): void {
      const r = frame.renderer;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      rendererState = webgpuMod.RendererUtils.resetRendererState(r, rendererState as any);
      const size = warmSize ?? r.getDrawingBufferSize(sizeScratch);
      const w = Math.max(1, Math.floor(size.width));
      const h = Math.max(1, Math.floor(size.height));
      if (this._renderTarget.width !== w || this._renderTarget.height !== h) {
        this._renderTarget.setSize(w, h);
      }
      invSizeUniform.value.set(1 / w, 1 / h);
      r.setRenderTarget(this._renderTarget);
      quadMesh.material = this._material;
      quadMesh.render(r);
      webgpuMod.RendererUtils.restoreRendererState(r, rendererState);
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    override setup(builder: any): any {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      this._material.fragmentNode = (this.inputNode as any).context(builder.getSharedContext());
      this._material.needsUpdate = true;
      return this._textureNode;
    }

    override dispose(): void {
      this._renderTarget.dispose();
      this._material.dispose();
    }
  }

  const gradePassRaw = new DrawingBufferGradeNode(gradedLdr);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const gradePassNode = nodeObject(gradePassRaw) as any;
  const gradedTexNode = gradePassNode.getTextureNode();

  // Full-drawing-buffer SMAA pass when enabled (Ultra + MSAA) for razor-smooth HDR-resolved LED edges
  const smaaNode =
    smaaEnabled && smaaMod ? smaaMod.smaa(gradedTexNode) : null;
  const rcasSourceTexNode = smaaNode ? smaaNode.getTextureNode() : gradedTexNode;

  // 5-tap AMD FSR 1.0 RCAS (port of backend/render/shaders/post.hlsl:146-166)
  // Applies high-contrast edge damping + tight local neighbor clamping so bright LEDs & crisp stickers never ring.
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
  postProcessing.needsUpdate = true;

  return {
    postProcessing,
    scenePass,
    warm(width, height, scale) {
      // Warm the full scene pass at the future resolution without resizing or
      // drawing over the live canvas. Only the last fullscreen quad is tiny.
      const gpu = renderer as InstanceType<typeof webgpuMod.WebGPURenderer>;
      const temporary = new webgpuMod.RenderTarget(4, 4, { type: webgpuMod.HalfFloatType, depthBuffer: false });
      const previous = gpu.getRenderTarget();
      const mapping = gpu.toneMapping;
      const outputSpace = gpu.outputColorSpace;
      const xr = gpu.xr.enabled;
      try {
        scenePass.setResolution(scale);
        warmSize = { width, height };
        gpu.setRenderTarget(temporary);
        postProcessing.render();
      } finally {
        warmSize = undefined;
        scenePass.setResolution(1);
        gpu.setRenderTarget(previous);
        gpu.toneMapping = mapping;
        gpu.outputColorSpace = outputSpace;
        gpu.xr.enabled = xr;
        temporary.dispose();
      }
    },
    disposeResources() {
      gradePassRaw.dispose();
      smaaNode?.dispose?.();
      bloomNode.dispose?.();
      scenePass.dispose?.();
      postProcessing.dispose?.();
    },
    bloomStrengthUniform: bloomNode.strength as unknown as { value: number },
    bloomThresholdUniform: bloomThresholdUniform as unknown as { value: number },
    bloomRadiusUniform: bloomNode.radius as unknown as { value: number },
    contrastUniform: contrastUniform as unknown as { value: number },
    saturationUniform: saturationUniform as unknown as { value: number },
    gammaUniform: gammaUniform as unknown as { value: number },
    temperatureUniform: temperatureUniform as unknown as { value: number },
    tintUniform: tintUniform as unknown as { value: number },
    exposureUniform: exposureUniform as unknown as { value: number },
    sharpnessUniform: sharpnessUniform as unknown as { value: number },
    msaaEnabled: options.msaaEnabled,
    smaaEnabled,
  };
}
