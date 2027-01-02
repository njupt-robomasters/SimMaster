import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY } from '@/contracts';
import { ArenaSceneManager } from '../ArenaSceneManager';
import type { AssetModelLoader } from '../AssetModelLoader';
import { DecodedAssetPool, releaseSharedBitmap, retainSharedBitmap } from '../DecodedAssetPool';
import { FramePresentation } from '../FramePresentation';
import { ArenaLights } from '../lighting/ArenaLights';
import { createDrawingBufferGrade } from '../nodes/DrawingBufferGrade';
import { SMFB_MAGIC, StreamFrameTransport } from '../RenderFrameTransport';
import { RenderShmBackend } from '../RenderShmBackend';
import { VideoFrameTransport } from '../VideoFrameTransport';
import { canvasFixture, RenderPeer } from './nativeRenderFixture';
import { createSampleFrame } from './renderFrameFixture';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Error & device-loss contracts (#91)', () => {
  it('handles WebGL2 null fenceSync and WAIT_FAILED via fail() without throwing out of render', () => {
    const onFail = vi.fn();
    const p1 = new FramePresentation();
    p1.watch(onFail);
    const glNullFence = {
      SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
      fenceSync: vi.fn(() => null),
      flush: vi.fn(),
    } as unknown as WebGL2RenderingContext;
    expect(() => p1.submitted(glNullFence)).not.toThrow();
    expect(p1.lost).toBe(true);
    expect(onFail).toHaveBeenCalledTimes(1);

    const onFail2 = vi.fn();
    const p2 = new FramePresentation();
    p2.watch(onFail2);
    const fakeSync = {} as WebGLSync;
    const glWaitFailed = {
      SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
      WAIT_FAILED: 0x911d,
      TIMEOUT_EXPIRED: 0x911b,
      fenceSync: vi.fn(() => fakeSync),
      flush: vi.fn(),
      isContextLost: vi.fn(() => false),
      clientWaitSync: vi.fn(() => 0x911d),
      deleteSync: vi.fn(),
    } as unknown as WebGL2RenderingContext;
    p2.submitted(glWaitFailed);
    expect(() => p2.presented(glWaitFailed)).not.toThrow();
    expect(p2.presented(glWaitFailed)).toBe(false);
    expect(p2.lost).toBe(true);
    expect(glWaitFailed.deleteSync).toHaveBeenCalledWith(fakeSync);
    expect(onFail2).toHaveBeenCalledTimes(1);
  });

  it('does not throw synchronously from RenderShmBackend.render() after entering failed state', async () => {
    const peer = new RenderPeer();
    const { canvas } = canvasFixture(128, 72);
    const backend = new RenderShmBackend(() => peer.host);
    const onLost = vi.fn();
    backend.onDeviceLost(onLost);
    await backend.init(canvas, DEFAULT_RENDER_QUALITY);
    const frame = createSampleFrame();
    backend.render(frame);
    peer.notify('session.error', { message: 'Driver fault' });
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(() => backend.render(frame)).not.toThrow();
    backend.dispose();
  });

  it('unlocks ArenaSceneManager state after loadArena() failure so retry succeeds', async () => {
    let venueCalls = 0;
    const fieldGroup = new THREE.Group();
    fieldGroup.name = 'RetryField';
    const venueGroup = new THREE.Group();
    venueGroup.name = 'RetryVenue';
    const loader = {
      loadJson: vi.fn(async () => ({
        arenas: [{ id: 'rmuc2027_7v7', assetPath: 'arenas/rmuc2027_7v7/field.glb' }],
        venues: [{ id: 'shenzhen_bay_sports_center_gymnasium', assetPath: 'environments/shenzhen_bay_sports_center_gymnasium/stadium.glb' }],
        files: [
          { path: 'arenas/rmuc2027_7v7/field.glb' },
          { path: 'environments/shenzhen_bay_sports_center_gymnasium/stadium.glb' },
        ],
      })),
      loadGlb: vi.fn(async (relPath: string) => {
        if (relPath.endsWith('stadium.glb')) {
          venueCalls += 1;
          if (venueCalls === 1) throw new Error('transient venue failure');
          return { scene: venueGroup.clone() };
        }
        return { scene: fieldGroup.clone() };
      }),
      loadText: vi.fn(async () => ''),
      loadTexture: vi.fn(async () => new THREE.Texture()),
      loadHdr: vi.fn(async () => null),
      resolveUrl: vi.fn(async (p: string) => p),
      dispose: vi.fn(),
    } as unknown as AssetModelLoader;

    const scene = new THREE.Scene();
    const mgr = new ArenaSceneManager(scene, loader, false, 8);
    // Simulate a throw inside assembleArena (e.g. manifest/sub-component failure)
    const assembleSpy = vi.spyOn(
      mgr as unknown as { assembleArena: (...args: unknown[]) => Promise<void> },
      'assembleArena',
    );
    assembleSpy.mockRejectedValueOnce(new Error('transient arena assemble failure'));
    await expect(mgr.loadArena('rmuc2027_7v7', 'none')).rejects.toThrow('transient arena assemble failure');
    expect(mgr.getActiveArenaId()).toBe('');

    // Retrying the same arenaId MUST NOT short-circuit as already loaded.
    await mgr.loadArena('rmuc2027_7v7', 'none');
    expect(mgr.getActiveArenaId()).toBe('rmuc2027_7v7');
    expect(assembleSpy).toHaveBeenCalledTimes(2);
    mgr.dispose();
  });

  it('re-negotiates WebCodecs video codecs when SHM open fails and falls back to WS', async () => {
    const avc = 'avc1.640034';
    vi.stubGlobal('EncodedVideoChunk', class {
      constructor(init: EncodedVideoChunkInit) { Object.assign(this, init); }
    });
    vi.stubGlobal('VideoDecoder', class {
      static async isConfigSupported(cfg: VideoDecoderConfig) { return { supported: cfg.codec === avc }; }
      configure = vi.fn();
      decode = vi.fn();
      close = vi.fn();
    });

    const peer = new RenderPeer({
      hasDirectRenderShm: true,
      openDirectRenderShm: vi.fn(() => ({ ok: false, error: 'SHM mapping unavailable' })),
      closeDirectRenderShm: vi.fn(),
      pollRenderFrame: vi.fn(() => null),
    });
    const { canvas } = canvasFixture(128, 72);
    const backend = new RenderShmBackend(() => peer.host);
    await backend.init(canvas, DEFAULT_RENDER_QUALITY);
    backend.render(createSampleFrame());

    // peer.ready() sends session.ready + surface.ready (kind: 'shm'), triggering SHM open failure -> WS codec probe
    peer.ready();
    await vi.waitFor(() => {
      expect(peer.commands('transport.select')).toHaveLength(1);
    });
    expect(peer.commands('transport.select')[0]).toMatchObject({
      transport: 'ws',
      codecs: [avc],
      surfaceSeq: 2,
    });
    backend.dispose();
  });
});

