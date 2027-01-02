import { describe, expect, it, vi } from 'vitest';
import { MatchStage, type ExtendedDirectControlInput } from '@/contracts';
import { DirectControlProvider } from '../../control/DirectControlProvider';
import { EMPTY_DIRECT_INPUT } from '../../sessionFrameAssembler';
import { WebLocalSession } from '../../WebLocalSession';

const driving: ExtendedDirectControlInput = {
  ...EMPTY_DIRECT_INPUT, moveForward: 1, moveRight: 1, spinTop: true, spinDirection: 1, jump: true,
  jumpJustPressed: true, boostCap: true, wantFold: true, legStance: 'high', gimbalYawDeltaRad: 0.15,
  gimbalPitchDeltaRad: 0.1, firePrimary: true, fireSecondary: true,
};

describe('five-second countdown control gate', () => {
  it.each(['rmuc2027_7v7', 'rmul2027_3v3'] as const)(
    'discards pre-latched and live drive inputs until fresh input arrives after the start in %s',
    async (arena) => {
      const direct = new DirectControlProvider();
      const step = vi.spyOn(direct, 'step');
      const session = new WebLocalSession({ enableWasmWorker: false, controlProviders: { direct } });
      try {
        await session.startArena(arena, 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3, 1);
        const fired = vi.fn();
        session.subscribeShotFired(fired);
        session.pushInput(driving);
        session.sendRefereeCommand('countdown-5s');
        expect(session.getLatestMatchSnapshot().stage).toBe(MatchStage.Countdown5s);
        session.stepFrame(1 / 60);
        expect(step.mock.lastCall?.[0].canDrive).toBe(false);
        expect(step.mock.lastCall?.[0].input).toMatchObject(EMPTY_DIRECT_INPUT);
        session.pushInput({ ...driving, cameraMode: 2 });
        session.stepFrame(1 / 60);
        expect(step.mock.lastCall?.[0].input).toMatchObject({ ...EMPTY_DIRECT_INPUT, cameraMode: 2 });
        expect(session.getLastAutoAimSolution()).toBeNull();
        session.sendRefereeCommand('pause');
        session.pushInput(driving);
        session.stepFrame(1 / 60);
        expect(step).toHaveBeenCalledTimes(2);
        session.sendRefereeCommand('resume');
        session.pushInput(driving);
        session.sendRefereeCommand('start-running');
        session.stepFrame(1 / 60);
        expect(step.mock.lastCall?.[0].input).toMatchObject(EMPTY_DIRECT_INPUT);
        expect(fired).not.toHaveBeenCalled();
        session.pushInput(driving);
        session.stepFrame(1 / 60);
        expect(step.mock.lastCall?.[0].canDrive).toBe(true);
        expect(step.mock.lastCall?.[0].input).toMatchObject(driving);
      } finally {
        session.dispose();
      }
    },
  );

  it('neutralizes MCU driving and discharges while keeping a free camera available', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false });
    const sink = { sendVt13: vi.fn() };
    try {
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3, 1);
      session.setControlSource('mcu');
      session.sendRefereeCommand('countdown-5s');
      for (const command of ['pause', 'resume']) {
        session.sendRefereeCommand(command);
        session.pushInput(driving, sink);
        expect(sink.sendVt13).toHaveBeenLastCalledWith(EMPTY_DIRECT_INPUT, true);
        expect(session.applyMcuDischargedShot(3, { x: 2, y: 1, z: 1 }, { x: 24, y: 0, z: 0 })).toBeNull();
      }
      const freeCamera = { ...EMPTY_DIRECT_INPUT, cameraMode: 4, freeFlyUp: 1 } as const;
      session.pushInput(freeCamera, sink);
      expect(sink.sendVt13).toHaveBeenLastCalledWith(freeCamera, false);
      session.sendRefereeCommand('start-running');
      session.pushInput(driving, sink);
      expect(sink.sendVt13).toHaveBeenLastCalledWith(driving, true);
    } finally {
      session.dispose();
    }
  });
});
