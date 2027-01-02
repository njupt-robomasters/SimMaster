import { describe, expect, it } from 'vitest';
import type { DirectControlInput } from '@/contracts';
import { InputAdapter } from '@/input';
import { RobotManifestRegistry, WebLocalSession } from '@/sim';
import { isSemiAutoLauncher, resolveWeaponAmmoType } from '@/sim/sessionFrameAssembler';
import { createDomStubs } from './inputDomStubs';

describe('Pointer capture in WebLocalSession', () => {
  it('prevents unlocked mousemove/pointermove leaks and fires 0 projectiles in WebLocalSession until a fresh locked click occurs while keeping mobile touch fire unaffected', async () => {
    const { attach, winStub, canvasStub } = createDomStubs();
    const adapter = new InputAdapter({ initialCameraMode: 1 });
    attach(adapter);

    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      initialArenaId: 'lab_flat',
      initialRobotId: 3,
      initialCameraMode: 1,
    });
    await session.startArena('lab_flat', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3, 1);

    const shotsFired: number[] = [];
    session.subscribeShotFired((shot) => shotsFired.push(shot.id));

    try {
      // 1. Dragging mouse with LMB held over an unlocked canvas must NEVER leak into firing!
      canvasStub.dispatch('pointermove', {
        pointerType: 'mouse',
        buttons: 1,
        pointerId: 9,
        clientX: 120,
        clientY: 120,
      });
      session.pushInput(adapter.poll(1 / 60, 16));
      session.stepFrame(1 / 60);
      expect(shotsFired).toHaveLength(0);

      // 2. First LMB click acquires pointer lock and fires 0 shots (no buffered fire trigger!)
      canvasStub.dispatch('pointerdown', {
        pointerType: 'mouse',
        button: 0,
        buttons: 1,
        pointerId: 1,
        clientX: 300,
        clientY: 300,
        target: canvasStub,
      });
      for (let i = 0; i < 4; i++) {
        session.pushInput(adapter.poll(1 / 60, 32 + i * 16));
        session.stepFrame(1 / 60);
      }
      expect(adapter.isPointerLocked()).toBe(true);
      expect(shotsFired).toHaveLength(0);

      // 3. Release and click LMB freshly while locked -> fires projectile!
      winStub.dispatch('pointerup', { pointerType: 'mouse', button: 0, buttons: 0, pointerId: 1 });
      canvasStub.dispatch('pointerdown', {
        pointerType: 'mouse',
        button: 0,
        buttons: 1,
        pointerId: 2,
        clientX: 300,
        clientY: 300,
        target: canvasStub,
      });
      session.pushInput(adapter.poll(1 / 60, 120));
      session.stepFrame(1 / 60);
      expect(shotsFired.length).toBeGreaterThanOrEqual(1);

      // 4. Exit pointer lock, then verify dedicated mobile touch fire button still works normally!
      adapter.exitPointerLock();
      expect(adapter.isPointerLocked()).toBe(false);
      adapter.setTouchState({ firePrimary: true, fireSecondary: true });
      const touchFrame = adapter.poll(1 / 60, 140);
      expect(touchFrame.firePrimary).toBe(true);
      expect(touchFrame.fireSecondary).toBe(true);
    } finally {
      session.dispose();
      adapter.detach();
    }
  });
});

function makeDrivingInput(overrides: Partial<DirectControlInput> = {}): DirectControlInput {
  return {
    moveForward: 0,
    moveRight: 0,
    gimbalYawDeltaRad: 0,
    gimbalPitchDeltaRad: 0,
    firePrimary: false,
    fireSecondary: false,
    spinTop: false,
    jump: false,
    crouchOrFold: false,
    boostCap: false,
    cameraMode: 1,
    freeFlyUp: 0,
    freeFlyFast: false,
    ...overrides,
  };
}

