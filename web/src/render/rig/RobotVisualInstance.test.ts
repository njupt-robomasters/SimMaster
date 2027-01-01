import * as THREE from 'three';
import { expect, it, vi } from 'vitest';
import { createSampleFrame } from '../__tests__/renderFrameFixture';
import { robotBodyPaths } from '../__tests__/robotBodyFixture';
import { RobotShadows } from './RobotOverlays';
import type { LoadedRobotProfile } from './RobotProfile';
import { RobotVisualInstance } from './RobotVisualInstance';

function profileWithStrip(profileId: string): LoadedRobotProfile {
  const templateRoot = new THREE.Group();
  const strip = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
  strip.name = 'strip';
  strip.material.name = 'rear.health_bar';
  templateRoot.add(strip);
  return {
    profileId, manifest: { profileId, ...robotBodyPaths }, materialsCfg: {}, templateRoot,
    ownedGeometries: [], xmlPivotsThree: new Map(), baseHeightM: 0.2,
    bodyHeightM: 0.6, roofHeightM: 0.4, collisionRadiusM: 0.31,
    rearLedInverted: false, healthBarUvReversed: false, fpvMountLinkName: null,
    gimbalPitchJointName: null, gimbalYawJointName: null,
  };
}

function findStrip(root: THREE.Object3D) {
  const mesh = root.getObjectByName('strip');
  if (!(mesh instanceof THREE.Mesh) || !(mesh.material instanceof THREE.MeshStandardMaterial)) {
    throw new Error('Missing health strip');
  }
  return { geometry: mesh.geometry, material: mesh.material };
}

it('retains the overlays and both LI01 texture slots through a placeholder round trip', () => {
  const parent = new THREE.Group();
  const shadows = new RobotShadows();
  const robot = { ...createSampleFrame().robots[0], isLocalPlayer: false };
  const profile = profileWithStrip(robot.profileId);
  const resources = { shadows, isWebGpu: true, maxAnisotropy: 8, envMap: null };
  const instance = new RobotVisualInstance(parent, resources, robot, profile);
  const view = { timeSec: 0, cameraMode: 2 as const, previewAimbotCamera: false, showBars: true };
  const template = findStrip(profile.templateRoot);
  const freeTemplate = vi.spyOn(template.geometry, 'dispose');
  const freeTemplateMaterial = vi.spyOn(template.material, 'dispose');
  const bar = parent.getObjectByName('RobotOverheadHealthBar');
  const shadow = parent.getObjectByName('RobotContactShadow');
  const first = findStrip(parent);
  const freeFirst = vi.spyOn(first.material, 'dispose');
  const slotA = first.material.emissiveMap!;
  instance.sync(robot, profile, view);
  const slotB = first.material.emissiveMap!;
  const freeA = vi.spyOn(slotA, 'dispose');
  const freeB = vi.spyOn(slotB, 'dispose');
  try {
    expect(slotA).not.toBe(slotB);
    instance.sync({ ...robot, isPlaceholder: true }, undefined, view);
    expect(freeFirst).toHaveBeenCalledOnce();
    expect(parent.getObjectByName('strip')).toBeUndefined();
    expect(freeA).not.toHaveBeenCalled();
    expect(freeB).not.toHaveBeenCalled();

    instance.sync(robot, profile, view);
    const second = findStrip(parent);
    expect(second.material).not.toBe(first.material);
    expect(second.material.emissiveMap).toBe(slotA);
    expect(parent.getObjectByName('RobotOverheadHealthBar')).toBe(bar);
    expect(parent.getObjectByName('RobotContactShadow')).toBe(shadow);
    expect(second.geometry).toBe(template.geometry);
  } finally {
    instance.dispose();
    shadows.dispose();
  }
  expect(parent.children).toHaveLength(0);
  expect(freeA).toHaveBeenCalledOnce();
  expect(freeB).toHaveBeenCalledOnce();
  expect(freeTemplate).not.toHaveBeenCalled();
  expect(freeTemplateMaterial).not.toHaveBeenCalled();
  template.geometry.dispose();
  template.material.dispose();
});
