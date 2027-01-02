import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AssetManifest, EngineAssetPlan, EngineAssetTransport } from '@/contracts';
import { AssetManager } from '../AssetManager';
import { syncEngineAssets, type EngineAssetSelection } from '../EngineAssetSync';

const root = resolve(__dirname, '../../../../assets');
const signal = new AbortController().signal;

async function scene(catalog?: AssetManifest) {
  const origin = vi.fn(async (url: RequestInfo | URL) => {
    const path = String(url).split('?')[0].replace('./assets/', '');
    if (catalog && path === 'manifest.json') return Response.json(catalog);
    return new Response(new Uint8Array(readFileSync(resolve(root, path))));
  });
  const assets = new AssetManager({ forceMemory: true, fetchImpl: origin });
  const manifest = await assets.loadManifest();
  const selection = {
    official: { manifest, bundles: ['arena_lab_flat', 'robot_wheel_leg'], profiles: new Set(['wheel_leg']) },
    archives: new Map<string, Blob>(),
  };
  origin.mockClear();
  return { assets, selection, origin };
}

/** Mirror the wire contract without trusting the client's digest or logical paths. */
function engine(local = false) {
  const blobs = new Map<string, Blob>();
  let active = '';
  const transport = {
    planAssets: vi.fn(async (plan: EngineAssetPlan) => ({
      missing: [...new Set(plan.files.map(f => f.sha256))].filter(hash => !blobs.has(hash)),
      local, ready: active === JSON.stringify(plan),
    })),
    putAsset: vi.fn(async (hash: string, blob: Blob) => {
      const actual = createHash('sha256').update(new Uint8Array(await blob.arrayBuffer())).digest('hex');
      expect(actual).toBe(hash);
      blobs.set(hash, blob);
    }),
    commitAssets: vi.fn(async (plan: EngineAssetPlan) => {
      for (const file of plan.files) expect(blobs.get(file.sha256)?.size).toBe(file.size);
      active = JSON.stringify(plan);
    }),
  } satisfies EngineAssetTransport;
  return { blobs, transport };
}