describe('VRAM & memory leak fixes (#91)', () => {
  it('ArenaLights.dispose() disposes shadow map and removes/disposes all lights from scene', () => {
    const scene = new THREE.Scene();
    const lights = new ArenaLights(scene, false);
    const keyLight = scene.children.find(
      c => c instanceof THREE.DirectionalLight && c.castShadow,
    ) as THREE.DirectionalLight;
    expect(keyLight).toBeDefined();
    const fakeShadowMap = new THREE.WebGLRenderTarget(1024, 1024);
    const disposeShadowMap = vi.spyOn(fakeShadowMap, 'dispose');
    const disposeShadow = vi.spyOn(keyLight.shadow, 'dispose');
    const disposeKey = vi.spyOn(keyLight, 'dispose');
    keyLight.shadow.map = fakeShadowMap;

    const pointLights = scene.children.filter(c => c instanceof THREE.PointLight) as THREE.PointLight[];
    expect(pointLights).toHaveLength(3);
    const pointDisposeSpies = pointLights.map(l => vi.spyOn(l, 'dispose'));

    lights.dispose();

    expect(disposeShadowMap).toHaveBeenCalledTimes(1);
    expect(disposeShadow).toHaveBeenCalledTimes(1);
    expect(disposeKey).toHaveBeenCalledTimes(1);
    for (const spy of pointDisposeSpies) expect(spy).toHaveBeenCalledTimes(1);
    expect(scene.children).toHaveLength(0);
    expect(scene.fog).toBeNull();
  });

  it('DrawingBufferGrade.dispose() detaches QuadMesh material and calls optional quadMesh.dispose()', async () => {
    const [webgpu, tsl] = await Promise.all([import('three/webgpu'), import('three/tsl')]);
    const quadDispose = vi.fn();
    let createdQuad: { material: unknown; dispose: () => void } | null = null;
    class TrackedQuadMesh extends webgpu.QuadMesh {
      dispose = quadDispose;
      constructor() {
        super();
        createdQuad = this;
      }
    }
    const grade = createDrawingBufferGrade(
      { ...webgpu, QuadMesh: TrackedQuadMesh as unknown as typeof webgpu.QuadMesh },
      tsl,
      tsl.vec4(1, 0, 0, 1),
    );
    grade.dispose();
    expect(createdQuad).not.toBeNull();
    expect(createdQuad!.material).toBeNull();
    expect(quadDispose).toHaveBeenCalledTimes(1);
  });

  it('DecodedAssetPool closes evicted ImageBitmaps immediately when unheld and defers until last holder releases', async () => {
    const pool = new DecodedAssetPool(16);
    const makeBitmap = () => ({ width: 2, height: 2, close: vi.fn() }) as unknown as ImageBitmap;

    const unheldA = makeBitmap();
    const heldB = makeBitmap();
    const incomingC = makeBitmap();

    // Acquire unheld bitmap A (16 bytes), then held bitmap B (16 bytes) -> evicts A immediately.
    await pool.image('a', async () => unheldA);
    expect(unheldA.close).not.toHaveBeenCalled();

    const bmpB = await pool.image('b', async () => heldB);
    retainSharedBitmap(bmpB);
    expect(unheldA.close).toHaveBeenCalledTimes(1);
    expect(heldB.close).not.toHaveBeenCalled();

    // Incoming C evicts heldB from pool, but heldB stays open while retained.
    await pool.image('c', async () => incomingC);
    expect(heldB.close).not.toHaveBeenCalled();

    // Releasing last holder immediately closes evicted heldB.
    releaseSharedBitmap(bmpB);
    expect(heldB.close).toHaveBeenCalledTimes(1);

    pool.dispose();
    expect(incomingC.close).toHaveBeenCalledTimes(1);
    // Never double-closed
    expect(unheldA.close).toHaveBeenCalledTimes(1);
    expect(heldB.close).toHaveBeenCalledTimes(1);
  });
});

