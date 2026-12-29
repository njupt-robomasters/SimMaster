// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRuntimeCommandBus, type RuntimeCommandRegistrarDeps } from '@/app/runtime/RuntimeCommandRegistrar';
import { AssetManager } from '@/assets/AssetManager';
import { RefereeEngine2027 } from '@/sim/referee';
import { useAppStore } from '@/store';
import { SoloSetupPanel } from '@/ui/panels/SoloSetupPanel';
import { MinimapOverlay } from '../MinimapOverlay';
import { BigMapOverlay } from '../overlays/BigMapOverlay';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const arena = 'rmuc2027_7v7';
const mapPath = 'arenas/' + arena + '/minimap.png';
const bundleId = 'arena_' + arena;
const snapshot = new RefereeEngine2027(arena).getSnapshot();
const props = { viewerTeam: 'red' as const, robots: [], minimapVisibility: 1, snapshot };
const preview = () => document.querySelector('[data-start-match-minimap-preview] img')?.getAttribute('src');
const bigMap = () => document.querySelector('[data-bigmap-image]')?.getAttribute('src');
let root: Root;
let maps: HTMLImageElement[];
let assets: AssetManager | undefined;

function renderHud() {
  root.render(<><MinimapOverlay {...props} /><BigMapOverlay {...props} /></>);
}

function register(manager: AssetManager) {
  assets = manager;
  const { getMinimapUrl } = createRuntimeCommandBus({ assets } as RuntimeCommandRegistrarDeps);
  useAppStore.getState().registerCommands({ getMinimapUrl });
}

beforeEach(() => {
  useAppStore.getState().resetStore();
  useAppStore.getState().setArenaId(arena);
  useAppStore.getState().setLanguage('zh-CN');
  root = createRoot(document.body.appendChild(document.createElement('div')));
  maps = [];
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.stubGlobal('Image', function Image() {
    const image = document.createElement('img');
    maps.push(image);
    return image;
  });
});

afterEach(() => {
  act(() => root.unmount());
  assets?.dispose();
  assets = undefined;
  document.body.replaceChildren();
  useAppStore.getState().resetStore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('shares one verified 7v7 request across a pending preview, arena entry and both HUD maps', async () => {
  const png = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../assets', mapPath));
  const sha256 = createHash('sha256').update(png).digest('hex');
  const bytes = png.byteLength;
  const manifest = {
    schemaVersion: 1, totalBytes: bytes, maxSingleFileBytes: bytes,
    bundles: { [bundleId]: { id: bundleId, kind: 'arena', dependencies: [], totalBytes: bytes, fileCount: 1 } },
    files: [{ path: mapPath, sha256, contentType: 'image/png', sizeBytes: bytes, bundleId, stage: 1 }],
  };
  vi.stubGlobal('Blob', NodeBlob);
  const create = vi.fn(() => 'blob:verified-map');
  vi.stubGlobal('URL', class extends URL { static createObjectURL = create; static revokeObjectURL = vi.fn(); });
  const requests: string[] = [];
  let finish!: () => void;
  const transfer = new Promise<void>(ready => { finish = ready; });
  const manager = new AssetManager({ forceMemory: true, fetchImpl: async input => {
    if (String(input).endsWith('/manifest.json')) return Response.json(manifest);
    requests.push(String(input));
    await transfer;
    return new Response(new Uint8Array(png), { headers: { 'Content-Type': 'image/png' } });
  } });
  register(manager);
  await manager.loadManifest();
  const reads = vi.spyOn(manager, 'getObjectUrl');
  await act(async () => root.render(<SoloSetupPanel />));
  expect(preview()).toBeUndefined();
  expect(requests).toEqual(['./assets/' + mapPath + '?v=' + sha256.slice(0, 8)]);
  const entry = manager.loadBundleWithDeps(bundleId, { forceManifestRefresh: false });
  await act(async () => renderHud());
  expect(reads.mock.calls).toEqual([[mapPath], [mapPath], [mapPath]]);
  expect(bigMap()).toBeUndefined();
  expect(maps).toHaveLength(0);
  await act(async () => {
    finish();
    await Promise.all([entry, ...reads.mock.results.map(result => result.value)]);
  });
  expect(bigMap()).toBe('blob:verified-map');
  expect(maps.map(image => image.src)).toEqual(['blob:verified-map']);
  await act(async () => root.render(<SoloSetupPanel />));
  expect(preview()).toBe('blob:verified-map');
  expect(create).toHaveBeenCalledTimes(1);
  expect(requests).toHaveLength(1);
});

it('drops late setup images after switching arenas, including when commands have not yet mounted', async () => {
  await act(async () => root.render(<SoloSetupPanel />));
  expect(preview()).toBeUndefined();
  let finish!: (url: string) => void;
  const delayed = new Promise<string>(resolveUrl => { finish = resolveUrl; });
  await act(async () => useAppStore.getState().registerCommands({
    getMinimapUrl: id => id === arena ? delayed : Promise.resolve('blob:' + id),
  }));
  const other = Array.from(document.querySelectorAll('button')).find(btn => btn.textContent?.includes('RMUL 2027 3V3'));
  expect(other).toBeDefined();
  await act(async () => other!.click());
  expect(preview()).toBe('blob:rmul2027_3v3');
  await act(async () => finish('blob:stale-7v7'));
  expect(preview()).toBe('blob:rmul2027_3v3');
});

it('keeps the HUD grids while loading or failing and drops URLs when the asset provider changes', async () => {
  await act(async () => renderHud());
  expect(bigMap()).toBeUndefined();
  expect(maps).toHaveLength(0);
  const install = (getMinimapUrl: () => Promise<string | null>) =>
    act(async () => useAppStore.getState().registerCommands({ getMinimapUrl }));
  await install(async () => 'blob:initial');
  expect(bigMap()).toBe('blob:initial');
  await install(async () => null);
  expect(bigMap()).toBeUndefined();
  await install(async () => { throw new Error('Minimap unavailable'); });
  expect(document.querySelector('[data-bigmap-surface]')).not.toBeNull();
  expect(bigMap()).toBeUndefined();
  expect(maps.map(image => image.src)).toEqual(['blob:initial']);
});

it('uses the packaged asset base directly on desktop without network or blob transfer', async () => {
  const fetchImpl = vi.fn<typeof fetch>();
  const assetBaseUrl = 'simmaster://app/assets';
  register(new AssetManager({ assetBaseUrl, localBundledMode: true, fetchImpl }));
  await act(async () => root.render(<SoloSetupPanel />));
  expect(preview()).toBe(assetBaseUrl + '/' + mapPath);
  await act(async () => renderHud());
  expect(bigMap()).toBe(assetBaseUrl + '/' + mapPath);
  expect(maps.map(image => image.src)).toEqual([assetBaseUrl + '/' + mapPath]);
  expect(fetchImpl).not.toHaveBeenCalled();
});
