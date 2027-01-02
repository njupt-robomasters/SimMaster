import { expect, onTestFinished, vi } from 'vitest';
import { IdentityService } from '@/identity/IdentityService';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { LocalEngineClient } from '../LocalEngineClient';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { createRoomBus, flushBus, MemoryStorage } from './roomBus';

export const now = 1_800_000_000_000;
const arena = 'rmuc2027_7v7';
const code = '710253';

export async function combatRoom(viewers = 0, pilotId = 103) {
  const bus = createRoomBus();
  async function play(id: string, robotId: number) {
    const identity = new IdentityService({ storage: new MemoryStorage() });
    await identity.createIdentity(id);
    const mp = new UnifiedMultiplayerManager({
      identityService: identity, localEngineClient: new LocalEngineClient(),
      network: bus, nowFn: () => now,
    });
    const session = new WebLocalSession({ enableWasmWorker: false });
    const publish = vi.fn();
    const bridge = new MultiplayerSessionBridge(mp, session, {
      enableFallbackTimer: false, nowFn: () => now, onMatchSnapshotUpdated: publish,
    });
    let disposed = false;
    async function leave() {
      if (disposed) return;
      disposed = true;
      bridge.stop();
      session.dispose();
      await mp.dispose();
    }
    onTestFinished(leave);
    await session.startArena(arena, 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', robotId);
    bridge.start();
    if (id === 'host') {
      await mp.hostRoom({
        roomCode: code, arenaId: arena, venueId: 'shenzhen_bay_sports_center_gymnasium', roomName: 'Combat',
        robotId, broadcastInLobby: false,
      });
    } else {
      await mp.joinRoomByCode(code);
      expect(mp.getSnapshot().members.find(m => m.uid === mp.getSelfPeerId())?.isVerifiedIdentity).toBe(true);
      expect(mp.selectSeat(robotId, robotId ? 0 : 1, 'wheel_leg').ok).toBe(true);
      await flushBus();
      expect(host.mp.getSnapshot().members.find(m => m.uid === mp.getSelfPeerId())?.robotId).toBe(robotId);
    }
    return { mp, session, bridge, publish, uid: mp.getSelfPeerId(), leave };
  }
  const host = await play('host', 3);
  const pilot = await play('pilot', pilotId);
  const observers = [];
  for (let i = 0; i < viewers; ++i) observers.push(await play('viewer' + i, 0));
  host.bridge.pumpNow(now, true);
  host.publish.mockClear();
  await flushBus();
  const inject = (ch: 1 | 2, bytes: Uint8Array) => bus.inject(pilot.uid, host.uid, ch, bytes);
  return { host, pilot, bus, inject, observers };
}
