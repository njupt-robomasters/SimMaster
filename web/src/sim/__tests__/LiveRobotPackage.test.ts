import { describe, expect, it, vi } from 'vitest';
import { RobotManifestRegistry, WebLocalSession, type LoadedRobotZipPackage } from '../index';

function packageForSeat(version: number): LoadedRobotZipPackage {
  const manifest = new RobotManifestRegistry().getSync('wheel_leg');
  return {
    profileId: manifest.profileId,
    manifest: { ...manifest, displayNameKey: 'robot.version.' + version },
    materialsJson: {}, robotXml: '<mujoco/>', visualBytes: new Uint8Array([version]),
    collisionMeshes: [{ relativePath: 'base.stl', bytes: new Uint8Array([version]) }],
    visualBlobUrl: 'blob:visual-' + version, materialsBlobUrl: 'blob:materials-' + version,
    physicsBlobUrl: 'blob:physics-' + version, meshBlobUrls: {}, warnings: [], dispose: vi.fn(),
  };
}

describe('Live MCU seat package installation', () => {
  it.each([false, true])('rolls back the old manifest and geometry on activation failure (imported=%s)', async imported => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    const original = packageForSeat(1);
    const updated = packageForSeat(2);
    const manifest = imported ? original.manifest : new RobotManifestRegistry().getSync('wheel_leg');
    try {
      if (imported) session.registerCustomRobotPackage(original);
      await session.startArena('lab_flat', 'none', 'wheel_leg', 3);
      session.setControlSource('mcu');
      const physics = session.getPhysicsBridge();
      const load = vi.spyOn(physics, 'loadArena').mockImplementationOnce(() => {
        throw new Error('activation failed');
      });
      await expect(session.replaceLiveRobotPackage(updated, 1)).rejects.toThrow('activation failed');
      expect(original.dispose).not.toHaveBeenCalled();
      expect(physics.matchesLoadedScene('lab_flat', manifest, imported ? original : undefined)).toBe(true);
      await session.setLocalPlayerSeat(3, 'wheel_leg', 1);
      expect(load).toHaveBeenCalledOnce();
      await session.replaceLiveRobotPackage(updated, 1);
      expect(physics.matchesLoadedScene('lab_flat', updated.manifest, updated)).toBe(true);
      expect(original.dispose).toHaveBeenCalledTimes(imported ? 1 : 0);
      expect(updated.dispose).not.toHaveBeenCalled();
    } finally {
      session.dispose();
    }
    expect(updated.dispose).toHaveBeenCalledOnce();
  });
});
