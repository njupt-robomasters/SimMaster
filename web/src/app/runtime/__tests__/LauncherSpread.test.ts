import { describe, expect, it, vi } from 'vitest';
import { LocalEngineClient } from '@/net/LocalEngineClient';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { useAppStore } from '@/store';
import { EngineContext } from '../EngineContext';
import { McuHilClient } from '../McuHilClient';

describe('MCU launcher calibration', () => {
  it('starts HIL with the selected seat’s full spread width, without overriding friction-wheel speed', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    const localEngine = new LocalEngineClient();
    vi.spyOn(localEngine, 'isConnected').mockReturnValue(true);
    const start = vi.spyOn(localEngine, 'mcuStartHil').mockImplementation(async (payload) => ({
      running: true, phase: 'running', backend: 'renode',
      arenaId: 'rmuc2027_7v7', profileId: 'wheel_leg', robotId: payload!.robotId!,
      localRobotTimeScale: 1, publishHz: 60, propJointCount: 0, activeRemoteCount: 0, boards: [],
    }));
    const context = new EngineContext({
      localEngine,
      resolveLauncherSpread: (id, profileId) => session.getRobotParameters(id, profileId),
    });
    const hil = new McuHilClient(context);
    const before = useAppStore.getState();
    try {
      useAppStore.setState({
        screen: 'arena', selectedRobotId: 1, selectedTeam: 'red', selectedProfileId: 'wheel_leg',
        arenaId: 'rmuc2027_7v7', controlSource: 'mcu', mcuBackend: 'renode',
        capabilities: { ...before.capabilities, localEngineConnected: true, availableMcuBackends: ['renode'] },
        lease: { ...before.lease, isSelfActiveController: true },
      });
      hil.reconcileMcuHilLifecycle();
      expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ robotId: 1, muzzleSpeedRangeMps: 0.2 }));
      await Promise.resolve();
      useAppStore.setState({ selectedRobotId: 3 });
      hil.reconcileMcuHilLifecycle();
      expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ robotId: 3, muzzleSpeedRangeMps: 1 }));
      await Promise.resolve();
      session.setRobotParameters({ heavyMuzzleSpeedMps: 18, heavySpeedRangeMps: 0.4 });
      useAppStore.setState({ selectedRobotId: 101, selectedTeam: 'blue' });
      hil.reconcileMcuHilLifecycle();
      expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ robotId: 101, muzzleSpeedRangeMps: 0.4 }));
      expect(start.mock.calls.at(-1)?.[0]).not.toHaveProperty('muzzleSpeedMps');
      await Promise.resolve();
    } finally {
      context.disposed = true;
      session.dispose();
      vi.restoreAllMocks();
      useAppStore.setState(before, true);
    }
  });
});
