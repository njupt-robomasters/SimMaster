import { describe, expect, it } from 'vitest';
import { FieldDevice, FieldOperation } from '@/net/ProtoCodec';
import {
  ArenaPropController,
  arenaPropCommandToProto,
  DEFAULT_OUTPOST_ANGULAR_SPEED_RAD_S,
} from '../../ArenaPropController';
import { RefereeEngine2027 } from '../../referee/RefereeEngine2027';

const arena = 'rmuc2027_7v7';

describe('arena prop checkpoints', () => {
  it('keeps a preview out of referee commits and expires it after 1.5 seconds', () => {
    const controller = new ArenaPropController();
    const referee = new RefereeEngine2027(arena);
    const read = () => controller.toRenderPropState(referee.getArenaPropState(), referee);
    const preview = arenaPropCommandToProto({ type: 'setOutpostHp', team: 'blue', hp: 0, commit: false }, 3);
    expect(preview).toMatchObject({ operation: FieldOperation.PREVIEW_HP });
    expect(controller.applyPropPoseState(preview!)).toEqual({});
    expect(controller.exportPropStates()).toEqual([]);
    controller.step(arena, 1, referee);
    expect(read().blueOutpostHp).toBe(0);
    expect(read().blueOutpostSpinning).toBe(true);
    controller.step(arena, 0.5, referee);
    expect(read().blueOutpostHp).toBe(1000);
  });

  it('preserves compound edits and the latest revision across replacement', () => {
    const controller = new ArenaPropController();
    const commits = controller.hydrateFromPropStates([
      { team: 0, device: FieldDevice.BASE, revision: 9, baseHp: 7000, baseOpening: 0.5, baseOffsetMm: 60 },
      { team: 1, device: FieldDevice.OUTPOST, revision: 7, outpostHp: 500, outpostSpin: 2, outpostColor: 0 },
    ]);
    expect(commits).toEqual([
      { refereeAction: 'set-red-base-hp', refereeValue: 7000 },
      { refereeAction: 'set-blue-outpost-hp', refereeValue: 500 },
    ]);
    const saved = controller.exportPropStates();
    expect(saved).toEqual([
      { team: 0, device: FieldDevice.BASE, operation: FieldOperation.EDIT, revision: 9,
        baseHp: 7000, baseOpening: 0.5, baseOffsetMm: 60 },
      { team: 1, device: FieldDevice.OUTPOST, operation: FieldOperation.EDIT, revision: 9,
        outpostHp: 500, outpostSpin: 2, outpostColor: 0,
        outpostSpeedRadS: DEFAULT_OUTPOST_ANGULAR_SPEED_RAD_S, outpostAngleRad: 0 },
    ]);
    controller.applyCommand({ type: 'setStationDoor', team: 'blue', door: 1 });
    expect(controller.hydrateFromPropStates(saved)).toEqual(commits);
    expect(controller.exportPropStates()).toEqual(saved);
  });

  it('restores the six pose coordinates without sharing mutable arrays', () => {
    const controller = new ArenaPropController();
    const referee = new RefereeEngine2027(arena);
    controller.applyCommand({ type: 'setCorePose', team: 'red', index: 2, value: 650 });
    const saved = controller.exportPropStates();
    expect(saved.slice(1).map((msg) => msg.corePoseIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    const restored = new ArenaPropController();
    expect(restored.hydrateFromPropStates(saved)).toEqual([]);
    const read = () => restored.getUiSnapshot(referee.getSnapshot(), referee).core[0];
    const copy = read();
    copy.pose[2] = -1;
    expect(read().pose[2]).toBe(650);
    expect(restored.exportPropStates()).toEqual(saved);
  });

  it('resumes the selected face without reshuffling the completed group', () => {
    const controller = new ArenaPropController(() => 0);
    const referee = new RefereeEngine2027(arena);
    const msg = { team: 1, device: FieldDevice.ENERGY, energySpec: 1 };
    const read = () => controller.getUiSnapshot(referee.getSnapshot(), referee).energy[1];
    controller.applyPropPoseState({ ...msg, operation: FieldOperation.INTERACT_STEP });
    controller.applyPropPoseState({ ...msg, operation: FieldOperation.NEXT_STEP });
    const { lockedMask } = read();
    expect(read()).toMatchObject({ progress: 1, canStep: true });
    controller.applyPropPoseState({ ...msg, operation: FieldOperation.RESUME_AUTO });
    controller.step(arena, 0.8, referee);
    expect(read()).toMatchObject({ progress: 2, canStep: false });
    expect(read().lockedMask & lockedMask).toBe(lockedMask);
  });
});
