import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { unzipSync, zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { isRobotBodyPath, isRobotLocalPath, isRobotProfileId, MAX_ASSET_BYTES } from '@/contracts/RobotAssetPaths';
import { readEcuManifest } from '../../ecuManifest';
import { listBuiltinRobotManifests, RobotManifestRegistry } from '../../RobotManifestRegistry';
import { loadRobotZipPackage, loadRobotZipPackageSync } from '../../RobotZipLoader';
import { defaultSeatProfile, readSeatVehicles } from '../../seatVehicles';
import type { RobotManifest } from '../../types';
import { buildBodyFiles, buildValidPackageFiles, utf8 } from './fixtures';

const root = resolve(__dirname, '../../../../../assets/robots');
const decode = <T>(bytes: Uint8Array): T => JSON.parse(new TextDecoder().decode(bytes));
const encode = (value: unknown) => utf8(JSON.stringify(value));

describe('body registry and local-only configuration', () => {
  it('uses the published robot.json files directly and preserves role, joint and mount data without an ECU', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    try {
      const bodies = listBuiltinRobotManifests();
      const registry = new RobotManifestRegistry();
      expect(registry.listProfileIds()).toEqual(bodies.map(b => b.profileId));
      expect(defaultSeatProfile(3)).toBe('wheel_leg');
      expect(defaultSeatProfile(107)).toBe('tunnel_sentry');
      for (const body of bodies) {
        const published = JSON.parse(readFileSync(resolve(root, body.profileId, 'robot.json'), 'utf8'));
        expect(body).toEqual(published);
        expect(body).not.toHaveProperty('firmwareControls');
        expect(body.launcher).toEqual({ wheelRadiusM: expect.any(Number), shotsPerRev: expect.any(Number) });
        const manifest = await registry.resolve(body.profileId);
        expect(manifest).toEqual(body);
        expect(manifest.syncJoints).not.toBe(body.syncJoints);
        expect(manifest.mounts.industrialCameras?.length).toBeGreaterThan(0);
        expect(manifest.mounts.lidars?.length).toBeGreaterThan(0);
      }
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps asset paths and ECU data out of seat profiles, including persisted values and fetched manifests', async () => {
    expect(readSeatVehicles({ 3: ' custom_1 ', 4: 'local/firmware/main.elf', 7: 'local/ecu.json', 103: 'x'.repeat(65) }))
      .toEqual({ 3: 'custom_1' });
    expect(isRobotProfileId('A-'.repeat(32))).toBe(true);
    const registry = new RobotManifestRegistry();
    const manifest = decode<RobotManifest>(buildBodyFiles()['robot.json']);
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ ...manifest, boards: [] }))
      .mockResolvedValueOnce(Response.json({ ...manifest, profileId: 'other' }))
      .mockResolvedValueOnce(Response.json(manifest));
    vi.stubGlobal('fetch', fetch);
    try {
      await expect(registry.resolve('local/ecu.json')).rejects.toThrow(/profileId/);
      expect(fetch).not.toHaveBeenCalled();
      await expect(registry.resolve(manifest.profileId)).rejects.toThrow(/boards/);
      await expect(registry.resolve(manifest.profileId)).rejects.toThrow(/profileId/);
      expect(registry.has(manifest.profileId)).toBe(false);
      await expect(registry.resolve(manifest.profileId)).resolves.toEqual(manifest);
      expect(fetch.mock.calls.every(([url]) => url === './assets/robots/custom_omni/robot.json')).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('exports a stable body ZIP independent of wrapper, ECU, firmware and sensor configuration', async () => {
    const a = buildValidPackageFiles();
    a['local/sensors/radar.json'] = encode({ calibration: 'local-A' });
    a['local/drivers/motor.js'] = utf8('export const parameters = { id: 3 };');
    const b = buildValidPackageFiles();
    b['local/firmware/main.elf'] = new Uint8Array(readFileSync(resolve(root, 'wheel_leg/local/firmware/chassis.elf')));
    b['local/sensors/radar.json'] = encode({ calibration: 'local-B' });
    const wrapped = Object.fromEntries(Object.entries(b).reverse().map(([name, bytes]) => ['战车 B/' + name, bytes]));
    const first = await loadRobotZipPackage(zipSync(a));
    const second = await loadRobotZipPackage(zipSync(wrapped));
    try {
      expect(first.errors).toEqual([]);
      expect(second.errors).toEqual([]);
      expect(first.package?.local?.boardCount).toBe(1);
      expect(first.package).not.toHaveProperty('ecuJson');
      const fw = 'local/firmware/main.elf';
      expect(first.fileHashes.get(fw)).not.toEqual(second.fileHashes.get(fw));
      const bytes = new Uint8Array(await first.package!.bodyZip!.arrayBuffer());
      expect(bytes).toEqual(new Uint8Array(await second.package!.bodyZip!.arrayBuffer()));
      expect([...bytes.slice(0, 4)]).toEqual([0x50, 0x4b, 3, 4]);
      expect(new DataView(bytes.buffer).getUint16(8, true)).toBe(8);
      expect(unzipSync(bytes)).toEqual(buildBodyFiles());
      const bare = await loadRobotZipPackage(bytes);
      try {
        expect(bare.errors).toEqual([]);
        expect(bare.warnings).toEqual([]);
        expect(bare.package).not.toHaveProperty('local');
        expect(bare.package).not.toHaveProperty('bodyZip');
        expect(bare.package?.manifest).toEqual(first.package?.manifest);
        expect(bare.package?.robotXml).toEqual(first.package?.robotXml);
        expect(bare.fileHashes).toEqual(new Map([...first.fileHashes].filter(([name]) => !name.startsWith('local/'))));
      } finally {
        bare.package?.dispose();
      }
    } finally {
      first.package?.dispose();
      second.package?.dispose();
    }
  });

  it('checks the two MCU inputs against real five-bar transmissions', () => {
    const manifest = listBuiltinRobotManifests().find(body => body.transmissions)!;
    const ecu = JSON.parse(readFileSync(resolve(root, manifest.profileId, 'local/ecu.json'), 'utf8'));
    expect(readEcuManifest(ecu, { manifest }).boardCount).toBe(ecu.boards.length);
    const invalid = structuredClone(ecu);
    invalid.boards[0].clockMHz = 0;
    expect(() => readEcuManifest(invalid, { manifest })).toThrow(/clockMHz/);
    invalid.boards[0].clockMHz = 168;
    invalid.actuators[0].driver = 'local/drivers/../motor.js';
    expect(() => readEcuManifest(invalid, { manifest })).toThrow(/drivers/);
    const unbound = structuredClone(ecu);
    unbound.actuators = unbound.actuators.filter((a: { transmissionInput: string }) => a.transmissionInput !== 'A');
    expect(() => readEcuManifest(unbound, { manifest })).toThrow(/inputs for transmission/);
    const duplicate = structuredClone(ecu);
    duplicate.actuators.push(duplicate.actuators[0]);
    expect(() => readEcuManifest(duplicate, { manifest })).toThrow(/duplicate actuator/);
    const stale = structuredClone(ecu);
    stale.transmissions = [];
    expect(() => readEcuManifest(stale, { manifest })).toThrow(/Unknown transmission/);
    for (const patch of [{ name: 'unknown' }, { joints: ['not_a_joint'] }, { inputs: ['A', 'A'] }, { mirror: 0 }]) {
      const altered = structuredClone(ecu);
      Object.assign(altered.transmissions[0], patch);
      expect(() => readEcuManifest(altered, { manifest })).toThrow(/transmission/i);
    }
  });
});

describe('incomplete or misplaced robot assets', () => {
  it('accepts Chinese names with spaces on the ZIP and its wrapper while keeping native member limits', async () => {
    const files = buildBodyFiles('演示 车体/');
    const zip = new File([new Uint8Array(zipSync(files, { level: 6 }))], '自定义 战车.zip');
    const result = await loadRobotZipPackage(zip);
    try {
      expect(result.errors).toEqual([]);
      expect(result.package?.profileId).toBe('custom_omni');
      expect([...result.fileHashes.keys()].every(isRobotBodyPath)).toBe(true);
    } finally {
      result.package?.dispose();
    }
    const part = 'x'.repeat(128);
    expect(isRobotBodyPath(part + '/body.json')).toBe(true);
    expect(isRobotBodyPath(part + 'x/body.json')).toBe(false);
    expect(isRobotBodyPath(part + '/' + 'y'.repeat(125) + '/a.glb')).toBe(true);
    expect(isRobotBodyPath(part + '/' + 'y'.repeat(126) + '/a.glb')).toBe(false);
    expect(isRobotLocalPath('local/sensors/scan.json')).toBe(true);
    expect(isRobotLocalPath('local/sensors/雷达.json')).toBe(false);
  });

  it('refuses a member above the native 25 MiB limit before publishing any body data', async () => {
    const oversized = { ...buildBodyFiles(), 'model/extra.bin': new Uint8Array(MAX_ASSET_BYTES + 1) };
    const result = await loadRobotZipPackage(zipSync(oversized, { level: 6 }));
    expect(result.errors[0]).toMatchObject({ stage: 'archive', message: expect.stringContaining('25 MiB') });
    expect(result.package).toBeUndefined();
    expect(result.fileHashes.size).toBe(0);
  });

  it.each([
    'ecu.json', 'motors.json', 'supercaps.json', 'firmware/README', 'custom.board.json', 'private.ELF',
    'model/ecu.json', 'Local/board.json', 'local/bad.elf', 'local/firmware/not-firmware.txt', 'Model/robot.glb',
    'model/底盘.glb', 'model/wheel link.glb', 'model/part?.json', 'model/part#2.json', 'model/wheel%20link.glb',
    'model/COM1.stl', 'model/aux.bin', 'model/part.unknown', 'nested/robot.json', 'imports/custom.json',
  ])('rejects ambiguous or misplaced entry %s', path => {
    const files = buildBodyFiles();
    files[path] = utf8('reserved');
    expect(loadRobotZipPackageSync(zipSync(files)).errors[0]?.stage).toBe('archive');
  });

  it.each(['visualPath', 'materialsPath', 'physicsPath'] as const)('forbids local/ as the source of %s', key => {
    const files = buildBodyFiles();
    const body = decode<RobotManifest>(files['robot.json']);
    body[key] = 'local/' + body[key];
    files['robot.json'] = encode(body);
    expect(loadRobotZipPackageSync(zipSync(files)).errors[0]).toMatchObject({ stage: 'robot.json', message: 'invalid ' + key });
  });

  it('does not resolve collision geometry from a local extension', () => {
    const files = buildValidPackageFiles();
    const manifest = decode<RobotManifest>(files['robot.json']);
    files['robot.json'] = encode({ ...manifest, physicsPath: 'robot.xml' });
    const xml = new TextDecoder().decode(files[manifest.physicsPath]);
    files['robot.xml'] = utf8(xml.replace('collision/base.stl', 'local/collision/base.stl'));
    files['local/collision/base.stl'] = files['physics/collision/base.stl'];
    expect(loadRobotZipPackageSync(zipSync(files)).errors).toContainEqual(expect.objectContaining({
      stage: 'physicsPath', message: expect.stringContaining('local/collision/base.stl'),
    }));
  });

  it('requires a complete valid ECU when a local extension is supplied', () => {
    const files = buildValidPackageFiles();
    const firmware = files['local/firmware/main.elf'];
    const ecu = decode<{ boards: Array<{ firmwarePath: string }> }>(files['local/ecu.json']);
    const errors = () => loadRobotZipPackageSync(zipSync(files)).errors.map(issue => issue.message).join(' ');
    delete files['local/ecu.json'];
    expect(errors()).toContain('Missing local/ecu.json');
    files['local/ecu.json'] = encode({ schemaVersion: 2, boards: [null] });
    expect(errors()).toContain('Invalid board');
    files['local/ecu.json'] = encode({ ...ecu, schemaVersion: 1 });
    expect(errors()).toContain('schemaVersion 2');
    files['local/ecu.json'] = encode(ecu);
    files['local/firmware/main.elf'] = firmware.slice(0, 52);
    expect(errors()).toContain('ELF32');
    files['local/firmware/main.elf'] = firmware;
    files['local/firmware/unlisted.elf'] = firmware;
    expect(errors()).toContain('Undeclared firmware');
    delete files['local/firmware/unlisted.elf'];
    for (const path of ['model/robot.glb', 'firmware/main.elf', 'local/firmware/板.elf', 'local/firmware/' + 'a'.repeat(125) + '.elf']) {
      ecu.boards[0].firmwarePath = path;
      files['local/ecu.json'] = encode(ecu);
      expect(errors()).toContain('firmwarePath');
    }
  });
});
