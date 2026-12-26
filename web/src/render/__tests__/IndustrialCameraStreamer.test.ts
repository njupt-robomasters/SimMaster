import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RENDER_QUALITY,
  RobotLedState,
  type CameraImagingPreset,
  type IndustrialFramePacket,
  type RenderCameraPose,
  type RenderRobotState,
} from '@/contracts';
import type { AssetModelLoader } from '../AssetModelLoader';
import {
  INDUSTRIAL_BAYER_POST_FRAGMENT_SHADER,
  INDUSTRIAL_POST_FRAGMENT_SHADER,
  IndustrialCameraStreamer,
  acesFilmicToneMapRgb,
  computeIndustrialCameraExposure,
  computeWebGpuCopyLayout,
  gradeLinearHdrPixelToSrgb,
  linearToSrgbChannel,
  packRgbaToBayerRg8,
  resolveIndustrialGradingParams,
  resolveWebGpuTexelFormat,
  toneMapLinearHdrToSrgbRgba,
  unpackAlignedWebGpuRows,
  type WebGpuBufferLike,
  type WebGpuDeviceLike,
  type WebGpuOffscreenCaptureHandle,
} from '../IndustrialCameraStreamer';
import { RobotVisualRigManager } from '../RobotVisualRig';

const SAMPLE_POSE: RenderCameraPose = {
  position: { x: 0.2, y: 0, z: 0.55 },
  target: { x: 4.2, y: 0, z: 0.55 },
  up: { x: 0, y: 0, z: 1 },
  fovDeg: 52,
  nearM: 0.04,
  farM: 120,
};

const HIKVISION_LOW_EXP: CameraImagingPreset = {
  ...DEFAULT_RENDER_QUALITY.aimbotImaging,
  autoExposure: false,
  exposureEv: -3.0,
  exposureMs: 2.0,
  gainDb: 0.0,
  temperature: 0.0,
  tint: 0.0,
  gamma: 1.0,
  saturation: 1.0,
  contrast: 1.0,
  ispProfile: 'hikvision-low-exp',
};

const BRIGHT_EXPOSURE: CameraImagingPreset = {
  ...DEFAULT_RENDER_QUALITY.aimbotImaging,
  autoExposure: false,
  exposureEv: 1.0,
  exposureMs: 16.0,
  gainDb: 6.0,
  temperature: 0.0,
  tint: 0.0,
  gamma: 1.0,
  saturation: 1.0,
  contrast: 1.0,
  ispProfile: 'hikvision-low-exp',
};

function makeHalfFloatHdrFrame(
  width: number,
  height: number,
  pixelFn: (x: number, y: number) => [number, number, number],
): Uint16Array {
  const buf = new Uint16Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelFn(x, y);
      const idx = (y * width + x) * 4;
      buf[idx] = THREE.DataUtils.toHalfFloat(r);
      buf[idx + 1] = THREE.DataUtils.toHalfFloat(g);
      buf[idx + 2] = THREE.DataUtils.toHalfFloat(b);
      buf[idx + 3] = THREE.DataUtils.toHalfFloat(1.0);
    }
  }
  return buf;
}

function createPollutedSceneFixture() {
  const scene = new THREE.Scene();

  const selfRobot = new THREE.Group();
  selfRobot.name = 'Robot_3';
  selfRobot.userData.robotId = 3;
  selfRobot.userData.isLocalPlayer = true;
  selfRobot.visible = true;
  const selfBarrel = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.4), new THREE.MeshBasicMaterial());
  selfRobot.add(selfBarrel);

  // Local robot's own overhead HP bar is ALREADY hidden before industrial capture
  const selfHiddenHpBar = new THREE.Sprite(new THREE.SpriteMaterial());
  selfHiddenHpBar.name = 'RobotOverheadHealthBar';
  selfHiddenHpBar.userData.excludeFromIndustrialCamera = true;
  selfHiddenHpBar.visible = false;
  selfRobot.add(selfHiddenHpBar);

  const enemyRobot = new THREE.Group();
  enemyRobot.name = 'Robot_103';
  enemyRobot.userData.robotId = 103;
  enemyRobot.userData.isLocalPlayer = false;
  enemyRobot.visible = true;
  const enemyChassis = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.3, 0.4), new THREE.MeshBasicMaterial());
  enemyRobot.add(enemyChassis);

  // Enemy overhead HP bar is visible on the main viewport, MUST be hidden during industrial pass
  const enemyHpBar = new THREE.Sprite(new THREE.SpriteMaterial());
  enemyHpBar.name = 'RobotOverheadHealthBar';
  enemyHpBar.userData.excludeFromIndustrialCamera = true;
  enemyHpBar.visible = true;
  enemyRobot.add(enemyHpBar);

  // Extra non-camera HUD overlay tagged excludeFromIndustrialCamera
  const debugReticle = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), new THREE.MeshBasicMaterial());
  debugReticle.name = 'DebugHudOverlay';
  debugReticle.userData.excludeFromIndustrialCamera = true;
  debugReticle.visible = true;

  // Already-hidden excluded overlay (must NOT be flipped to visible = true on restore!)
  const alreadyHiddenOverlay = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), new THREE.MeshBasicMaterial());
  alreadyHiddenOverlay.name = 'HiddenHudOverlay';
  alreadyHiddenOverlay.userData.excludeFromIndustrialCamera = true;
  alreadyHiddenOverlay.visible = false;

  scene.add(selfRobot, enemyRobot, debugReticle, alreadyHiddenOverlay);

  return {
    scene,
    selfRobot,
    selfHiddenHpBar,
    enemyRobot,
    enemyHpBar,
    debugReticle,
    alreadyHiddenOverlay,
    dispose() {
      selfBarrel.geometry.dispose();
      (selfBarrel.material as THREE.Material).dispose();
      (selfHiddenHpBar.material as THREE.Material).dispose();
      enemyChassis.geometry.dispose();
      (enemyChassis.material as THREE.Material).dispose();
      (enemyHpBar.material as THREE.Material).dispose();
      debugReticle.geometry.dispose();
      (debugReticle.material as THREE.Material).dispose();
      alreadyHiddenOverlay.geometry.dispose();
      (alreadyHiddenOverlay.material as THREE.Material).dispose();
    },
  };
}

