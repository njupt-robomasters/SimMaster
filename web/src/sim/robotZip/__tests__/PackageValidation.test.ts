import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { loadRobotZipPackage, loadRobotZipPackageSync } from '../../RobotZipLoader';
import { buildValidPackageFiles } from './fixtures';

const encode = (text: string) => new TextEncoder().encode(text);

describe('robot package validation stages', () => {
  it('retains diagnostics from independent stages and publishes no URLs or digests on failure', async () => {
    const manifest = readFileSync(resolve(__dirname, '../../../../../assets/robots/wheel_leg/robot.json'));
    const archive = zipSync({
      '未完成 战车/robot.json': manifest,
      '未完成 战车/physics/mujoco.xml': encode('<mujoco><asset><mesh file="../other.stl"/></asset></mujoco>'),
      '未完成 战车/model/robot.glb': new Uint8Array(),
      '未完成 战车/model/materials.json': encode('[]'),
      '未完成 战车/local/ecu.json': encode('{"schemaVersion":2,"boards":[]}'),
    }, { level: 6 });
    const createUrl = vi.spyOn(URL, 'createObjectURL');
    try {
      const result = await loadRobotZipPackage(archive);
      expect(result.valid).toBe(false);
      expect(result.package).toBeUndefined();
      expect(result.fileHashes.size).toBe(0);
      expect(createUrl).not.toHaveBeenCalled();
      expect(result.warnings.map(issue => issue.stage)).toEqual(['archive']);
      expect(result.errors.some(issue => issue.message.includes('Unsafe mesh path'))).toBe(true);
      expect([...new Set(result.errors.map(issue => issue.stage))]).toEqual([
        'physicsPath', 'model/robot.glb', 'materialsPath', 'local/ecu.json',
      ]);
    } finally {
      createUrl.mockRestore();
    }
  });

  it('checks board IDs without case distinctions and separates missing firmware from invalid mount links', () => {
    const files = buildValidPackageFiles();
    files['local/ecu.json'] = encode(JSON.stringify({
      schemaVersion: 2,
      boards: [
        { boardId: 'X', type: 'A', clockMHz: 168, mountLink: 'base_link', firmwarePath: 'local/firmware/main.elf' },
        { boardId: 'x', type: 'B', clockMHz: 168, mountLink: 'missing', firmwarePath: 'local/firmware/absent.elf' },
      ],
    }));
    const { valid, errors, warnings } = loadRobotZipPackageSync(zipSync(files));
    expect(valid).toBe(false);
    expect(errors.map(issue => issue.message)).toEqual([
      "Invalid or duplicate boardId 'x'.", "Invalid mountLink 'missing' in ecu.json.",
      "Referenced firmware file 'local/firmware/absent.elf' not bundled inside zip.",
    ]);
    expect(warnings).toEqual([]);
  });
});
