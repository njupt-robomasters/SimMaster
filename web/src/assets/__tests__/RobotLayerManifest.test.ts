import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { AssetManifest } from '@/contracts';
import { AssetManager } from '../AssetManager';
import { indexManifest, robotLocalAssets } from '../manifestIndex';

const manifest = (): AssetManifest =>
  JSON.parse(readFileSync(resolve(__dirname, '../../../../assets/manifest.json'), 'utf8'));

it('accepts a complete body catalog without any optional bundles or extensions', async () => {
  const full = manifest();
  const direct = manifest();
  direct.files = direct.files.filter(file => direct.bundles[file.bundleId].kind !== 'robot-local');
  direct.totalBytes = direct.files.reduce((n, file) => n + file.sizeBytes, 0);
  for (const [id, bundle] of Object.entries(direct.bundles)) {
    if (bundle.kind === 'robot-local') delete direct.bundles[id];
  }
  const source = vi.fn(async () => Response.json(full)).mockImplementationOnce(async () => Response.json(direct));
  const assets = new AssetManager({ forceMemory: true, fetchImpl: source });
  try {
    const before = await assets.loadManifest();
    const listener = vi.fn();
    const stop = assets.onManifest(listener);
    expect(listener).toHaveBeenCalledOnce();
    expect(robotLocalAssets(before, 'wheel_leg')).toBeUndefined();
    const body = assets.resolveBundleDependencies('robot_wheel_leg');
    expect(body).toEqual(['core', 'robot_wheel_leg']);
    await assets.loadManifest(false);
    expect(listener).toHaveBeenCalledOnce();
    const after = await assets.loadManifest();
    expect(listener).toHaveBeenLastCalledWith(after);
    const local = robotLocalAssets(after, 'wheel_leg')!;
    expect(assets.resolveBundleDependencies(local.ecu.bundleId)).toEqual([...body, local.ecu.bundleId]);
    expect(source).toHaveBeenCalledTimes(2);
    stop();
    await assets.loadManifest();
    expect(listener).toHaveBeenCalledTimes(2);
  } finally {
    assets.dispose();
  }
});

it('checks a bundled ECU against the active catalog and the declared digest', async () => {
  const directory = manifest();
  const { ecu } = robotLocalAssets(directory, 'wheel_leg')!;
  const source = vi.fn(async () => new Response(new Uint8Array(ecu.sizeBytes)))
    .mockImplementationOnce(async () => Response.json(directory));
  const assets = new AssetManager({ forceMemory: true, localBundledMode: true, fetchImpl: source });
  try {
    await assets.loadManifest();
    const signal = new AbortController().signal;
    await expect(assets.getEngineBlob([{ ...ecu, sha256: '0'.repeat(64) }], signal)).rejects.toThrow('Asset manifest changed');
    expect(source).toHaveBeenCalledOnce();
    await expect(assets.getEngineBlob([ecu], signal)).rejects.toThrow('SHA-256 mismatch');
    expect(source).toHaveBeenCalledTimes(2);
  } finally {
    assets.dispose();
  }
});

it('rejects reverse dependencies, mixed owners, misplaced firmware and a missing ECU', () => {
  const bad = manifest();
  bad.bundles.robot_wheel_leg.dependencies.push('robot-local:tunnel_sentry');
  expect(() => indexManifest(bad)).toThrow('Unexpected dependency on local robot assets');
  const mixed = manifest();
  const ecu = robotLocalAssets(mixed, 'tunnel_sentry')!.ecu;
  ecu.path = 'robots/tunnel_sentry/local/config.json';
  expect(() => indexManifest(mixed)).toThrow('Invalid local robot bundle');
  const foreign = manifest();
  foreign.files.find(file => file.path.endsWith('/firmware/gimbal.elf'))!.path =
    'robots/tunnel_sentry/local/firmware/gimbal.elf';
  expect(() => indexManifest(foreign)).toThrow('Invalid local robot bundle');
  for (const path of ['ecu.json', 'firmware/link.elf', 'model/module.elf', 'local/config.json']) {
    const flat = manifest();
    flat.files.find(file => file.path === 'robots/wheel_leg/model/materials.json')!.path = 'robots/wheel_leg/' + path;
    expect(() => indexManifest(flat)).toThrow('Local robot assets in shared bundle');
  }
});