describe('Transport replayIfNoNew parity (#91)', () => {
  it('StreamFrameTransport replays last valid frame when replayIfNoNew is true', () => {
    const transport = new StreamFrameTransport();
    transport.open({
      kind: 'ws',
      format: 'BGRA8',
      width: 2,
      height: 2,
      switchEpoch: 1,
      surfaceSeq: 1,
    });
    const buf = new ArrayBuffer(32 + 16);
    new Uint32Array(buf, 0, 8).set([SMFB_MAGIC, 2, 2, 2, 5, 1, 0, 16]);
    const bounds = { switchEpoch: 1, minCameraSeq: 1, maxCameraSeq: 5 };
    transport.receive(buf, bounds);

    const first = transport.read(bounds);
    expect(first?.cameraSeq).toBe(5);
    // Without replayIfNoNew, second read returns null.
    expect(transport.read(bounds)).toBeNull();
    // With replayIfNoNew (e.g. after WebGL context restore), replays last frame within bounds.
    const replayed = transport.read({ ...bounds, minCameraSeq: 5, replayIfNoNew: true });
    expect(replayed?.cameraSeq).toBe(5);
    expect(replayed?.pixels?.byteLength).toBe(16);
    transport.close();
    expect(transport.read({ ...bounds, minCameraSeq: 5, replayIfNoNew: true })).toBeNull();
  });

  it('VideoFrameTransport retains held VideoFrame for replayIfNoNew and guards pending underflow', () => {
    let callbacks!: VideoDecoderInit;
    vi.stubGlobal('EncodedVideoChunk', class {
      constructor(init: EncodedVideoChunkInit) { Object.assign(this, init); }
    });
    vi.stubGlobal('VideoDecoder', class {
      state = 'configured';
      constructor(init: VideoDecoderInit) { callbacks = init; }
      configure = vi.fn();
      decode = vi.fn();
      close = vi.fn();
    });

    const fallback = vi.fn();
    const transport = new VideoFrameTransport(fallback);
    transport.open({
      kind: 'ws',
      format: 'annex-b',
      codec: 'avc1.640034',
      encoder: 'hardware',
      width: 64,
      height: 64,
      switchEpoch: 1,
      surfaceSeq: 1,
    });

    // Stray decoder output when pending === 0 must not underflow pending to -1.
    const frame1 = { timestamp: 3, displayWidth: 64, displayHeight: 64, close: vi.fn() } as unknown as VideoFrame;
    callbacks.output(frame1);
    const bounds = { switchEpoch: 1, minCameraSeq: 1, maxCameraSeq: 3 };
    expect(transport.read(bounds)?.video).toBe(frame1);
    expect(transport.read(bounds)).toBeNull();
    expect(frame1.close).not.toHaveBeenCalled();

    const replayed = transport.read({ ...bounds, minCameraSeq: 3, replayIfNoNew: true });
    expect(replayed?.video).toBe(frame1);
    expect(fallback).not.toHaveBeenCalled();

    transport.close();
    expect(frame1.close).toHaveBeenCalledTimes(1);
  });
});
