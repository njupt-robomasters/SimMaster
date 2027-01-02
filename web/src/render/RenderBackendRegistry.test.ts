import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RENDER_QUALITY,
  type RenderPropState,
} from '@/contracts';
import {
  PROP_GROUP_OUTPOST_BLUE_ROTOR,
  PROP_GROUP_OUTPOST_RED_ROTOR,
  PropAssembly,
} from './PropAssembly';
import { RenderBackendRegistry } from './RenderBackendRegistry';
import { bindNativeRenderHost } from './NativeRenderHost';
import { RenderPeer, canvasFixture } from './__tests__/nativeRenderFixture';
import { createSampleFrame } from './__tests__/renderFrameFixture';

const DEFAULT_PROPS: RenderPropState = {
  redBaseOpening: 0,
  blueBaseOpening: 0,
  redBaseHp: 5000,
  blueBaseHp: 5000,
  redOutpostAngleRad: 0,
  blueOutpostAngleRad: 0,
  redOutpostHp: 1500,
  blueOutpostHp: 1500,
  redOutpostOwner: 'red',
  blueOutpostOwner: 'blue',
  powerRuneAngleRad: 0,
  powerRuneLitMask: 0,
  powerRuneLockedMask: 0,
  powerRuneTeam: 'none',
  stationDoorOpenRed: 0,
  stationDoorOpenBlue: 0,
};

describe('RenderBackendRegistry, RenderShmBackend & PropAssembly', () => {
  it('registers all active render backends and selects defaults from EngineCapabilities', async () => {
    const registry = new RenderBackendRegistry();
    expect(registry.has('three-webgpu')).toBe(true);
    expect(registry.has('three-webgl2')).toBe(true);
    expect(registry.has('render-shm')).toBe(true);
    expect(registry.has('wgpu-native')).toBe(false);

    // Pure browser without WebGPU falls back cleanly to three-webgl2
    expect(
      registry.selectBestBackend('three-webgpu', {
        hasWebGpu: false,
        canUseNativeRender: false,
      }),
    ).toBe('three-webgl2');

    // Electron with native render exposes render-shm
    const desktopAvailable = registry.getAvailableBackends({
      hasWebGpu: true,
      canUseNativeRender: true,
    });
    expect(desktopAvailable).toContain('three-webgpu');
    expect(desktopAvailable).toContain('three-webgl2');
    expect(desktopAvailable).toContain('render-shm');

    // Creates instances for every active backend via createAsync
    const webgpu = await registry.createAsync('three-webgpu');
    const webgl2 = await registry.createAsync('three-webgl2');
    const native = await registry.createAsync('render-shm');
    expect(webgpu.id).toBe('three-webgpu');
    expect(webgl2.id).toBe('three-webgl2');
    expect(native.id).toBe('render-shm');
    webgpu.dispose();
    webgl2.dispose();
    native.dispose();
  });

  it('uses the runtime host in a native backend created via createAsync and presents an actual v2 BGRA frame', async () => {
    const peer = new RenderPeer();
    const unbind = bindNativeRenderHost(() => peer.host);
    const { canvas, ctx } = canvasFixture();
    const backend = await new RenderBackendRegistry().createAsync('render-shm');
    try {
      await backend.init(canvas, DEFAULT_RENDER_QUALITY);
      const frame = createSampleFrame();
      backend.render(frame);
      peer.ready();
      peer.image();
      backend.render(frame);
      expect(backend.getStats()).toMatchObject({
        backendBadge: '光追渲染器 · Metal', gpuName: 'Apple M4', gpuUtilizationPct: null, renderWorkMs: null,
      });
      expect(Array.from(ctx.putImageData.mock.calls[0][0].data.slice(0, 4))).toEqual([240, 20, 10, 255]);
      peer.notify('frame.stats', { fps: 60, renderWorkMs: 4.2, gpuUtilizationPct: 47.4 });
      expect(backend.getStats()).toMatchObject({ gpuUtilizationPct: 47.4, renderWorkMs: 4.2 });
    } finally {
      backend.dispose();
      unbind();
    }
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it('PropAssembly parses rmuc2027_7v7 physics/props.xml and evaluates animated prop matrices', () => {
    const propsXmlPath = path.resolve(
      __dirname,
      '../../../assets/arenas/rmuc2027_7v7/physics/props.xml',
    );
    const xml = fs.readFileSync(propsXmlPath, 'utf8');
    const assembly = PropAssembly.parseMjcf(xml);
    expect(assembly.bodies.length).toBeGreaterThanOrEqual(40);
    expect(assembly.stepSha256.length).toBe(64);

    const restMats = assembly.evaluateTransforms(DEFAULT_PROPS);
    const animatedMats = assembly.evaluateTransforms({
      ...DEFAULT_PROPS,
      redBaseOpening: 1.0,
      blueBaseOpening: 0.5,
      redOutpostAngleRad: Math.PI * 0.5,
      blueOutpostAngleRad: -Math.PI * 0.25,
      powerRuneAngleRad: 1.2,
      stationDoorOpenRed: 1.0,
      stationDoorOpenBlue: 1.0,
    });

    // Energy rotor (group 1) rotated
    expect(animatedMats[1].equals(restMats[1])).toBe(false);
    // Red base petal (group 2) opened
    expect(animatedMats[2].equals(restMats[2])).toBe(false);
    // Outpost rotors (groups 8 and 9) rotated
    expect(animatedMats[PROP_GROUP_OUTPOST_RED_ROTOR].equals(restMats[PROP_GROUP_OUTPOST_RED_ROTOR])).toBe(false);
    expect(animatedMats[PROP_GROUP_OUTPOST_BLUE_ROTOR].equals(restMats[PROP_GROUP_OUTPOST_BLUE_ROTOR])).toBe(false);
    // Station doors (groups 20 and 21) slid
    expect(animatedMats[20].equals(restMats[20])).toBe(false);
    expect(animatedMats[21].equals(restMats[21])).toBe(false);
  });
});
