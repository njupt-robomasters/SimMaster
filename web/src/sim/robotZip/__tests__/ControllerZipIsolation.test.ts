import { unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { supportsRobotMcu } from '@/store/types';
import { loadRobotZipPackage } from '../../RobotZipLoader';
import { buildBodyFiles, buildValidPackageFiles, utf8 } from './fixtures';

const VALID_CONTROLLER_JS = `
import { clamp } from 'shared/controllers/math.js';
export const actions = [
  { id: 'boost', label: { 'zh-CN': '冲刺', 'en-US': 'Boost' }, kind: 'momentary', defaultKey: 'KeyV', mobileIcon: 'boost' },
];
export function create() {
  return {
    step(state, input, api) {
      void clamp(input.moveForward, -1, 1);
      api.setMeta({ isFolded: false });
    },
  };
}
`;

describe('Independent ZIP layouts for local/controller.js and local/ecu.json', () => {
  it('supports pure body-only ZIP (no local/) with empty actions and no bodyZip', async () => {
    const result = await loadRobotZipPackage(zipSync(buildBodyFiles(), { level: 6 }));
    try {
      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.package?.local).toBeUndefined();
      expect(result.package?.bodyZip).toBeUndefined();
      expect(result.package?.controllerSource).toBeUndefined();
      expect(result.package?.controllerActions).toEqual([]);
    } finally {
      result.package?.dispose();
    }
  });

  it('supports controller-only ZIP (local/controller.js without local/ecu.json), strips local/ from bodyZip, and keeps MCU disabled', async () => {
    const files = {
      ...buildBodyFiles(),
      'local/controller.js': utf8(VALID_CONTROLLER_JS),
    };
    const result = await loadRobotZipPackage(zipSync(files, { level: 6 }));
    try {
      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
      const pkg = result.package!;
      expect(pkg.local).toBeUndefined();
      expect(supportsRobotMcu({
        profileId: pkg.profileId,
        displayNameKey: pkg.manifest.displayNameKey,
        chassisSummaryKey: pkg.manifest.displayNameKey,
        roles: pkg.manifest.roles,
        capabilitySlots: pkg.manifest.capabilitySlots,
        canStrafe: pkg.manifest.kinematics.canStrafe,
        canJump: pkg.manifest.kinematics.canJump,
        hasFold: false,
        hasLegs: false,
        isCustomImported: true,
        local: pkg.local,
      })).toBe(false);
      expect(pkg.controllerSource).toBe(VALID_CONTROLLER_JS);
      expect(pkg.controllerActions).toEqual([
        {
          id: 'boost',
          label: { 'zh-CN': '冲刺', 'en-US': 'Boost' },
          kind: 'momentary',
          defaultKey: 'KeyV',
          mobileIcon: 'boost',
        },
      ]);
      // bodyZip MUST exist and strip local/controller.js completely!
      expect(pkg.bodyZip).toBeDefined();
      const bodyEntries = Object.keys(unzipSync(new Uint8Array(await pkg.bodyZip!.arrayBuffer())));
      expect(bodyEntries.some((p) => p.startsWith('local/'))).toBe(false);
      expect(bodyEntries).toContain('robot.json');
    } finally {
      result.package?.dispose();
    }
  });

  it('supports both local/ecu.json and local/controller.js together while stripping all local/ from bodyZip', async () => {
    const files = {
      ...buildValidPackageFiles(),
      'local/controller.js': utf8(VALID_CONTROLLER_JS),
    };
    const result = await loadRobotZipPackage(zipSync(files, { level: 6 }));
    try {
      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
      const pkg = result.package!;
      expect(pkg.local?.boardCount).toBe(1);
      expect(pkg.controllerSource).toBe(VALID_CONTROLLER_JS);
      expect(pkg.controllerActions?.map((a) => a.id)).toEqual(['boost']);
      const bodyEntries = Object.keys(unzipSync(new Uint8Array(await pkg.bodyZip!.arrayBuffer())));
      expect(bodyEntries.some((p) => p.startsWith('local/'))).toBe(false);
    } finally {
      result.package?.dispose();
    }
  });

  it('rejects unsafe or invalid local/controller.js inside an imported ZIP', async () => {
    const files = {
      ...buildBodyFiles(),
      'local/controller.js': utf8(`export function create() { return import('node:fs'); }`),
    };
    const result = await loadRobotZipPackage(zipSync(files, { level: 6 }));
    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(
      expect.objectContaining({
        stage: 'local/controller.js',
        severity: 'error',
      }),
    );
  });
});
