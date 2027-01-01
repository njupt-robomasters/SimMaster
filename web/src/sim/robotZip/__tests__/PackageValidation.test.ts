import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { loadRobotZipPackage, type RobotZipValidationIssue } from '../../RobotZipLoader';
import { readRobotEcu } from '../manifest';

const encode = (text: string) => new TextEncoder().encode(text);

describe('robot package validation stages', () => {
  it('retains diagnostics from independent stages and publishes no URLs or digests on failure', async () => {
    const manifest = readFileSync(resolve(__dirname, '../../../../../assets/robots/wheel_leg/robot.json'));
    const archive = zipSync({
      '未完成 战车/robot.json': manifest,
      '未完成 战车/physics/mujoco.xml': encode('<mujoco><asset><mesh file="../other.stl"/></asset></mujoco>'),
      '未完成 战车/model/robot.glb': new Uint8Array(),
      '未完成 战车/model/materials.json': encode('[]'),
      '未完成 战车/ecu.json': encode('{"schemaVersion":2,"boards":[]}'),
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
        'physicsPath', 'model/robot.glb', 'materialsPath', 'ecu.json',
      ]);
    } finally {
      createUrl.mockRestore();
    }
  });

  it('checks board IDs without case distinctions and separates missing firmware from invalid mount links', () => {
    const errors: RobotZipValidationIssue[] = [];
    const warnings: RobotZipValidationIssue[] = [];
    const files = new Map([
      ['ecu.json', encode(JSON.stringify({
        schemaVersion: 2,
        boards: [
          { boardId: 'X', mountLink: 'base_link', firmwarePath: 'present.elf' },
          { boardId: 'x', mountLink: 'missing', firmwarePath: 'absent.elf' },
        ],
      }))],
      ['present.elf', new Uint8Array(1)],
    ]);
    readRobotEcu(files, new Set(['base_link']), errors, warnings);
    expect(errors.map(issue => issue.message)).toEqual([
      "Invalid or duplicate boardId 'x'.", "Invalid mountLink 'missing' in ecu.json.",
    ]);
    expect(warnings.map(issue => issue.message)).toEqual([
      "Referenced firmware file 'absent.elf' not bundled inside zip.",
    ]);
  });
});
