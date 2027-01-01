import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY, type IndustrialFramePacket } from '@/contracts';
import {
  INDUSTRIAL_POST_FRAGMENT_SHADER,
  IndustrialCameraStreamer,
  acesFilmicToneMapRgb,
  computeIndustrialCameraExposure,
  gradeLinearHdrPixelToSrgb,
  linearToSrgbChannel,
  resolveIndustrialGradingParams,
  toneMapLinearHdrToSrgbRgba,
  type WebGpuOffscreenCaptureHandle,
} from '../IndustrialCameraStreamer';
import {
  BRIGHT_EXPOSURE, HIKVISION_LOW_EXP, SAMPLE_POSE, makeHalfFloatHdrFrame,
} from '../industrial/__tests__/cameraFixture';

describe('Industrial camera exposure and independent ACES/sRGB postprocessing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('P0-2 math: computes independent exposure (exposureMs/gainDb/exposureEv) and applies ACES Filmic + Linear->sRGB', () => {
    // Manual Hikvision shutter + gain
    expect(computeIndustrialCameraExposure(HIKVISION_LOW_EXP)).toBeCloseTo(2.0 / 16.0, 6);
    expect(computeIndustrialCameraExposure(BRIGHT_EXPOSURE)).toBeCloseTo(
      (16.0 / 16.0) * Math.pow(10, 6.0 / 20.0),
      5,
    );
    // Manual fallback to exposureEv when exposureMs is omitted
    expect(
      computeIndustrialCameraExposure({
        ...HIKVISION_LOW_EXP,
        exposureMs: undefined,
        exposureEv: -4.0,
        gainDb: 0,
      }),
    ).toBeCloseTo(1.0 / 16.0, 5);
    // Auto-exposure mode anchored at +0.065 EV -> 1.0x
    expect(
      computeIndustrialCameraExposure({
        ...DEFAULT_RENDER_QUALITY.mainImaging,
        autoExposure: true,
        ispProfile: 'clean',
        exposureEv: 0.065,
      }),
    ).toBeCloseTo(1.0, 6);

    // IEC 61966-2-1 Linear -> sRGB OETF
    expect(linearToSrgbChannel(0)).toBe(0);
    expect(linearToSrgbChannel(1)).toBeCloseTo(1, 6);
    expect(linearToSrgbChannel(0.002)).toBeCloseTo(0.002 * 12.92, 6);
    expect(linearToSrgbChannel(0.214)).toBeCloseTo(0.5, 2);

    // ACES Filmic compresses HDR highlights cleanly into [0, 1] and scales monotonically with exposure
    const [lowR] = acesFilmicToneMapRgb(0.5, 0.5, 0.5, 0.125);
    const [midR] = acesFilmicToneMapRgb(0.5, 0.5, 0.5, 1.0);
    const [highR] = acesFilmicToneMapRgb(0.5, 0.5, 0.5, 2.0);
    expect(lowR).toBeGreaterThan(0);
    expect(midR).toBeGreaterThan(lowR * 3);
    expect(highR).toBeGreaterThan(midR);
    expect(highR).toBeLessThanOrEqual(1.0);

    // Full pipeline produces measurably distinct sRGB output for low-exposure Hikvision vs bright exposure
    const lowParams = resolveIndustrialGradingParams(HIKVISION_LOW_EXP);
    const brightParams = resolveIndustrialGradingParams(BRIGHT_EXPOSURE);

    // Diffuse arena floor (linear 0.40) -> dark under Hikvision, bright under high exposure
    const [bgLowR] = gradeLinearHdrPixelToSrgb(0.4, 0.4, 0.4, lowParams);
    const [bgBrightR] = gradeLinearHdrPixelToSrgb(0.4, 0.4, 0.4, brightParams);
    expect(bgLowR).toBeLessThan(0.32);
    expect(bgBrightR).toBeGreaterThan(0.72);
    expect(bgBrightR - bgLowR).toBeGreaterThan(0.4);

    // HDR red armor LED (linear 4.0, 0.024, 0.008) stays bright pure red even under low-exposure Hikvision
    const [ledLowR, ledLowG, ledLowB] = gradeLinearHdrPixelToSrgb(4.0, 0.024, 0.008, lowParams);
    expect(ledLowR).toBeGreaterThan(0.68);
    expect(ledLowR).toBeGreaterThan(bgLowR * 2.2);
    expect(ledLowG).toBeLessThan(0.15);
    expect(ledLowB).toBeLessThan(0.15);

    // Half-float buffer tone-mapping respects Y-flip and produces exact matching sRGB bytes
    const halfBuf = makeHalfFloatHdrFrame(2, 2, (_x, y) =>
      y === 0 ? [0.4, 0.4, 0.4] : [4.0, 0.024, 0.008],
    );
    const outRgba = new Uint8ClampedArray(2 * 2 * 4);
    toneMapLinearHdrToSrgbRgba(halfBuf, outRgba, 2, 2, true, lowParams);
    // With flipY=true, row 0 of output comes from row 1 (red LED), row 1 from row 0 (gray floor)
    expect(outRgba[0]).toBe(Math.round(ledLowR * 255));
    expect(outRgba[3]).toBe(255);
    expect(outRgba[2 * 4]).toBe(Math.round(bgLowR * 255));
    expect(outRgba[2 * 4 + 3]).toBe(255);
  });

  it('P0-2 WebGL2: renders into a HalfFloatType target, runs fullscreen ACES/sRGB post-pass with aimbot exposure, and NEVER mutates main exposure/target', () => {
    const streamer = new IndustrialCameraStreamer();
    streamer.configure({
      enabled: true,
      width: 160,
      height: 120,
      targetFps: 30,
      codec: 'rgba',
      jpegQuality: 0.85,
      exposureEv: -3.0,
    });

    const packets: IndustrialFramePacket[] = [];
    streamer.subscribe((pkt) => packets.push(pkt));

    const mainPrevTarget = new THREE.WebGLRenderTarget(320, 240);
    let currentTarget: THREE.WebGLRenderTarget | null = mainPrevTarget;
    const renderCalls: Array<{
      target: THREE.WebGLRenderTarget | null;
      scene: THREE.Scene;
      camera: THREE.Camera;
      exposureDuringRender: number;
      toneMappingDuringRender: THREE.ToneMapping;
    }> = [];
    let readTargetUsed: THREE.WebGLRenderTarget | null = null;

    const mockWebGlRenderer = {
      toneMapping: THREE.ACESFilmicToneMapping,
      toneMappingExposure: 1.35, // Main viewport exposure must NEVER be mutated!
      getRenderTarget: vi.fn(() => currentTarget),
      setRenderTarget: vi.fn((t: THREE.WebGLRenderTarget | null) => {
        currentTarget = t;
      }),
      clear: vi.fn(),
      render: vi.fn((scene: THREE.Scene, camera: THREE.Camera) => {
        renderCalls.push({
          target: currentTarget,
          scene,
          camera,
          exposureDuringRender: mockWebGlRenderer.toneMappingExposure,
          toneMappingDuringRender: mockWebGlRenderer.toneMapping,
        });
      }),
      readRenderTargetPixels: vi.fn(
        (
          rt: THREE.WebGLRenderTarget,
          _x: number,
          _y: number,
          _w: number,
          _h: number,
          buf: Uint8Array,
        ) => {
          readTargetUsed = rt;
          buf.fill(200);
        },
      ),
    } as unknown as THREE.WebGLRenderer;

    const mainScene = new THREE.Scene();
    const mainCamera = new THREE.PerspectiveCamera(68, 16 / 9, 0.04, 240);
    mainCamera.position.set(10, 5, 10);
    mainCamera.updateMatrixWorld(true);
    const savedMainPos = mainCamera.position.clone();

    try {
      // Frame 1: Hikvision low-exposure (2.0 ms, 0 dB -> 0.125)
      streamer.captureIfDue(mainScene, SAMPLE_POSE, HIKVISION_LOW_EXP, mockWebGlRenderer, 1000, null, 3);

      expect(renderCalls.length).toBe(2);
      // Pass 1: Scene rendered into HalfFloatType LinearSRGB HDR RenderTarget
      const hdrTarget = renderCalls[0].target!;
      expect(hdrTarget).toBeInstanceOf(THREE.WebGLRenderTarget);
      expect(hdrTarget.texture.type).toBe(THREE.HalfFloatType);
      expect(hdrTarget.texture.colorSpace).toBe(THREE.LinearSRGBColorSpace);
      expect(renderCalls[0].scene).toBe(mainScene);
      expect(renderCalls[0].camera).not.toBe(mainCamera);

      // Pass 2: Fullscreen post-pass ShaderMaterial rendered into UnsignedByteType LDR target
      const ldrTarget = renderCalls[1].target!;
      expect(ldrTarget).toBeInstanceOf(THREE.WebGLRenderTarget);
      expect(ldrTarget.texture.type).toBe(THREE.UnsignedByteType);
      expect(ldrTarget.texture.colorSpace).toBe(THREE.NoColorSpace);
      expect(readTargetUsed).toBe(ldrTarget);

      const postQuad = renderCalls[1].scene.children[0] as THREE.Mesh;
      const postMat = postQuad.material as THREE.ShaderMaterial;
      expect(postMat).toBeInstanceOf(THREE.ShaderMaterial);
      expect(postMat.fragmentShader).toBe(INDUSTRIAL_POST_FRAGMENT_SHADER);
      expect(postMat.fragmentShader).toContain('acesFilmicToneMap');
      expect(postMat.fragmentShader).toContain('linearToSrgb');
      expect(postMat.uniforms.tHdr.value).toBe(hdrTarget.texture);
      expect(postMat.uniforms.uExposure.value).toBeCloseTo(0.125, 6);

      // Main renderer exposure, toneMapping, target & mainCamera were NEVER mutated!
      expect(renderCalls[0].exposureDuringRender).toBe(1.35);
      expect(renderCalls[1].exposureDuringRender).toBe(1.35);
      expect(mockWebGlRenderer.toneMappingExposure).toBe(1.35);
      expect(mockWebGlRenderer.toneMapping).toBe(THREE.ACESFilmicToneMapping);
      expect(currentTarget).toBe(mainPrevTarget);
      expect(mainCamera.position.equals(savedMainPos)).toBe(true);
      expect(packets.length).toBe(1);

      // Frame 2: Bright manual exposure updates post-pass uExposure independently without touching main exposure
      streamer.captureIfDue(mainScene, SAMPLE_POSE, BRIGHT_EXPOSURE, mockWebGlRenderer, 1100, null, 3);
      expect(postMat.uniforms.uExposure.value).toBeCloseTo(Math.pow(10, 6 / 20), 5);
      expect(mockWebGlRenderer.toneMappingExposure).toBe(1.35);
      expect(currentTarget).toBe(mainPrevTarget);
      expect(packets.length).toBe(2);
    } finally {
      streamer.dispose();
      mainPrevTarget.dispose();
    }
  });

  it('P0-2 WebGPU: uses HalfFloatType RenderTarget and emits measurably different sRGB frames for Hikvision low-exposure vs bright exposure without mutating main exposure', async () => {
    const w = 160;
    const h = 120;
    const streamer = new IndustrialCameraStreamer();
    streamer.configure({
      enabled: true,
      width: w,
      height: h,
      targetFps: 30,
      codec: 'rgba',
      jpegQuality: 0.85,
      exposureEv: -3.0,
    });

    const packets: IndustrialFramePacket[] = [];
    streamer.subscribe((pkt) => packets.push(pkt));

    // Left half = diffuse concrete floor (linear 0.45), Right half = HDR red armor LED (linear 4.0, 0.024, 0.008)
    const halfFloatPixels = makeHalfFloatHdrFrame(w, h, (x) =>
      x < w / 2 ? [0.45, 0.45, 0.45] : [4.0, 0.024, 0.008],
    );

    const prevTarget = new THREE.RenderTarget(64, 64);
    let activeTarget: THREE.RenderTarget | null = prevTarget;
    const targetsRendered: Array<THREE.RenderTarget | null> = [];

    const webGpuHandle: WebGpuOffscreenCaptureHandle = {
      canvas: {} as HTMLCanvasElement,
      isPreviewingAimbot: false,
      renderer: {
        toneMapping: THREE.ACESFilmicToneMapping,
        toneMappingExposure: 1.0,
        getRenderTarget: vi.fn(() => activeTarget),
        setRenderTarget: vi.fn((t) => {
          activeTarget = t;
        }),
        render: vi.fn(() => {
          targetsRendered.push(activeTarget);
        }),
        readRenderTargetPixelsAsync: vi.fn(async (rt: THREE.RenderTarget) => {
          expect(rt.texture.type).toBe(THREE.HalfFloatType);
          expect(rt.texture.colorSpace).toBe(THREE.LinearSRGBColorSpace);
          return halfFloatPixels;
        }),
      },
    };

    const scene = new THREE.Scene();

    try {
      // 1. Capture under Hikvision low-exposure (2.0 ms, 0 dB -> 0.125)
      streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1000, webGpuHandle, 3);
      await vi.waitFor(() => expect(packets.length).toBe(1));

      expect(targetsRendered[0]?.texture.type).toBe(THREE.HalfFloatType);
      expect(webGpuHandle.renderer.toneMappingExposure).toBe(1.0);
      expect(activeTarget).toBe(prevTarget);

      // 2. Capture under bright exposure (16.0 ms, +6 dB -> ~1.995)
      streamer.captureIfDue(scene, SAMPLE_POSE, BRIGHT_EXPOSURE, null, 1100, webGpuHandle, 3);
      await vi.waitFor(() => expect(packets.length).toBe(2));

      expect(webGpuHandle.renderer.toneMappingExposure).toBe(1.0);
      expect(activeTarget).toBe(prevTarget);

      const lowFloorR = packets[0].payload[0]; // (0, 0) left half = concrete floor
      const brightFloorR = packets[1].payload[0];
      const lowLedIdx = (w - 1) * 4; // (w-1, 0) right half = red armor LED
      const lowLedR = packets[0].payload[lowLedIdx];
      const lowLedG = packets[0].payload[lowLedIdx + 1];

      // Low-exposure Hikvision keeps background dark while red armor LED stands out brightly
      expect(lowFloorR).toBeLessThan(88);
      expect(brightFloorR).toBeGreaterThan(190);
      expect(brightFloorR - lowFloorR).toBeGreaterThan(105);
      expect(lowLedR).toBeGreaterThan(175);
      expect(lowLedR).toBeGreaterThan(lowFloorR * 2);
      expect(lowLedG).toBeLessThan(40);
    } finally {
      streamer.dispose();
      prevTarget.dispose();
    }
  });
});