describe('IndustrialCameraStreamer offscreen exposure, ACES/sRGB post-pass & zero-pollution isolation', () => {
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

  it('P0-3: hides excludeFromIndustrialCamera overlays and local self-robot during capture and restores exact prior visibility even when renderer.render throws', () => {
    const fixture = createPollutedSceneFixture();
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
    streamer.subscribe(() => {});

    const visibilitySnapshots: Array<{
      selfRobot: boolean;
      selfHiddenHpBar: boolean;
      enemyRobot: boolean;
      enemyHpBar: boolean;
      debugReticle: boolean;
      alreadyHiddenOverlay: boolean;
    }> = [];

    const prevTarget = new THREE.WebGLRenderTarget(32, 32);
    let currentTarget: THREE.WebGLRenderTarget | null = prevTarget;
    let shouldThrow = false;

    const mockWebGlRenderer = {
      toneMapping: THREE.ACESFilmicToneMapping,
      toneMappingExposure: 1.12,
      getRenderTarget: vi.fn(() => currentTarget),
      setRenderTarget: vi.fn((t: THREE.WebGLRenderTarget | null) => {
        currentTarget = t;
      }),
      clear: vi.fn(),
      render: vi.fn((scene: THREE.Scene) => {
        if (scene === fixture.scene) {
          visibilitySnapshots.push({
            selfRobot: fixture.selfRobot.visible,
            selfHiddenHpBar: fixture.selfHiddenHpBar.visible,
            enemyRobot: fixture.enemyRobot.visible,
            enemyHpBar: fixture.enemyHpBar.visible,
            debugReticle: fixture.debugReticle.visible,
            alreadyHiddenOverlay: fixture.alreadyHiddenOverlay.visible,
          });
          if (shouldThrow) {
            throw new Error('Simulated GPU render failure');
          }
        }
      }),
      readRenderTargetPixels: vi.fn(),
    } as unknown as THREE.WebGLRenderer;

    try {
      // 1. Normal WebGL2 capture: self robot + excluded overlays hidden during render, exact prior visibility restored after
      streamer.captureIfDue(fixture.scene, SAMPLE_POSE, HIKVISION_LOW_EXP, mockWebGlRenderer, 1000, null, 3);

      expect(visibilitySnapshots.length).toBe(1);
      expect(visibilitySnapshots[0]).toEqual({
        selfRobot: false,
        selfHiddenHpBar: false,
        enemyRobot: true,
        enemyHpBar: false,
        debugReticle: false,
        alreadyHiddenOverlay: false,
      });

      // Exact prior visibility restored — previously hidden objects STAY false!
      expect(fixture.selfRobot.visible).toBe(true);
      expect(fixture.selfHiddenHpBar.visible).toBe(false);
      expect(fixture.enemyRobot.visible).toBe(true);
      expect(fixture.enemyHpBar.visible).toBe(true);
      expect(fixture.debugReticle.visible).toBe(true);
      expect(fixture.alreadyHiddenOverlay.visible).toBe(false);
      expect(currentTarget).toBe(prevTarget);
      expect(mockWebGlRenderer.toneMappingExposure).toBe(1.12);

      // 2. Throw inside renderer.render: finally MUST STILL restore exact visibility & renderer state!
      shouldThrow = true;
      expect(() =>
        streamer.captureIfDue(fixture.scene, SAMPLE_POSE, HIKVISION_LOW_EXP, mockWebGlRenderer, 1100, null, 3),
      ).toThrow('Simulated GPU render failure');

      expect(visibilitySnapshots.length).toBe(2);
      expect(visibilitySnapshots[1].selfRobot).toBe(false);
      expect(visibilitySnapshots[1].enemyHpBar).toBe(false);
      expect(visibilitySnapshots[1].debugReticle).toBe(false);

      expect(fixture.selfRobot.visible).toBe(true);
      expect(fixture.selfHiddenHpBar.visible).toBe(false);
      expect(fixture.enemyRobot.visible).toBe(true);
      expect(fixture.enemyHpBar.visible).toBe(true);
      expect(fixture.debugReticle.visible).toBe(true);
      expect(fixture.alreadyHiddenOverlay.visible).toBe(false);
      expect(currentTarget).toBe(prevTarget);
      expect(mockWebGlRenderer.toneMappingExposure).toBe(1.12);

      // 3. Throw inside WebGPU renderer.render: finally MUST STILL restore exact visibility & state!
      const webGpuPrevTarget = new THREE.RenderTarget(32, 32);
      let wgTarget: THREE.RenderTarget | null = webGpuPrevTarget;
      const throwingWebGpu: WebGpuOffscreenCaptureHandle = {
        canvas: {} as HTMLCanvasElement,
        isPreviewingAimbot: false,
        renderer: {
          toneMapping: THREE.ACESFilmicToneMapping,
          toneMappingExposure: 1.25,
          getRenderTarget: vi.fn(() => wgTarget),
          setRenderTarget: vi.fn((t) => {
            wgTarget = t;
          }),
          render: vi.fn(() => {
            expect(fixture.selfRobot.visible).toBe(false);
            expect(fixture.enemyHpBar.visible).toBe(false);
            expect(fixture.debugReticle.visible).toBe(false);
            expect(fixture.enemyRobot.visible).toBe(true);
            throw new Error('Simulated WebGPU render error');
          }),
          readRenderTargetPixelsAsync: vi.fn(async () => new Uint16Array(0)),
        },
      };

      try {
        streamer.captureIfDue(fixture.scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1200, throwingWebGpu, 3);
        expect(fixture.selfRobot.visible).toBe(true);
        expect(fixture.selfHiddenHpBar.visible).toBe(false);
        expect(fixture.enemyRobot.visible).toBe(true);
        expect(fixture.enemyHpBar.visible).toBe(true);
        expect(fixture.debugReticle.visible).toBe(true);
        expect(fixture.alreadyHiddenOverlay.visible).toBe(false);
        expect(wgTarget).toBe(webGpuPrevTarget);
        expect(throwingWebGpu.renderer.toneMappingExposure).toBe(1.25);
      } finally {
        webGpuPrevTarget.dispose();
      }
    } finally {
      streamer.dispose();
      fixture.dispose();
      prevTarget.dispose();
    }
  });

  it('P0-3 WebGPU blit fallback: strictly blocks main-canvas blit when isPreviewingAimbot === false and allows it ONLY when true', () => {
    const drawImage = vi.fn();
    const getImageData = vi.fn(() => ({
      data: new Uint8ClampedArray(160 * 120 * 4).fill(128),
    }));
    const mockCtx = {
      drawImage,
      getImageData,
      putImageData: vi.fn(),
    } as unknown as CanvasRenderingContext2D;

    const origOffscreen = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = class MockOffscreenCanvas {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return mockCtx;
      }
    };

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

    const fakeMainCanvas = { width: 1280, height: 720 } as HTMLCanvasElement;
    const scene = new THREE.Scene();

    // WebGPU handle without offscreen readback -> forces fallback path
    const nonPreviewHandle: WebGpuOffscreenCaptureHandle = {
      canvas: fakeMainCanvas,
      isPreviewingAimbot: false,
      renderer: {
        toneMapping: THREE.ACESFilmicToneMapping,
        toneMappingExposure: 1.0,
        render: vi.fn(),
      },
    };

    const previewHandle: WebGpuOffscreenCaptureHandle = {
      ...nonPreviewHandle,
      isPreviewingAimbot: true,
    };

    try {
      // Main viewport is FPV/spectator (isPreviewingAimbot === false) -> MUST NOT blit main canvas!
      streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1000, nonPreviewHandle, 3);
      expect(drawImage).not.toHaveBeenCalled();
      expect(packets.length).toBe(0);

      // Even if offscreen render throws when isPreviewingAimbot === false -> STILL MUST NOT blit main canvas!
      const failedOffscreenNonPreview: WebGpuOffscreenCaptureHandle = {
        canvas: fakeMainCanvas,
        isPreviewingAimbot: false,
        renderer: {
          toneMapping: THREE.ACESFilmicToneMapping,
          toneMappingExposure: 1.0,
          setRenderTarget: vi.fn(),
          render: vi.fn(() => {
            throw new Error('offscreen failed');
          }),
          readRenderTargetPixelsAsync: vi.fn(async () => new Uint16Array(0)),
        },
      };
      streamer.captureIfDue(
        scene,
        SAMPLE_POSE,
        HIKVISION_LOW_EXP,
        null,
        1100,
        failedOffscreenNonPreview,
        3,
      );
      expect(drawImage).not.toHaveBeenCalled();
      expect(packets.length).toBe(0);

      // Only when main viewport is actively previewing the industrial aimbot camera -> fallback blit allowed
      streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1200, previewHandle, 3);
      expect(drawImage).toHaveBeenCalledTimes(1);
      expect(drawImage).toHaveBeenCalledWith(fakeMainCanvas, 0, 0, 160, 120);
      expect(packets.length).toBe(1);
    } finally {
      streamer.dispose();
      (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = origOffscreen;
    }
  });

  it('P0-3 RobotVisualRig tagging: tags robot groups with userData.robotId/isLocalPlayer and overhead HP bars with excludeFromIndustrialCamera', () => {
    const scene = new THREE.Scene();
    const mockLoader = {
      loadJson: vi.fn(async () => {
        throw new Error('placeholder mode');
      }),
      loadGlb: vi.fn(),
      loadText: vi.fn(async () => ''),
      loadTexture: vi.fn(),
    } as unknown as AssetModelLoader;

    const rig = new RobotVisualRigManager(mockLoader, scene, false, 4);
    const localSelf: RenderRobotState = {
      robotId: 3,
      team: 'red',
      profileId: 'wheel_leg',
      stickerNumber: 3,
      position: { x: 0, y: 0, z: 0.2 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      joints: {},
      gimbalYawRad: 0,
      gimbalPitchRad: 0,
      hp: 200,
      maxHp: 200,
      hpRatio: 1,
      respawnProgress: 0,
      ledState: RobotLedState.Normal,
      isLocalPlayer: true,
      isAlive: true,
      isPlaceholder: true,
    };
    const enemy: RenderRobotState = {
      ...localSelf,
      robotId: 103,
      team: 'blue',
      isLocalPlayer: false,
    };

    try {
      rig.syncRobots([localSelf, enemy], 1000, true, 2, false);
      const selfGroup = scene.getObjectByName('Robot_3')!;
      const enemyGroup = scene.getObjectByName('Robot_103')!;
      const enemyBar = enemyGroup.getObjectByName('RobotOverheadHealthBar')!;

      expect(selfGroup.userData.robotId).toBe(3);
      expect(selfGroup.userData.isLocalPlayer).toBe(true);
      expect(enemyGroup.userData.robotId).toBe(103);
      expect(enemyGroup.userData.isLocalPlayer).toBe(false);
      expect(enemyBar.userData.excludeFromIndustrialCamera).toBe(true);
    } finally {
      rig.dispose();
    }
  });

  it('P0-5 WebGPU resize/stale-epoch readback rejection does not permanently disable capture and configure() resets failure state', async () => {
    const streamer = new IndustrialCameraStreamer();
    const packets: IndustrialFramePacket[] = [];
    streamer.subscribe((pkt) => packets.push(pkt));

    streamer.configure({
      enabled: true,
      width: 160,
      height: 120,
      targetFps: 30,
      codec: 'rgba',
      jpegQuality: 0.85,
      exposureEv: -3.0,
    });

    let rejectFirstReadback!: (err: Error) => void;
    let callCount = 0;

    const webGpuHandle: WebGpuOffscreenCaptureHandle = {
      canvas: {} as HTMLCanvasElement,
      isPreviewingAimbot: false,
      renderer: {
        toneMapping: THREE.ACESFilmicToneMapping,
        toneMappingExposure: 1.0,
        getRenderTarget: vi.fn(() => null),
        setRenderTarget: vi.fn(),
        render: vi.fn(),
        readRenderTargetPixelsAsync: vi.fn((_rt, _x, _y, w, h) => {
          callCount += 1;
          if (callCount === 1) {
            return new Promise<ArrayBufferView>((_resolve, reject) => {
              rejectFirstReadback = reject;
            });
          }
          const buf = new Uint16Array(w * h * 4);
          buf.fill(THREE.DataUtils.toHalfFloat(0.5));
          return Promise.resolve(buf);
        }),
      },
    };

    const scene = new THREE.Scene();
    try {
      // 1. Start capture #1 at 160x120 (readback stays pending)
      streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1000, webGpuHandle, 3);
      expect(callCount).toBe(1);

      // 2. Resize to 320x240 while capture #1 is still in flight -> bumps captureEpoch & disposes old targets
      streamer.configure({
        enabled: true,
        width: 320,
        height: 240,
        targetFps: 30,
        codec: 'rgba',
        jpegQuality: 0.85,
        exposureEv: -3.0,
      });

      // 3. Stale capture #1 rejects because its old target was disposed -> MUST NOT trip webGpuOffscreenFailed!
      rejectFirstReadback(new Error('Disposed render target readback cancelled'));
      await Promise.resolve();
      await Promise.resolve();

      // 4. Next capture at 320x240 MUST still use WebGPU offscreen readback and emit a 320x240 packet
      streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1100, webGpuHandle, 3);
      await Promise.resolve();
      await Promise.resolve();

      expect(callCount).toBe(2);
      expect(packets).toHaveLength(1);
      expect(packets[0].width).toBe(320);
      expect(packets[0].height).toBe(240);

      // 5. Real in-epoch failure disables offscreen temporarily, and re-running configure() recovers it
      const failingReadback = vi.mocked(webGpuHandle.renderer.readRenderTargetPixelsAsync!);
      failingReadback.mockRejectedValueOnce(new Error('Transient GPU device glitch'));
      streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1200, webGpuHandle, 3);
      await Promise.resolve();
      await Promise.resolve();
      expect(callCount).toBe(2); // mockRejectedValueOnce bypassed custom impl

      // Re-configuring resets webGpuOffscreenFailed = false so offscreen capture resumes
      streamer.configure({
        enabled: true,
        width: 320,
        height: 240,
        targetFps: 30,
        codec: 'rgba',
        jpegQuality: 0.85,
        exposureEv: -3.0,
      });
      streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1300, webGpuHandle, 3);
      await Promise.resolve();
      await Promise.resolve();
      expect(packets).toHaveLength(2);
      expect(packets[1].width).toBe(320);
      expect(packets[1].height).toBe(240);
    } finally {
      streamer.dispose();
    }
  });

  it('WT-84 WebGPU copy layout & unpadding: aligns bytesPerRow to 256 bytes and strips row padding for 1440x1080 / 800x600 / 720x540 without shearing', () => {
    // 1440x1080 rgba8unorm: 1440 * 4 = 5760 -> padded bytesPerRow = 5888, bufferSize = 6,359,040
    // (three@0.175.0 wrongly allocated 6,220,800 < required 6,358,912 -> solid-black frames!)
    const layout1440Ldr = computeWebGpuCopyLayout(1440, 1080, 4);
    expect(layout1440Ldr).toEqual({
      unpaddedBytesPerRow: 5760,
      bytesPerRow: 5888,
      bufferSize: 5888 * 1080,
    });
    expect(layout1440Ldr.bufferSize).toBeGreaterThanOrEqual(5888 * 1079 + 5760);

    // 800x600 rgba8unorm: 800 * 4 = 3200 -> padded bytesPerRow = 3328
    const layout800Ldr = computeWebGpuCopyLayout(800, 600, 4);
    expect(layout800Ldr).toEqual({
      unpaddedBytesPerRow: 3200,
      bytesPerRow: 3328,
      bufferSize: 3328 * 600,
    });

    // 720x540 rgba16float: 720 * 8 = 5760 -> padded bytesPerRow = 5888
    const layout720Hdr = computeWebGpuCopyLayout(720, 540, 8);
    expect(layout720Hdr).toEqual({
      unpaddedBytesPerRow: 5760,
      bytesPerRow: 5888,
      bufferSize: 5888 * 540,
    });

    // 640x480 rgba8unorm: 640 * 4 = 2560 (already 256-aligned)
    const layout640Ldr = computeWebGpuCopyLayout(640, 480, 4);
    expect(layout640Ldr).toEqual({
      unpaddedBytesPerRow: 2560,
      bytesPerRow: 2560,
      bufferSize: 2560 * 480,
    });

    expect(resolveWebGpuTexelFormat('rgba8unorm', THREE.UnsignedByteType)).toEqual({
      bytesPerTexel: 4,
      kind: 'u8',
      isBgra: false,
    });
    expect(resolveWebGpuTexelFormat('bgra8unorm', THREE.UnsignedByteType)).toEqual({
      bytesPerTexel: 4,
      kind: 'u8',
      isBgra: true,
    });
    expect(resolveWebGpuTexelFormat('rgba16float', THREE.HalfFloatType)).toEqual({
      bytesPerTexel: 8,
      kind: 'u16',
      isBgra: false,
    });

    // Unpack 70x3 rgba8unorm rows (unpadded = 280, bytesPerRow = 512) with 0xDE padding garbage
    const w = 70;
    const h = 3;
    const { bytesPerRow, bufferSize } = computeWebGpuCopyLayout(w, h, 4);
    expect(bytesPerRow).toBe(512);
    const alignedSrc = new Uint8Array(bufferSize).fill(0xde);
    for (let y = 0; y < h; y++) {
      const rowStart = y * bytesPerRow;
      for (let x = 0; x < w; x++) {
        alignedSrc[rowStart + x * 4] = (y * 50 + x) & 0xff;
        alignedSrc[rowStart + x * 4 + 1] = 10 + y;
        alignedSrc[rowStart + x * 4 + 2] = 200 - y * 20;
        alignedSrc[rowStart + x * 4 + 3] = 255;
      }
    }
    const unpacked = new Uint8ClampedArray(w * h * 4);
    unpackAlignedWebGpuRows(alignedSrc, unpacked, w, h, 4, bytesPerRow, false);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        expect(unpacked[o]).toBe((y * 50 + x) & 0xff);
        expect(unpacked[o + 1]).toBe(10 + y);
        expect(unpacked[o + 2]).toBe(200 - y * 20);
        expect(unpacked[o + 3]).toBe(255);
      }
    }

    // BGRA swap unpadding check
    const bgraOut = new Uint8ClampedArray(w * h * 4);
    unpackAlignedWebGpuRows(alignedSrc, bgraOut, w, h, 4, bytesPerRow, true);
    expect(bgraOut[0]).toBe(200);
    expect(bgraOut[1]).toBe(10);
    expect(bgraOut[2]).toBe(0);
    expect(bgraOut[3]).toBe(255);

    // Padded HalfFloatType HDR tone-mapping skips 256-byte row padding garbage cleanly
    const hdrLayout = computeWebGpuCopyLayout(w, h, 8); // 560 -> 768 bytesPerRow (384 uint16s)
    expect(hdrLayout.bytesPerRow).toBe(768);
    const paddedHdr = new Uint16Array(hdrLayout.bufferSize / 2).fill(0xffff); // NaN in padding
    const strideElems = hdrLayout.bytesPerRow / 2;
    for (let y = 0; y < h; y++) {
      const base = y * strideElems;
      for (let x = 0; x < w; x++) {
        const isRed = y === 0;
        paddedHdr[base + x * 4] = THREE.DataUtils.toHalfFloat(isRed ? 4.0 : 0.02);
        paddedHdr[base + x * 4 + 1] = THREE.DataUtils.toHalfFloat(0.02);
        paddedHdr[base + x * 4 + 2] = THREE.DataUtils.toHalfFloat(isRed ? 0.02 : 4.0);
        paddedHdr[base + x * 4 + 3] = THREE.DataUtils.toHalfFloat(1.0);
      }
    }
    const gradedOut = new Uint8ClampedArray(w * h * 4);
    const params = resolveIndustrialGradingParams(HIKVISION_LOW_EXP);
    toneMapLinearHdrToSrgbRgba(paddedHdr, gradedOut, w, h, false, params, strideElems);
    // Row 0 -> bright red LED, Row 2 -> bright blue LED, zero NaN/0 leakage from padding
    expect(gradedOut[0]).toBeGreaterThan(175);
    expect(gradedOut[2]).toBeLessThan(40);
    const row2Start = 2 * w * 4;
    expect(gradedOut[row2Start]).toBeLessThan(40);
    expect(gradedOut[row2Start + 2]).toBeGreaterThan(175);
  });

  it('WT-84 WebGPU direct aligned readback: enforces Dawn 256-byte buffer sizing, reuses & unmaps staging GPUBuffer (zero VRAM leak), and unpacks non-64-aligned widths', async () => {
    // 72x64: NOT divisible by 64 (rgba8unorm: 288 -> 512) and NOT divisible by 32 (rgba16float: 576 -> 768)
    const w = 72;
    const h = 64;
    const streamer = new IndustrialCameraStreamer();
    const packets: IndustrialFramePacket[] = [];
    streamer.subscribe((pkt) => packets.push(pkt));

    streamer.configure({
      enabled: true,
      width: w,
      height: h,
      targetFps: 30,
      codec: 'rgba',
      jpegQuality: 0.85,
      exposureEv: -3.0,
    });

    interface FakeBufferRecord {
      size: number;
      backing: ArrayBuffer;
      mapped: boolean;
      destroyed: boolean;
      unmapCount: number;
      buffer: WebGpuBufferLike;
    }

    const createdBuffers: FakeBufferRecord[] = [];
    const copyCalls: Array<{ bytesPerRow: number; width: number; height: number; bufferSize: number }> = [];

    const mockDevice: WebGpuDeviceLike = {
      createBuffer: vi.fn(({ size }) => {
        const rec: FakeBufferRecord = {
          size,
          backing: new ArrayBuffer(size),
          mapped: false,
          destroyed: false,
          unmapCount: 0,
          buffer: null as unknown as WebGpuBufferLike,
        };
        rec.buffer = {
          mapAsync: vi.fn(async () => {
            if (rec.destroyed) throw new Error('AbortError: buffer destroyed');
            rec.mapped = true;
          }),
          getMappedRange: vi.fn((offset = 0, len = size - offset) => {
            if (!rec.mapped || rec.destroyed) throw new Error('Buffer not mapped');
            return rec.backing.slice(offset, offset + len);
          }),
          unmap: vi.fn(() => {
            rec.mapped = false;
            rec.unmapCount += 1;
          }),
          destroy: vi.fn(() => {
            rec.destroyed = true;
            rec.mapped = false;
          }),
        };
        createdBuffers.push(rec);
        return rec.buffer;
      }),
      createCommandEncoder: vi.fn(() => ({
        copyTextureToBuffer: vi.fn((source, dest, copySize) => {
          const rec = createdBuffers.find((b) => b.buffer === dest.buffer);
          expect(rec).toBeDefined();
          const tex = source.texture as { format: string };
          const bpp = tex.format === 'rgba16float' ? 8 : 4;
          const unpaddedRow = copySize.width * bpp;
          // Strict WebGPU Dawn validation assertions!
          expect(dest.bytesPerRow % 256).toBe(0);
          expect(dest.bytesPerRow).toBeGreaterThanOrEqual(unpaddedRow);
          const minRequired = dest.bytesPerRow * (copySize.height - 1) + unpaddedRow;
          expect(rec!.size).toBeGreaterThanOrEqual(minRequired);

          copyCalls.push({
            bytesPerRow: dest.bytesPerRow,
            width: copySize.width,
            height: copySize.height,
            bufferSize: rec!.size,
          });

          // Fill backing buffer with garbage padding + true pixel rows (left=red LED, right=blue LED)
          new Uint8Array(rec!.backing).fill(0xde);
          if (tex.format === 'rgba16float') {
            const u16 = new Uint16Array(rec!.backing);
            const strideElems = dest.bytesPerRow / 2;
            for (let y = 0; y < copySize.height; y++) {
              const rowBase = y * strideElems;
              for (let x = 0; x < copySize.width; x++) {
                const isLeft = x < copySize.width / 2;
                u16[rowBase + x * 4] = THREE.DataUtils.toHalfFloat(isLeft ? 4.0 : 0.02);
                u16[rowBase + x * 4 + 1] = THREE.DataUtils.toHalfFloat(0.02);
                u16[rowBase + x * 4 + 2] = THREE.DataUtils.toHalfFloat(isLeft ? 0.02 : 4.0);
                u16[rowBase + x * 4 + 3] = THREE.DataUtils.toHalfFloat(1.0);
              }
            }
          } else {
            const u8 = new Uint8Array(rec!.backing);
            for (let y = 0; y < copySize.height; y++) {
              const rowBase = y * dest.bytesPerRow;
              for (let x = 0; x < copySize.width; x++) {
                const isLeft = x < copySize.width / 2;
                u8[rowBase + x * 4] = isLeft ? 240 : 12;
                u8[rowBase + x * 4 + 1] = 18;
                u8[rowBase + x * 4 + 2] = isLeft ? 12 : 240;
                u8[rowBase + x * 4 + 3] = 255;
              }
            }
          }
        }),
        finish: vi.fn(() => ({ __cmdBuf: true })),
      })),
      queue: {
        submit: vi.fn(),
      },
    };

    const readRenderTargetPixelsAsync = vi.fn(async () => {
      throw new Error('three@0.175.0 broken readRenderTargetPixelsAsync must be bypassed!');
    });

    // Prevent async dynamic import of three/webgpu inside jsdom unit test
    (streamer as unknown as { webGpuPostPassFailed: boolean }).webGpuPostPassFailed = true;

    const webGpuHandle: WebGpuOffscreenCaptureHandle = {
      canvas: {} as HTMLCanvasElement,
      isPreviewingAimbot: false,
      renderer: {
        toneMapping: THREE.ACESFilmicToneMapping,
        toneMappingExposure: 1.0,
        backend: {
          isWebGPUBackend: true,
          device: mockDevice,
          get: vi.fn((tex: unknown) => {
            const t = tex as THREE.Texture;
            const fmt = t.type === THREE.HalfFloatType ? 'rgba16float' : 'rgba8unorm';
            return {
              texture: { format: fmt },
              textureDescriptorGPU: { format: fmt },
              format: fmt,
            };
          }),
        },
        getRenderTarget: vi.fn(() => null),
        setRenderTarget: vi.fn(),
        render: vi.fn(),
        readRenderTargetPixelsAsync,
      },
    };

    const scene = new THREE.Scene();

    try {
      // Capture 3 consecutive frames at 72x64 (rgba16float -> bytesPerRow = 768)
      streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1000, webGpuHandle, 3);
      await vi.waitFor(() => expect(packets).toHaveLength(1));

      streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1100, webGpuHandle, 3);
      await vi.waitFor(() => expect(packets).toHaveLength(2));

      streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1200, webGpuHandle, 3);
      await vi.waitFor(() => expect(packets).toHaveLength(3));

      // Bypassed broken three@0.175.0 readRenderTargetPixelsAsync
      expect(readRenderTargetPixelsAsync).not.toHaveBeenCalled();

      // Single pooled GPUBuffer created once and unmapped after every frame (zero VRAM leak!)
      expect(createdBuffers).toHaveLength(1);
      expect(createdBuffers[0].size).toBe(768 * h);
      expect(createdBuffers[0].unmapCount).toBe(3);
      expect(createdBuffers[0].mapped).toBe(false);
      expect(createdBuffers[0].destroyed).toBe(false);

      // Verify bottom-row pixels too (proves zero row-stride drift across all 64 rows!)
      const lastPkt = packets[2].payload;
      const lastRowLeft = (h - 1) * w * 4;
      const lastRowRight = ((h - 1) * w + (w - 1)) * 4;
      expect(lastPkt[lastRowLeft]).toBeGreaterThan(175); // Red LED
      expect(lastPkt[lastRowLeft + 2]).toBeLessThan(40);
      expect(lastPkt[lastRowRight]).toBeLessThan(40);
      expect(lastPkt[lastRowRight + 2]).toBeGreaterThan(175); // Blue LED

      // Now simulate active GPU post-pass outputting rgba8unorm at 1440x1080 (5760 -> 5888 bytesPerRow)
      streamer.configure({
        enabled: true,
        width: 1440,
        height: 1080,
        targetFps: 30,
        codec: 'rgba',
        jpegQuality: 0.85,
        exposureEv: -3.0,
      });
      // Old 72x64 pooled staging buffer was destroyed on resize!
      expect(createdBuffers[0].destroyed).toBe(true);

      // Inject a lightweight mock WebGPU post-pass so Pass 2 targets webGpuLdrTarget (rgba8unorm)
      const internal = streamer as unknown as {
        webGpuHdrTarget: THREE.RenderTarget | null;
        webGpuPostPassFailed: boolean;
        webGpuPostPass: {
          hdrTexture: THREE.Texture;
          exposureUniform: { value: number };
          temperatureUniform: { value: number };
          tintUniform: { value: number };
          gammaUniform: { value: number };
          saturationUniform: { value: number };
          contrastUniform: { value: number };
          render: () => void;
          dispose: () => void;
        } | null;
        ensureCaptureBuffers: (w: number, h: number, forWebGpu: boolean) => void;
      };
      internal.ensureCaptureBuffers(1440, 1080, true);
      internal.webGpuPostPassFailed = false;
      internal.webGpuPostPass = {
        hdrTexture: internal.webGpuHdrTarget!.texture,
        exposureUniform: { value: 0.125 },
        temperatureUniform: { value: 0 },
        tintUniform: { value: 0 },
        gammaUniform: { value: 1 },
        saturationUniform: { value: 1 },
        contrastUniform: { value: 1 },
        render: vi.fn(),
        dispose: vi.fn(),
      };

      streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1300, webGpuHandle, 3);
      await vi.waitFor(() => expect(packets).toHaveLength(4));

      const ldrCopy = copyCalls[copyCalls.length - 1];
      expect(ldrCopy).toEqual({
        bytesPerRow: 5888,
        width: 1440,
        height: 1080,
        bufferSize: 5888 * 1080,
      });
      const ldrPkt = packets[3].payload;
      expect(ldrPkt.byteLength).toBe(1440 * 1080 * 4);
      // Verify bottom-right pixel on row 1079 is uncorrupted blue (12, 18, 240, 255)
      const br = (1079 * 1440 + 1439) * 4;
      expect(ldrPkt[br]).toBe(12);
      expect(ldrPkt[br + 1]).toBe(18);
      expect(ldrPkt[br + 2]).toBe(240);
      expect(ldrPkt[br + 3]).toBe(255);
    } finally {
      streamer.dispose();
    }

    // Every allocated GPUBuffer is destroyed on dispose()
    expect(createdBuffers.every((b) => b.destroyed)).toBe(true);
  });

  it('WT-86 WebGL2 async double-buffered PBO readback: uses GPU uFlipY, non-blocking clientWaitSync, zero sync readRenderTargetPixels stall, and cleans up PBO/syncs on resize & dispose', () => {
    const w = 160;
    const h = 120;
    const streamer = new IndustrialCameraStreamer();
    streamer.configure({
      enabled: true,
      width: w,
      height: h,
      targetFps: 60,
      codec: 'rgba',
      jpegQuality: 0.8,
      exposureEv: -3.0,
      reusePayloadBuffer: true,
    });

    const receivedFirstPixels: Array<[number, number, number, number]> = [];
    streamer.subscribe((pkt) => {
      receivedFirstPixels.push([pkt.payload[0], pkt.payload[1], pkt.payload[2], pkt.payload[3]]);
    });

    interface FakePbo {
      id: number;
      data: Uint8Array;
      deleted: boolean;
    }
    interface FakeSync {
      id: number;
      ready: boolean;
      deleted: boolean;
    }

    const pbos: FakePbo[] = [];
    const syncs: FakeSync[] = [];
    let boundPbo: FakePbo | null = null;
    let frameCounter = 0;

    const mockGl2 = {
      PIXEL_PACK_BUFFER: 0x88eb,
      STREAM_READ: 0x88e1,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
      ALREADY_SIGNALED: 0x911a,
      CONDITION_SATISFIED: 0x911c,
      TIMEOUT_EXPIRED: 0x911b,
      WAIT_FAILED: 0x911d,
      createBuffer: vi.fn(() => {
        const pbo: FakePbo = { id: pbos.length + 1, data: new Uint8Array(0), deleted: false };
        pbos.push(pbo);
        return pbo;
      }),
      deleteBuffer: vi.fn((b: FakePbo) => {
        b.deleted = true;
      }),
      bindBuffer: vi.fn((_target: number, b: FakePbo | null) => {
        boundPbo = b;
      }),
      bufferData: vi.fn((_target: number, size: number) => {
        if (boundPbo) boundPbo.data = new Uint8Array(size);
      }),
      readPixels: vi.fn((_x: number, _y: number, rw: number, rh: number, _fmt: number, _type: number, offset: number) => {
        expect(offset).toBe(0);
        expect(boundPbo).not.toBeNull();
        frameCounter += 1;
        boundPbo!.data.fill(0);
        // Tag pixel 0 with frameCounter so we verify exact slot order & top-down data
        boundPbo!.data[0] = frameCounter * 40;
        boundPbo!.data[1] = 15;
        boundPbo!.data[2] = 200;
        boundPbo!.data[3] = 255;
        expect(boundPbo!.data.byteLength).toBe(rw * rh * 4);
      }),
      fenceSync: vi.fn(() => {
        const s: FakeSync = { id: syncs.length + 1, ready: false, deleted: false };
        syncs.push(s);
        return s;
      }),
      clientWaitSync: vi.fn((s: FakeSync, _flags: number, timeout: number) => {
        expect(timeout).toBe(0); // Strictly non-blocking!
        return s.ready ? 0x911a : 0x911b;
      }),
      deleteSync: vi.fn((s: FakeSync) => {
        s.deleted = true;
      }),
      getBufferSubData: vi.fn((_target: number, _offset: number, dst: Uint8ClampedArray) => {
        expect(boundPbo).not.toBeNull();
        dst.set(boundPbo!.data);
      }),
      flush: vi.fn(),
    };

    const readRenderTargetPixelsSpy = vi.fn();
    let currentTarget: THREE.WebGLRenderTarget | null = null;
    let lastPostFlipY = -1;
    const mockWebGlRenderer = {
      toneMapping: THREE.ACESFilmicToneMapping,
      toneMappingExposure: 1.0,
      getContext: () => mockGl2,
      getRenderTarget: () => currentTarget,
      setRenderTarget: (t: THREE.WebGLRenderTarget | null) => {
        currentTarget = t;
      },
      clear: vi.fn(),
      render: vi.fn((sc: THREE.Scene) => {
        const mesh = sc.children[0] as THREE.Mesh | undefined;
        const mat = mesh?.material as THREE.ShaderMaterial | undefined;
        if (mat?.uniforms?.uFlipY) {
          lastPostFlipY = mat.uniforms.uFlipY.value as number;
        }
      }),
      readRenderTargetPixels: readRenderTargetPixelsSpy,
    } as unknown as THREE.WebGLRenderer;

    const scene = new THREE.Scene();

    try {
      // Tick 1 (1000 ms): submits async DMA into PBO[0] with GPU uFlipY=1.0, zero sync stall
      streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, mockWebGlRenderer, 1000, null, 3);
      expect(pbos).toHaveLength(2);
      expect(syncs).toHaveLength(1);
      expect(lastPostFlipY).toBe(1.0);
      expect(boundPbo).toBeNull(); // PIXEL_PACK_BUFFER cleanly unbound!
      expect(readRenderTargetPixelsSpy).not.toHaveBeenCalled();
      expect(receivedFirstPixels).toHaveLength(0);

      // Tick 2 (1016.0 ms — 0.67 ms early VSync jitter at 60 FPS!):
      // Sync 0 completes -> drains PBO[0] AND submits PBO[1] without skipping a beat!
      syncs[0].ready = true;
      streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, mockWebGlRenderer, 1016.0, null, 3);
      expect(syncs[0].deleted).toBe(true);
      expect(syncs).toHaveLength(2);
      expect(receivedFirstPixels).toEqual([[40, 15, 200, 255]]);
      expect(boundPbo).toBeNull();

      // Tick 3 (1032.2 ms): Sync 1 completes -> drains PBO[1] & reuses PBO[0]
      syncs[1].ready = true;
      streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, mockWebGlRenderer, 1032.2, null, 3);
      expect(syncs[1].deleted).toBe(true);
      expect(receivedFirstPixels).toEqual([
        [40, 15, 200, 255],
        [80, 15, 200, 255],
      ]);
      expect(readRenderTargetPixelsSpy).not.toHaveBeenCalled();
    } finally {
      streamer.dispose();
    }

    // All PBO buffers and pending sync objects are cleanly deleted on dispose()
    expect(pbos.every((b) => b.deleted)).toBe(true);
    expect(syncs.every((s) => s.deleted)).toBe(true);
  });

  it('WT-91 WebGPU 2-slot double-buffered overlapping readback + 4x packed BayerRG8 at 1440x1080', async () => {
    // 1. Verify CPU packRgbaToBayerRg8 exact RGGB pattern
    const rgba = new Uint8Array([
      // row 0 (even): R0, G1, R2, G3
      11, 12, 13, 255, 21, 22, 23, 255, 31, 32, 33, 255, 41, 42, 43, 255,
      // row 1 (odd): G0, B1, G2, B3
      51, 52, 53, 255, 61, 62, 63, 255, 71, 72, 73, 255, 81, 82, 83, 255,
    ]);
    const bayer = new Uint8Array(8);
    packRgbaToBayerRg8(rgba, bayer, 4, 2);
    expect(Array.from(bayer)).toEqual([11, 22, 31, 42, 52, 63, 72, 83]);
    expect(INDUSTRIAL_BAYER_POST_FRAGMENT_SHADER).toContain('vec4 evenOut = vec4(c0.r, c1.g, c2.r, c3.g)');
    expect(INDUSTRIAL_BAYER_POST_FRAGMENT_SHADER).toContain('vec4 oddOut = vec4(c0.g, c1.b, c2.g, c3.b)');

    // 2. Verify WebGPU 2-slot double-buffered staging ring overlaps Frame 2 while Frame 1 mapAsync is still in flight
    //    AND reads 4x smaller 360x1080 rgba8unorm (1536 bytesPerRow = 1.66 MB instead of 6.36 MB!) for 1440x1080 BayerRG8.
    const w = 1440;
    const h = 1080;
    const streamer = new IndustrialCameraStreamer();
    const emitted: Array<{ seq: number; codec: string; len: number; firstByte: number; lastByte: number }> = [];
    streamer.subscribe((pkt) => {
      emitted.push({
        seq: pkt.seq,
        codec: pkt.codec,
        len: pkt.payload.byteLength,
        firstByte: pkt.payload[0],
        lastByte: pkt.payload[pkt.payload.byteLength - 1],
      });
    });

    streamer.configure({
      enabled: true,
      width: w,
      height: h,
      targetFps: 60,
      codec: 'bayer_rg8',
      jpegQuality: 0.8,
      exposureEv: -3.0,
      reusePayloadBuffer: true,
    });

    const pendingMaps: Array<{ resolve: () => void }> = [];
    const createdBuffers: Array<{ size: number; backing: ArrayBuffer; destroyed: boolean; unmapCount: number; buffer: WebGpuBufferLike }> = [];
    const copyLog: Array<{ width: number; height: number; bytesPerRow: number }> = [];
    let submitIdx = 0;

    const mockDevice: WebGpuDeviceLike = {
      createBuffer: vi.fn(({ size }) => {
        const rec = {
          size,
          backing: new ArrayBuffer(size),
          destroyed: false,
          unmapCount: 0,
          buffer: null as unknown as WebGpuBufferLike,
        };
        rec.buffer = {
          mapAsync: vi.fn(() => new Promise<void>((resolve) => pendingMaps.push({ resolve }))),
          getMappedRange: vi.fn((offset = 0, len = size - offset) => rec.backing.slice(offset, offset + len)),
          unmap: vi.fn(() => {
            rec.unmapCount += 1;
          }),
          destroy: vi.fn(() => {
            rec.destroyed = true;
          }),
        };
        createdBuffers.push(rec);
        return rec.buffer;
      }),
      createCommandEncoder: vi.fn(() => ({
        copyTextureToBuffer: vi.fn((_src, dest, copySize) => {
          submitIdx += 1;
          copyLog.push({ width: copySize.width, height: copySize.height, bytesPerRow: dest.bytesPerRow });
          const rec = createdBuffers.find((b) => b.buffer === dest.buffer)!;
          const u8 = new Uint8Array(rec.backing);
          u8.fill(0xee);
          // Write tag byte on row 0 col 0 and last row last col
          u8[0] = submitIdx * 30;
          u8[(copySize.height - 1) * dest.bytesPerRow + copySize.width * 4 - 1] = submitIdx * 30 + 7;
        }),
        finish: vi.fn(() => ({})),
      })),
      queue: { submit: vi.fn() },
    };

    const webGpuHandle: WebGpuOffscreenCaptureHandle = {
      canvas: {} as HTMLCanvasElement,
      isPreviewingAimbot: false,
      renderer: {
        toneMapping: THREE.ACESFilmicToneMapping,
        toneMappingExposure: 1.0,
        backend: {
          isWebGPUBackend: true,
          device: mockDevice,
          get: vi.fn(() => ({
            texture: { format: 'rgba8unorm' },
            textureDescriptorGPU: { format: 'rgba8unorm' },
            format: 'rgba8unorm',
          })),
        },
        getRenderTarget: vi.fn(() => null),
        setRenderTarget: vi.fn(),
        render: vi.fn(),
      },
    };

    // Inject mock GPU Bayer post-pass
    const internal = streamer as unknown as {
      webGpuHdrTarget: THREE.RenderTarget | null;
      webGpuPostPassFailed: boolean;
      webGpuPostPass: {
        hdrTexture: THREE.Texture;
        exposureUniform: { value: number };
        temperatureUniform: { value: number };
        tintUniform: { value: number };
        gammaUniform: { value: number };
        saturationUniform: { value: number };
        contrastUniform: { value: number };
        invWidthUniform: { value: number };
        heightUniform: { value: number };
        render: () => void;
        renderBayer: () => void;
        dispose: () => void;
      } | null;
      ensureCaptureBuffers: (w: number, h: number, forWebGpu: boolean) => void;
    };
    internal.ensureCaptureBuffers(w, h, true);
    const renderBayerSpy = vi.fn();
    internal.webGpuPostPassFailed = false;
    internal.webGpuPostPass = {
      hdrTexture: internal.webGpuHdrTarget!.texture,
      exposureUniform: { value: 0.125 },
      temperatureUniform: { value: 0 },
      tintUniform: { value: 0 },
      gammaUniform: { value: 1 },
      saturationUniform: { value: 1 },
      contrastUniform: { value: 1 },
      invWidthUniform: { value: 1 / w },
      heightUniform: { value: h },
      render: vi.fn(),
      renderBayer: renderBayerSpy,
      dispose: vi.fn(),
    };

    const scene = new THREE.Scene();
    try {
      // Frame 1 submitted into Slot 0 (mapAsync stays pending)
      streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1000, webGpuHandle, 3);
      expect(pendingMaps).toHaveLength(1);
      expect(createdBuffers).toHaveLength(1);

      // Frame 2 submitted 16.7ms later WHILE Frame 1 is STILL in flight -> overlaps cleanly into Slot 1!
      streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1016.7, webGpuHandle, 3);
      expect(pendingMaps).toHaveLength(2);
      expect(createdBuffers).toHaveLength(2);

      // Frame 3 while BOTH slots are busy -> skipped cleanly (backpressure, no 3rd buffer!)
      streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1033.4, webGpuHandle, 3);
      expect(pendingMaps).toHaveLength(2);
      expect(createdBuffers).toHaveLength(2);

      // Verify 4x smaller GPU copy dimensions: 360x1080 rgba8unorm, bytesPerRow=1536 (1.66 MB vs 6.36 MB!)
      expect(renderBayerSpy).toHaveBeenCalledTimes(2);
      expect(copyLog).toEqual([
        { width: 360, height: 1080, bytesPerRow: 1536 },
        { width: 360, height: 1080, bytesPerRow: 1536 },
      ]);

      // Resolve Slot 0 then Slot 1 -> both emit full 1440x1080 BayerRG8 frames (1,555,200 bytes)
      pendingMaps[0].resolve();
      await vi.waitFor(() => expect(emitted).toHaveLength(1));
      pendingMaps[1].resolve();
      await vi.waitFor(() => expect(emitted).toHaveLength(2));

      expect(emitted).toEqual([
        { seq: 1, codec: 'bayer_rg8', len: 1440 * 1080, firstByte: 30, lastByte: 37 },
        { seq: 2, codec: 'bayer_rg8', len: 1440 * 1080, firstByte: 60, lastByte: 67 },
      ]);
      expect(createdBuffers[0].unmapCount).toBe(1);
      expect(createdBuffers[1].unmapCount).toBe(1);
    } finally {
      streamer.dispose();
    }
    expect(createdBuffers.every((b) => b.destroyed)).toBe(true);
  });
});
