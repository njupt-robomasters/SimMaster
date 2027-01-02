import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerRuntimeCommands } from '@/app/runtime/RuntimeCommandRegistrar';
import { WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import { resetAppStore } from '@/test/fixtures';

describe('Runtime spectator command gate', () => {
  afterEach(() => {
    resetAppStore();
    vi.restoreAllMocks();
  });

  it('ignores programmatic player actions while spectating without mutating gold or emitting intents', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 0,
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0, 3);
    const initialGoldRed = session.getLatestMatchSnapshot().redGold;
    const initialGoldBlue = session.getLatestMatchSnapshot().blueGold;

    useAppStore.getState().setSelectedTeam('spectator');
    useAppStore.getState().setSelectedRobotId(0);

    const sendPlayerActionIntent = vi.fn();
    registerRuntimeCommands({
      session,
      assets: {} as never,
      multiplayer: {
        getSnapshot: () => ({
          roomCode: '123456',
          status: 'connected',
          isHost: false,
          rules: useAppStore.getState().lobbyRules,
        }),
        sendPlayerActionIntent,
        getAuthorityFence: () => ({ metaRevision: 1, arenaEpoch: 1 }),
        publishAuthoritativeMatchTick: vi.fn(),
        bumpArenaEpoch: vi.fn(),
      } as never,
      engineBridge: {} as never,
      registerCustomPackage: () => {},
      switchArenaPreview: async () => {},
      startSoloSession: async () => {},
      joinRoomByCode: async () => {},
    });

    const cmds = useAppStore.getState().commands;
    cmds.sendPlayerAction?.('buy-ammo', 100);
    cmds.sendPlayerAction?.('buy-hp');
    cmds.sendPlayerAction?.('remote-ammo', 100);
    cmds.sendPlayerAction?.('trigger-power-rune');
    cmds.sendPlayerAction?.('upright-robot');
    session.sendPlayerAction('buy-ammo', 100);
    session.sendPlayerAction('buy-hp');

    expect(sendPlayerActionIntent).not.toHaveBeenCalled();
    expect(session.getLatestMatchSnapshot().redGold).toBe(initialGoldRed);
    expect(session.getLatestMatchSnapshot().blueGold).toBe(initialGoldBlue);
    expect(useAppStore.getState().toastNotifications).toHaveLength(0);

    session.dispose();
  });
});
