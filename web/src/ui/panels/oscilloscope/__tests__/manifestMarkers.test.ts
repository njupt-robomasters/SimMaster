import { describe, expect, it } from 'vitest';
import { RobotManifestRegistry } from '@/sim/RobotManifestRegistry';
import { buildManifestMarkers } from '@/sim/diagnostics/manifestMarkers';
import { resolveMarkerWorldPose } from '@/sim/diagnostics/markerPose';

describe('manifest marker geometry', () => {
  it('groups markers by function and names duplicate armor sides without mutating the source', () => {
    const manifest = structuredClone(new RobotManifestRegistry().getSync('wheel_leg'));
    manifest.mounts.armor = [0, 1].map(id => ({
      id, side: 'front', parentLink: 'base_link', localPosMj: [0.3, 0, 0.1],
      outwardNormalMj: [0, 2, 0],
    }));
    const before = structuredClone(manifest);
    const markers = buildManifestMarkers(manifest);
    expect(manifest).toEqual(before);
    expect([...new Set(markers.map(item => item.category))]).toEqual(['referee', 'actuators', 'electronics']);
    expect(markers.filter(item => item.shape === 'armor').map(item => item.label))
      .toEqual(['前装甲板 #0', '前装甲板 #1']);
    expect(markers[0]).toMatchObject({ normalLocal: [0, 1, 0], localRpyDeg: [0, 0, 90] });
  });

  it('applies the folding height to pitch-mounted sensors while keeping the base fixed', () => {
    const manifest = new RobotManifestRegistry().getSync('tunnel_sentry');
    const fold = manifest.kinematics.fold!;
    const markers = buildManifestMarkers(manifest);
    const pitch = markers.find(item => item.id === 'sensor_fpv')!;
    const base = markers.find(item => item.id === 'referee_rfid')!;
    const poseAt = (marker: typeof pitch, pitchJoint: number) => resolveMarkerWorldPose(marker, manifest, {
      position: [2, 3, 0.4], yawRad: 0, gimbalYawRad: Math.PI / 2, gimbalPitchRad: 0,
      joints: { [fold.pitchJoint]: pitchJoint },
    });
    const standing = poseAt(pitch, fold.pitchStandingRad);
    const folded = poseAt(pitch, fold.pitchFoldRad);
    expect(standing.worldPos.z - folded.worldPos.z).toBeCloseTo(fold.standingHeightM - fold.foldedHeightM);
    expect(folded.worldPos.x).toBeCloseTo(standing.worldPos.x);
    expect(folded.worldPos.y).toBeCloseTo(standing.worldPos.y);
    expect(poseAt(base, fold.pitchStandingRad)).toEqual(poseAt(base, fold.pitchFoldRad));
  });
});
