import * as THREE from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { RobotLedState, type IndustrialFramePacket, type RenderRobotState } from '@/contracts';
import type { AssetModelLoader } from '../../AssetModelLoader';
import { IndustrialCameraStreamer, type WebGpuOffscreenCaptureHandle } from '../../IndustrialCameraStreamer';
import { RobotVisualRigManager } from '../../RobotVisualRig';
import { HIKVISION_LOW_EXP, SAMPLE_POSE } from './cameraFixture';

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

afterEach(() => {
  vi.restoreAllMocks();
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
    armorNumber: 3,
    position: { x: 0, y: 0, z: 0.2 },
    orientation: { x: 0, y: 0, z: 0, w: 1 },
    joints: {},
    gimbalYawRad: 0,
    gimbalPitchRad: 0,
    hp: 200,
    maxHp: 200,
    hpRatio: 1,
    heatRatio: 0, isHeatLocked: false,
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