describe('Engine asset publication', () => {
  it('projects a direct-drive scene without ECU or ELF files and keeps the original catalog', async () => {
    const { assets, selection, origin } = await scene();
    const { blobs, transport } = engine();
    selection.official.bundles.push('venue_none');
    const original = JSON.stringify(selection.official.manifest);
    const sync = () => syncEngineAssets(assets, transport, selection, signal);
    expect(await sync()).toBe(true);
    const [{ files }] = transport.planAssets.mock.calls[0];
    expect(transport.commitAssets.mock.calls[0][0].files).toEqual(files);
    const paths = files.map(file => file.path);
    expect(paths).toEqual(expect.arrayContaining([
      'manifest.json', 'arenas/lab_flat/field.glb', 'arenas/lab_flat/physics/mujoco.xml',
      'arenas/shared/concrete-mr.webp', 'robots/shared/armor-matrix.png', 'robots/shared/armor-module.glb',
      'robots/shared/rear-led.glb', 'robots/wheel_leg/robot.json',
      'robots/wheel_leg/model/materials.json', 'robots/wheel_leg/model/robot.glb',
      'robots/wheel_leg/physics/mujoco.xml',
    ]));
    expect(paths.some(path => path.includes('/local/'))).toBe(false);
    expect(paths.some(path => path.endsWith('.js'))).toBe(false);
    expect(transport.planAssets.mock.calls[0][0].localRobotIds).toBeUndefined();
    expect(origin.mock.calls.some(([url]) => String(url).includes('/local/'))).toBe(false);
    expect(paths.some(path => /^(audio|i18n|images\/ui|arenas\/rmuc2027_7v7|robots\/tunnel_sentry)\//.test(path))).toBe(false);
    expect(await blobs.get(files.find(f => f.path === 'manifest.json')!.sha256)!.text()).toBe(original);
    expect(transport.putAsset).toHaveBeenCalledTimes(new Set(files.map(file => file.sha256)).size);
    expect(paths.filter(path => path.startsWith('environments/'))).toEqual([
      'environments/shenzhen_bay_sports_center_gymnasium/env.hdr',
    ]);
    origin.mockClear();
    transport.putAsset.mockClear();
    expect(await sync()).toBe(false);
    expect(transport.commitAssets).toHaveBeenCalledTimes(1);
    expect(transport.putAsset).not.toHaveBeenCalled();
    expect(origin).not.toHaveBeenCalled();

    const restart = engine();
    for (const [hash, blob] of blobs) restart.blobs.set(hash, blob);
    expect(await syncEngineAssets(assets, restart.transport, selection, signal)).toBe(true);
    expect(restart.transport.putAsset).not.toHaveBeenCalled();
    expect(restart.transport.commitAssets).toHaveBeenCalledOnce();
    assets.dispose();
  });

  it('limits both the plan and verified uploads to the MCU driver even with another occupied robot', async () => {
    const { assets, selection, origin } = await scene();
    selection.official.profiles.add('tunnel_sentry');
    selection.official.bundles.push('robot_tunnel_sentry', 'robot-local:tunnel_sentry');
    const { transport } = engine();
    await syncEngineAssets(assets, transport, { ...selection, localProfileId: 'wheel_leg' }, signal);
    const [plan] = transport.planAssets.mock.calls[0];
    expect(transport.commitAssets.mock.calls[0][0]).toEqual(plan);
    expect(plan.localRobotIds).toEqual(['wheel_leg']);
    expect(plan.files.map(file => file.path)).toEqual(expect.arrayContaining([
      'robots/tunnel_sentry/robot.json', 'robots/wheel_leg/local/ecu.json',
      'robots/wheel_leg/local/firmware/gimbal.elf', 'robots/wheel_leg/local/firmware/chassis.elf',
      'robots/shared/drivers/birdfly_supercap.js', 'robots/shared/drivers/five_bar.js',
    ]));
    expect(plan.files.some(file => file.path.startsWith('robots/tunnel_sentry/local/'))).toBe(false);
    expect(plan.files.some(file => file.path.includes('/controllers/') || file.path.endsWith('/controller.js'))).toBe(false);
    expect(origin.mock.calls.some(([url]) => String(url).includes('/tunnel_sentry/local/'))).toBe(false);
    await expect(syncEngineAssets(assets, transport, { ...selection, localProfileId: 'missing' }, signal))
      .rejects.toThrow('Missing local robot bundle');
    expect(transport.planAssets).toHaveBeenCalledOnce();
    assets.dispose();
  });

  it.each(['lab_flat', 'rmul2027_1v1', 'rmul2027_3v3', 'rmuc2027_7v7'])(
    'retains the native HDR without venue geometry on %s', async arena => {
      const { assets, selection } = await scene();
      selection.official.bundles[0] = 'arena_' + arena;
      const { transport } = engine();
      transport.planAssets.mockResolvedValue({ local: false, ready: true, missing: [] });
      await syncEngineAssets(assets, transport, selection, signal);
      const paths = transport.planAssets.mock.calls[0][0].files.map(f => f.path);
      expect(paths.filter(path => path.endsWith('.hdr'))).toEqual(['environments/shenzhen_bay_sports_center_gymnasium/env.hdr']);
      expect(paths).not.toContain('environments/shenzhen_bay_sports_center_gymnasium/stadium.glb');
      assets.dispose();
    },
  );

  it.each([true, false])('rejects an obsolete manifest while waiting for a plan (ready=%s)', async ready => {
    const { assets, selection } = await scene();
    const { transport } = engine();
    transport.planAssets.mockImplementation(async () => {
      await assets.loadManifest(true);
      return { local: false, ready, missing: [] };
    });
    await expect(syncEngineAssets(assets, transport, selection, signal)).rejects.toThrow('Asset manifest changed');
    expect(transport.putAsset).not.toHaveBeenCalled();
    expect(transport.commitAssets).not.toHaveBeenCalled();
    assets.dispose();
  });

  it('uses verified cached aliases offline and only reads the missing digest', async () => {
    const catalog = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8')) as AssetManifest;
    const original = catalog.files.find(f => f.path === 'arenas/shared/concrete-mr.webp')!;
    const alias = { ...original, path: 'arenas/shared/alias.webp' };
    catalog.files.unshift(alias);
    catalog.bundles[alias.bundleId].fileCount++;
    catalog.bundles[alias.bundleId].totalBytes += alias.sizeBytes;
    catalog.totalBytes += alias.sizeBytes;
    const { assets, selection, origin } = await scene(catalog);
    await assets.getBlob(original.path);
    origin.mockClear().mockRejectedValue(new Error('offline'));
    const { transport } = engine();
    const digest = original.sha256;
    transport.planAssets.mockResolvedValue({ local: false, ready: false, missing: [digest, digest] });
    transport.commitAssets.mockResolvedValue(undefined);
    const read = vi.spyOn(assets, 'getEngineBlob');
    await syncEngineAssets(assets, transport, selection, signal);
    expect(transport.putAsset).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0][0]).toEqual([alias, original]);
    expect(origin).not.toHaveBeenCalled();
    assets.dispose();
  });

  it('uploads the original archive to a local install and can clear its overlay without official bytes', async () => {
    const assets = new AssetManager({ forceMemory: true });
    const { blobs, transport } = engine(true);
    const archive = new Blob(['PK\u0003\u0004original'], { type: 'application/zip' });
    const selection = { official: null, archives: new Map([['demo', archive]]) };
    expect(await syncEngineAssets(assets, transport, selection, signal)).toBe(true);
    expect(transport.planAssets.mock.calls[0][0].files).toEqual([
      { path: 'imports/demo.zip', size: archive.size, sha256: [...blobs.keys()][0] },
    ]);
    expect(transport.putAsset.mock.calls[0][1]).toBe(archive);
    selection.archives.clear();
    expect(await syncEngineAssets(assets, transport, selection, signal)).toBe(true);
    expect(transport.commitAssets.mock.calls[1][0]).toEqual({ files: [] });
    expect(transport.putAsset).toHaveBeenCalledOnce();
    assets.dispose();
  });

  it('excludes an overridden profile and refuses an unknown digest without reading or sending files', async () => {
    const { assets, selection, origin } = await scene();
    selection.archives.set('wheel_leg', new Blob(['replacement']));
    const { transport } = engine();
    transport.planAssets.mockResolvedValue({ local: false, ready: false, missing: ['../unknown'] });
    await expect(syncEngineAssets(assets, transport, selection, signal)).rejects.toThrow('Invalid engine asset plan');
    const paths = transport.planAssets.mock.calls[0][0].files.map(f => f.path);
    expect(paths).toContain('imports/wheel_leg.zip');
    expect(paths.some(path => path.startsWith('robots/wheel_leg/'))).toBe(false);
    expect(origin).not.toHaveBeenCalled();
    expect(transport.putAsset).not.toHaveBeenCalled();
    expect(transport.commitAssets).not.toHaveBeenCalled();
    assets.dispose();
  });

  it('rejects corrupt cold bytes and never commits an incomplete plan', async () => {
    const { assets, selection, origin } = await scene();
    origin.mockImplementation(async () => new Response(new Uint8Array([42])));
    const { transport } = engine();
    const digest = selection.official.manifest.files.find(f => f.path === 'robots/wheel_leg/robot.json')!.sha256;
    transport.planAssets.mockResolvedValue({ local: false, ready: false, missing: [digest] });
    await expect(syncEngineAssets(assets, transport, selection, signal)).rejects.toThrow('Size mismatch');
    expect(transport.putAsset).not.toHaveBeenCalled();
    expect(transport.commitAssets).not.toHaveBeenCalled();
    assets.dispose();
  });

  it('aborts sibling uploads on rejection and leaves the old view active', async () => {
    const assets = new AssetManager({ forceMemory: true });
    const selection: EngineAssetSelection = {
      official: null,
      archives: new Map(['a', 'b', 'c', 'd'].map(id => [id, new Blob([id])])),
    };
    const { transport } = engine(true);
    let started = 0, aborted = 0;
    const failing: EngineAssetTransport = {
      ...transport,
      putAsset: async (_hash, _blob, signal) => {
        if (++started === 2) throw new Error('Rejected');
        await new Promise<void>(resolve => signal.addEventListener('abort', () => { aborted++; resolve(); }, { once: true }));
      },
    };
    await expect(syncEngineAssets(assets, failing, selection, signal)).rejects.toThrow('Rejected');
    expect(started).toBe(3);
    expect(aborted).toBe(2);
    expect(transport.commitAssets).not.toHaveBeenCalled();
    assets.dispose();
  });
});
