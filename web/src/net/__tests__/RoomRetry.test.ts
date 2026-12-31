import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { offlineLogger } from '@/logging';
import { CONNECT_TIMEOUT_MS, HOST_LOST_MS, SIGNAL_OFFLINE_MS } from '../netConstants';
import { decodeEnvelope } from '../ProtoCodec';
import { flushBus } from './roomBus';
import { recoveryRoom } from './roomRecoveryFixture';

async function setup(guests: string[], password?: string) {
  const room = await recoveryRoom(guests, password);
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await room.dispose();
    await flushBus();
  });
  return room;
}

describe('Room retry actions with a virtual clock', () => {
  it('discards a stuck open link, restarts the full connection budget and completes the original join', async () => {
    const { host, client, bus, code, step } = await setup([]);
    const guest = await client('pilot');
    const hostUid = host.getSelfPeerId();
    const joining = guest.joinRoomByCode(code);
    const link = bus.endpoint(guest.getSelfPeerId());
    // Leave both ends open, but prevent WELCOME from reaching the waiting guest.
    const blocked = vi.spyOn(link.opt.events, 'onMessage').mockImplementation(() => {});
    await flushBus();
    expect(link.getPeerLink(hostUid).open).toBe(true);
    expect(host.getConnectedPeerIds()).toEqual([guest.getSelfPeerId()]);
    step(CONNECT_TIMEOUT_MS, guest);
    const timeout = { reason: 'host', blocking: true };
    expect(guest.getSnapshot().connectionNotice).toEqual(timeout);
    const reset = vi.spyOn(link, 'retryHost');
    const query = vi.spyOn(link, 'queryHost');
    const retry = guest.retryRoomConnection();
    expect(guest.getSnapshot().connectionNotice).toBeNull();
    expect(link.getPeerLink(hostUid).open).toBe(false);
    expect(reset).toHaveBeenCalledBefore(query);
    await retry;
    await flushBus();
    expect(link.getPeerLink(hostUid).open).toBe(true);
    step(CONNECT_TIMEOUT_MS - 1, guest);
    expect(guest.getSnapshot().connectionNotice).toBeNull();
    step(1, guest);
    expect(guest.getSnapshot().connectionNotice).toEqual(timeout);
    blocked.mockRestore();
    await guest.retryRoomConnection();
    await flushBus();
    expect(reset).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenCalledTimes(2);
    expect(bus.sentWire.filter(p => decodeEnvelope(p.bytes).welcome)).toHaveLength(3);
    await expect(joining).resolves.toMatchObject({ status: 'connected', epoch: 1, hostUid, connectionNotice: null });
    expect(host.getSnapshot().members).toHaveLength(2);
  });

  it('retries signaling for either role immediately while keeping the RTC link', async () => {
    const { host, guests: [guest], bus, step } = await setup(['pilot']);
    const all = [host, guest];
    for (const mp of all) bus.setOnline(mp.getSelfPeerId(), false);
    for (let elapsed = 0; elapsed < SIGNAL_OFFLINE_MS; elapsed += 250) {
      step(250, ...all);
      await flushBus();
    }
    for (const mp of all) {
      expect(mp.getSnapshot().connectionNotice).toEqual({ reason: 'signal', blocking: true });
      const link = bus.endpoint(mp.getSelfPeerId());
      const retry = vi.spyOn(link, 'retrySignal');
      const reset = vi.spyOn(link, 'retryHost');
      link.online = true; // The broker is reachable again, but no automatic retry has fired.
      await mp.retryRoomConnection();
      await flushBus();
      expect(retry).toHaveBeenCalledOnce();
      expect(reset).not.toHaveBeenCalled();
      expect(mp.getSnapshot()).toMatchObject({ epoch: 1, hostUid: host.getSelfPeerId(), connectionNotice: null });
      expect(mp.getConnectedPeerIds()).toHaveLength(1);
    }
  });

  it('logs admission, notices and automatic handover without credentials or per-frame events', async () => {
    const info = vi.spyOn(offlineLogger, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(offlineLogger, 'warn').mockImplementation(() => {});
    const password = 'test-room-password';
    const { host, guests: [guest], bus, step, client, code } = await setup(['pilot'], password);
    const outsider = await client('outsider');
    await expect(outsider.joinRoomByCode(code, { password: 'wrong-secret' })).rejects.toThrow('房间密码错误');
    expect(warn).toHaveBeenCalledWith('NET', 'JOIN rejected', { reason: 'WRONG_PASSWORD' });
    expect(info).toHaveBeenCalledWith('NET', 'JOIN accepted', { epoch: 1, returning: false });
    const before = info.mock.calls.length;
    for (let sequence = 1; sequence <= 30; sequence++) host.publishAuthoritativeMatchTick({ sequence, resetSequence: 0 });
    await flushBus();
    expect(info).toHaveBeenCalledTimes(before);
    bus.silence(host.getSelfPeerId(), true);
    step(HOST_LOST_MS, guest);
    await flushBus();
    bus.silence(host.getSelfPeerId(), false);
    await flushBus();
    step(16, host);
    await flushBus();
    expect(info).toHaveBeenCalledWith('NET', 'connectionNotice', { reason: 'host', blocking: false });
    expect(info).toHaveBeenCalledWith('NET', 'Follow host', expect.objectContaining({ epoch: 2, fromEpoch: 1, wasHost: true }));
    expect(info).toHaveBeenCalledWith('NET', 'Auto reclaim host', { epoch: 2 });
    expect(info).toHaveBeenCalledWith('NET', 'Promote host', expect.objectContaining({ epoch: 3 }));
    const trace = JSON.stringify([...info.mock.calls, ...warn.mock.calls]);
    const secrets = [password, 'wrong-secret', host.getResumeInfo()!.pwdHash];
    for (const mp of [host, guest, outsider]) {
      const id = mp.getActiveIdentity()!;
      secrets.push(id.privateKeyB64, id.publicKeyB64, id.publicPlayerId);
    }
    expect(secrets.some(value => trace.includes(value))).toBe(false);
  });
});