describe('Heavy 42mm Semi-Auto Single-Shot Gate vs 17mm Full-Auto', () => {
  it('fires strictly 1 shell when holding LMB for 1.0s on Heavy (42mm) and fires shot #2 only after release + re-press', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      initialArenaId: 'lab_flat',
      initialRobotId: 1, // Heavy / Hero 42mm
      initialCameraMode: 1,
      robotParameters: { directControlFireRateHz: 10, directControlHeatProtectionEnabled: false },
    });
    await session.startArena('lab_flat', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 1, 1);

    const shots: Array<{ id: number; ammoType: string }> = [];
    session.subscribeShotFired((s) => shots.push({ id: s.id, ammoType: s.ammoType }));

    try {
      // Hold LMB continuously for 1.0s (60 frames at 60Hz) -> MUST fire strictly 1 42mm shell!
      for (let i = 0; i < 60; i++) {
        session.pushInput(makeDrivingInput({ firePrimary: true }));
        session.stepFrame(1 / 60);
      }
      expect(shots).toHaveLength(1);
      expect(shots[0].ammoType).toBe('42mm');

      // Release LMB for 2 frames -> still 1 shot
      for (let i = 0; i < 2; i++) {
        session.pushInput(makeDrivingInput({ firePrimary: false }));
        session.stepFrame(1 / 60);
      }
      expect(shots).toHaveLength(1);

      // Press & hold LMB again for 1.0s -> MUST fire strictly shot #2 (total 2)!
      for (let i = 0; i < 60; i++) {
        session.pushInput(makeDrivingInput({ firePrimary: true }));
        session.stepFrame(1 / 60);
      }
      expect(shots).toHaveLength(2);
      expect(shots[1].ammoType).toBe('42mm');
    } finally {
      session.dispose();
    }
  });

  it.each([
    [10, 0, 1], [10, 50, 1], [10, 80, 1], [10, 250, 3],
    [15, 0, 1], [15, 50, 1], [25, 0, 1], [25, 30, 1],
  ])('fires 17mm at %i Hz for %i ms with exactly %i shots and no release tail', async (rate, heldMs, expected) => {
    const session = new WebLocalSession({
      enableWasmWorker: false, autoRunLoop: false, allowKinematicFallback: true,
      robotParameters: { directControlFireRateHz: rate },
    });
    try {
      await session.startArena('lab_flat', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3, 1);
      let shots = 0;
      session.subscribeShotFired(() => { shots++; });
      // The press and release of a sub-frame click arrive before the first simulation step.
      session.pushInput(makeDrivingInput({ firePrimary: true }));
      for (let ms = 0; ms < heldMs; ms += 10) {
        if (ms > 0) session.pushInput(makeDrivingInput({ firePrimary: true }));
        session.stepFrame(0.01);
      }
      session.pushInput(makeDrivingInput({ firePrimary: false }));
      session.stepFrame(0.01);
      expect(shots).toBe(expected);
      for (let i = 0; i < 25; i++) session.stepFrame(0.01);
      expect(shots).toBe(expected);
    } finally {
      session.dispose();
    }
  });

  it('keeps Infantry (17mm) full-auto hold-to-fire firing multiple shots across 1.0s', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      initialArenaId: 'lab_flat',
      initialRobotId: 3, // Infantry 17mm
      initialCameraMode: 1,
      robotParameters: { directControlFireRateHz: 10, directControlHeatProtectionEnabled: false },
    });
    await session.startArena('lab_flat', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3, 1);

    const shots: Array<{ id: number; ammoType: string }> = [];
    session.subscribeShotFired((s) => shots.push({ id: s.id, ammoType: s.ammoType }));

    try {
      for (let i = 0; i < 60; i++) {
        session.pushInput(makeDrivingInput({ firePrimary: true }));
        session.stepFrame(1 / 60);
      }
      expect(shots.length).toBeGreaterThanOrEqual(8);
      expect(shots.every((s) => s.ammoType === '17mm')).toBe(true);
    } finally {
      session.dispose();
    }
  });

  it('latches a single 42mm shot while holding RMB auto-aim + LMB until auto-aim converges, then requires LMB release + re-press for shot #2', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      initialArenaId: 'lab_flat',
      initialRobotId: 1, // Red Heavy (42mm)
      initialCameraMode: 1,
      robotParameters: {
        directControlFireRateHz: 10,
        directControlHeatProtectionEnabled: false,
        autoAimMode: 'enemy',
        autoAimFovDeg: 60,
      },
    });
    await session.startArena('lab_flat', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 1, 1);
    session.setRemotePlayerOnline(103, true, 'wheel_leg');

    // Keep the target alive after the first 200 HP shell so the second press tests the trigger gate.
    session.sendRefereeCommand('set-max-hp', 103, 500);
    session.sendRefereeCommand('set-hp', 103, 500);

    // Place Blue #103 slightly off-axis in front of Red #1 so auto-aim must slew before converging
    const fb = session.getPhysicsBridge().getFallbackWorld();
    const selfState = session.getPhysicsBridge().getRobotState(1)!;
    fb.setGimbalAngles(1, 0, 0);
    fb.setRobotPoseDirect(
      103,
      { x: selfState.position.x + 3.5, y: selfState.position.y + 0.85, z: selfState.position.z },
      { x: 0, y: 0, z: 0, w: 1 },
      {},
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
    );

    const shots: number[] = [];
    session.subscribeShotFired((s) => shots.push(s.id));

    try {
      // Hold RMB (auto-aim) + hold LMB continuously for 1.5s:
      // Auto-aim slews onto target, permits fire, and MUST discharge strictly 1 shell while LMB stays held!
      for (let i = 0; i < 90; i++) {
        session.pushInput(makeDrivingInput({ firePrimary: true, fireSecondary: true }));
        session.stepFrame(1 / 60);
      }
      expect(shots).toHaveLength(1);

      // Release LMB (keep holding RMB) then press LMB again -> fires strictly shot #2!
      session.pushInput(makeDrivingInput({ firePrimary: false, fireSecondary: true }));
      session.stepFrame(1 / 60);
      for (let i = 0; i < 45; i++) {
        session.pushInput(makeDrivingInput({ firePrimary: true, fireSecondary: true }));
        session.stepFrame(1 / 60);
      }
      expect(shots).toHaveLength(2);
    } finally {
      session.dispose();
    }
  });

  it('derives semi-auto 42mm behavior purely from manifest Launcher42mm capabilitySlots regardless of robot seat or profile name', async () => {
    const baseManifest = new RobotManifestRegistry().getSync('wheel_leg');
    const customHeavyManifest = {
      ...structuredClone(baseManifest),
      profileId: 'custom_42mm_turret',
      capabilitySlots: ['Chassis', 'Gimbal', 'Launcher42mm', 'Armor', 'Camera'],
    };

    expect(resolveWeaponAmmoType(3, customHeavyManifest)).toBe('42mm');
    expect(isSemiAutoLauncher(resolveWeaponAmmoType(3, customHeavyManifest))).toBe(true);
    expect(resolveWeaponAmmoType(3, baseManifest)).toBe('17mm');
    expect(isSemiAutoLauncher(resolveWeaponAmmoType(3, baseManifest))).toBe(false);

    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      initialArenaId: 'lab_flat',
      initialRobotId: 3, // Non-hero seat, but equipped with Launcher42mm capability package!
      initialCameraMode: 1,
      robotParameters: { directControlFireRateHz: 10, directControlHeatProtectionEnabled: false },
    });
    session.registerCustomRobotPackage({
      profileId: customHeavyManifest.profileId,
      manifest: customHeavyManifest,
      materialsJson: {},
      robotXml: '',
      visualBytes: new Uint8Array(),
      collisionMeshes: [],
      visualBlobUrl: '',
      materialsBlobUrl: '',
      physicsBlobUrl: '',
      meshBlobUrls: {},
      warnings: [],
      dispose: () => {},
    });
    await session.startArena('lab_flat', 'shenzhen_bay_sports_center_gymnasium', customHeavyManifest.profileId, 3, 1);

    const shots: Array<{ id: number; ammoType: string }> = [];
    session.subscribeShotFired((s) => shots.push({ id: s.id, ammoType: s.ammoType }));

    try {
      for (let i = 0; i < 60; i++) {
        session.pushInput(makeDrivingInput({ firePrimary: true }));
        session.stepFrame(1 / 60);
      }
      expect(shots).toHaveLength(1);
      expect(shots[0].ammoType).toBe('42mm');

      session.pushInput(makeDrivingInput({ firePrimary: false }));
      session.stepFrame(1 / 60);
      session.pushInput(makeDrivingInput({ firePrimary: true }));
      session.stepFrame(1 / 60);
      expect(shots).toHaveLength(2);
    } finally {
      session.dispose();
    }
  });
});
