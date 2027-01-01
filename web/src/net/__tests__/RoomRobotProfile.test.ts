import { expect, it, onTestFinished } from 'vitest';
import { decodeEnvelope, encodeEnvelope, RoomCommandKind } from '../ProtoCodec';
import { profileName } from '../sync/roomSeats';
import { flushBus } from './roomBus';
import { recoveryRoom } from './roomRecoveryFixture';

it('publishes only the profile identifier for a custom vehicle, including to a late joiner', async () => {
  const { host, guests: [driver], bus, client, code, dispose } = await recoveryRoom(['driver']);
  onTestFinished(async () => { await dispose(); });
  expect(driver.selectSeat(103, 0).ok).toBe(true);
  await flushBus();
  const start = bus.sentWire.length;
  const profile = 'driver-A_17';
  expect(driver.selectVehicle(profile)).toBe(true);
  await flushBus();
  const late = await client('late');
  await late.joinRoomByCode(code);
  await flushBus();
  expect(host.getSeatProfile(103)).toBe(profile);
  expect(late.getSeatProfile(103)).toBe(profile);

  const events = bus.sentWire.slice(start).map(packet => decodeEnvelope(packet.bytes));
  expect(events.some(event => event.roomCommand?.text === profile)).toBe(true);
  const welcome = events.find(event => event.welcome)?.welcome;
  expect(welcome?.roomMeta?.slotVehicles?.[103]).toBe(profile);
  expect(JSON.stringify(events)).not.toMatch(/local\/|\.elf|bodyZip|localRobotIds|firmwareControls|localAssetKey/);

  const revision = host.getSnapshot().metaRevision;
  for (const text of ['local/ecu.json', 'local/firmware/board.elf', 'robot.zip', 'A'.repeat(65)]) {
    const before = bus.sentWire.length;
    expect(profileName(text)).toBeUndefined();
    expect(driver.selectVehicle(text)).toBe(false);
    expect(bus.sentWire.length).toBe(before);
    bus.inject(driver.getSelfPeerId(), host.getSelfPeerId(), 3, encodeEnvelope({
      roomCommand: { kind: RoomCommandKind.SELECT_VEHICLE, text, value: 103 },
    }));
  }
  await flushBus();
  expect(host.getSnapshot().metaRevision).toBe(revision);
  expect(host.getSeatProfile(103)).toBe(profile);
});
