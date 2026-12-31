import { IdentityService } from '@/identity/IdentityService';
import { LocalEngineClient } from '../LocalEngineClient';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { createRoomBus, flushBus, MemoryStorage } from './roomBus';

export async function recoveryRoom(guests = ['a', 'b'], password?: string) {
  const bus = createRoomBus();
  let now = 1_800_000_000_000;
  const managers: UnifiedMultiplayerManager[] = [];
  const code = '197538';

  async function client(name: string, identityService = new IdentityService({ storage: new MemoryStorage() })) {
    if (!identityService.hasIdentity()) await identityService.createIdentity(name);
    const mp = new UnifiedMultiplayerManager({
      identityService, localEngineClient: new LocalEngineClient(),
      network: bus, nowFn: () => now,
    });
    managers.push(mp);
    return mp;
  }

  const host = await client('host');
  await host.hostRoom({
    roomName: 'Recovery', roomCode: code, arenaId: 'rmuc2027_7v7', venueId: 'default_studio', password,
    broadcastInLobby: false,
  });
  for (const name of guests) {
    const mp = await client(name);
    await mp.joinRoomByCode(code, { password });
  }
  await flushBus();
  return {
    host, guests: managers.slice(1), bus, client, code,
    advance: (deltaMs: number) => now += deltaMs,
    dispose: () => Promise.all(managers.map(mp => mp.dispose())),
  };
}
