// @vitest-environment jsdom
import { expect, it, onTestFinished, vi } from 'vitest';
import { MatchStage, type PlayerActionKind } from '@/contracts';
import { PlayerActionType } from '@/net';
import { useAppStore } from '@/store';
import { SimMasterRuntime } from '../../SimMasterRuntime';
import { buildPlayerCommands } from '../commands/PlayerCommands';
import { buildRefereeCommands } from '../commands/RefereeCommands';

async function guest() {
  const runtime = new SimMasterRuntime({ enableWasmWorker: false, registerGlobalDiag: false });
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await runtime.dispose();
    useAppStore.getState().resetStore();
  });
  const { session, multiplayer } = runtime;
  await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
  useAppStore.setState({ screen: 'arena', selectedRobotId: 3, selectedTeam: 'red' });
  const room = { ...multiplayer.getSnapshot(), roomCode: '123456', status: 'connected' as const, isHost: false };
  vi.spyOn(multiplayer, 'getSnapshot').mockReturnValue(room);
  const request = vi.spyOn(multiplayer, 'sendPlayerActionIntent').mockReturnValue(true);
  const latest = session.getLatestMatchSnapshot();
  return { runtime, session, multiplayer, request, latest, commands: buildPlayerCommands(runtime) };
}

const inputs: PlayerActionKind[] = [
  'buy-ammo', 'buy-hp', 'remote-ammo', 'buy-respawn', 'confirm-respawn', 'trigger-power-rune',
  'toggle-chassis-priority', 'toggle-weapon-priority', 'upright-robot',
];

it('checks the session seat rather than a stale UI selection before sending guest commands', async () => {
  const { request, session, commands } = await guest();
  const spectator = vi.spyOn(session, 'isSpectatorMode').mockReturnValue(true);
  for (const action of inputs) commands.sendPlayerAction!(action);
  commands.selectPracticeRune!(true);
  expect(commands.setRobotPerformance!(3, 'power', 'burst')).toBe(false);
  expect(request).not.toHaveBeenCalled();

  spectator.mockReturnValue(false);
  expect(commands.setRobotPerformance!(103, 'power', 'burst')).toBe(false);
  expect(commands.setRobotPerformance!(3, 'power', 'burst')).toBe(true);
  expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    action: PlayerActionType.SELECT_PERFORMANCE, robotId: 3, chassisPriority: 1, weaponPriority: 1,
  }));
});

it('does not emit a local, guest or MCU action even if a stale panel submits during countdown', async () => {
  const { session, runtime, latest, request, commands } = await guest();
  const snapshot = vi.spyOn(session, 'getLatestMatchSnapshot');
  const local = vi.spyOn(session, 'sendPlayerAction');
  const mcu = vi.spyOn(runtime.engineBridge, 'sendPlayerAction');
  vi.spyOn(runtime.engineBridge, 'isMcuHilActive').mockReturnValue(true);
  for (const stage of [MatchStage.Countdown5s, MatchStage.Paused]) {
    snapshot.mockReturnValue({ ...latest, stage, pausedFromStage: MatchStage.Countdown5s });
    for (const action of inputs) commands.sendPlayerAction!(action);
    commands.selectPracticeRune!(true);
    expect(commands.setRobotPerformance!(3, 'health', 'cooling')).toBe(false);
  }
  expect(request).not.toHaveBeenCalled();
  expect(local).not.toHaveBeenCalled();
  expect(mcu).not.toHaveBeenCalled();
});

it('rechecks payment and completion on the authoritative tick before sending F1 or Y', async () => {
  const { session, latest, request, commands } = await guest();
  const snapshot = vi.spyOn(session, 'getLatestMatchSnapshot');
  const update = (remaining: number, redGold: number) => {
    const robots = latest.robots.map((r) => r.robotId !== 3 ? r : {
      ...r, isAlive: false, hp: 0, respawnRemainingSeconds: remaining, buyRespawnCost: 80,
      canConfirmRespawn: remaining === 0, canBuyRespawn: remaining > 0,
    });
    snapshot.mockReturnValue({ ...latest, stage: MatchStage.InProgress, robots, redGold });
  };
  update(0.01, 79);
  commands.sendPlayerAction!('buy-respawn');
  update(0.01, 80);
  commands.sendPlayerAction!('confirm-respawn');
  expect(request).not.toHaveBeenCalled();
  commands.sendPlayerAction!('buy-respawn');
  update(0, 80);
  commands.sendPlayerAction!('buy-respawn');
  commands.sendPlayerAction!('confirm-respawn');
  expect(request.mock.calls.map(([req]) => req.action)).toEqual([
    PlayerActionType.BUY_RESPAWN, PlayerActionType.CONFIRM_RESPAWN,
  ]);
});

it('does not announce a penalty that the room denied or mutate a non-host referee', async () => {
  const { runtime, multiplayer, session } = await guest();
  const send = vi.spyOn(multiplayer, 'sendRefereeCommandIntent').mockReturnValue(false);
  const local = vi.spyOn(session, 'applyRefereeCommand');
  const notify = vi.spyOn(useAppStore.getState(), 'pushToast');
  const commands = buildRefereeCommands(runtime);
  commands.applyRefereeCommand!('yellow-card', 3);
  expect(send).toHaveBeenCalledTimes(1);
  expect(notify).not.toHaveBeenCalled();
  expect(local).not.toHaveBeenCalled();
  send.mockReturnValue(true);
  commands.applyRefereeCommand!('yellow-card', 3);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(local).not.toHaveBeenCalled();
});
