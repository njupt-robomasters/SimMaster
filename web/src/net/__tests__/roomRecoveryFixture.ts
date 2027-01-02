import { IdentityService } from '@/identity/IdentityService';
import { LocalEngineClient } from '../LocalEngineClient';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { createRoomBus, flushBus, MemoryStorage } from './roomBus';

export async function recoveryRoom(guests = ['a', 'b'], password?: string) {
  const bus = createRoomBus();
  let now = 1_800_000_000_000;
  const managers: UnifiedMultiplayerManager[] = [];
  const loading = new Set<string>();
  const code = '197538';

  async function client(name: string, identityService = new IdentityService({ storage: new MemoryStorage() })) {
    if (!identityService.hasIdentity()) await identityService.createIdentity(name);
    const mp = new UnifiedMultiplayerManager({
      identityService, localEngineClient: new LocalEngineClient(),
      network: bus, nowFn: () => now, isRoomEntryPending: () => loading.has(name),
    });
    managers.push(mp);
    return mp;
  }

  const host = await client('host');
  await host.hostRoom({
    roomName: 'Recovery', roomCode: code, arenaId: 'rmuc2027_7v7', venueId: 'shenzhen_bay_sports_center_gymnasium', password,
    broadcastInLobby: false,
  });
  for (const name of guests) {
    const mp = await client(name);
    await mp.joinRoomByCode(code, { password });
  }
  await flushBus();
  const advance = (deltaMs: number) => now += deltaMs;
  function step(elapsed: number, ...participants: UnifiedMultiplayerManager[]) {
    do {
      const delta = Math.min(elapsed, 250);
      advance(delta);
      for (const mp of participants) mp.tickSelfHealing(now);
      elapsed -= delta;
    } while (elapsed > 0);
  }
  return {
    host, guests: managers.slice(1), bus, client, code, loading, advance, step,
    dispose: () => Promise.all(managers.map(mp => mp.dispose())),
  };
}
