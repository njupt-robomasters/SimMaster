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
});
