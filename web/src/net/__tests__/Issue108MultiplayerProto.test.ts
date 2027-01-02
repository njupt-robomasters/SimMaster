import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_LOBBY_RULES, createDefaultMatchFormations, type RoomDirectoryEntry } from '@/contracts';
import protoDescriptor from '@/contracts/proto-descriptor.json';
import { IdentityService } from '@/identity/IdentityService';
import { ed25519GetPublicKey, ed25519Sign, ed25519Verify } from '@/identity/ed25519Pure';
import { loadIdentityFromVault } from '@/identity/identityVault';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { onRequest as onStatsRequest } from '../../../../functions/api/stats';
import { SiteStats } from '../../../../workers/stats/index';
import { LocalEngineClient } from '../LocalEngineClient';
import { MqttLobbyDirectory } from '../MqttLobbyDirectory';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import {
  APP_VERSION,
  decodeEnvelope,
  encodeEnvelope,
  FieldDevice,
  FieldOperation,
  PlayerActionType,
  type MatchTickMsg,
  type SightGraphicMsg,
} from '../ProtoCodec';
import { ROOM_MUTATION_FROZEN_ERROR } from '../multiplayer/RoomActions';
import { configurationPatch } from '../multiplayer/RoomMembership';
import {
  encodeRoomShareCode,
  MAX_SHARE_CODE_LENGTH,
  MAX_SHARE_CODE_RELAYS,
  parseRoomShareCode,
} from '../multiplayer/roomShareAndDirectory';
import {
  encodeRefereeCommandAction,
  RefereeWireAction,
} from '../sync/ArenaMapCodec';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { createRoomBus, flushBus, MemoryStorage } from './roomBus';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  await Promise.all(disposables.splice(0).map((fn) => fn()));
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Issue #108 — Proto3 Cleanup & Zero-Copy ProtoCodec Performance', () => {
  it('omits zero-valued fields on non-MatchTick messages, preserves explicit zeros on MatchTick, preserves #104 fields, and removes dead Proto3 definitions', () => {
    // 1. Dead Proto3 types & fields are gone from the generated descriptor.
    const pkg = (protoDescriptor as { nested: { simmaster: { nested: Record<string, { fields?: Record<string, unknown> }> } } })
      .nested.simmaster.nested;
    expect(pkg.OrePoseState).toBeUndefined();
    expect(pkg.ClientFrame.fields?.ores).toBeUndefined();
    expect(pkg.WorldFrame.fields?.ores).toBeUndefined();
    expect(pkg.LobbyRulesState.fields?.allowReturnToSpawn).toBeUndefined();
    expect(pkg.MatchTick.fields?.lastEventSeverity).toBeUndefined();
    expect(pkg.RefereeCommand.fields?.mapId).toBeDefined();
    expect(pkg.RefereeCommand.fields?.resetSequence).toBeDefined();

    // 2. Non-MatchTick messages omit zero/false/empty fields (compact SightState with 512 graphics).
    const graphics: SightGraphicMsg[] = Array.from({ length: 512 }, (_, idx) => ({
      name: idx + 1, layer: 0, type: 0, color: 0, width: 2,
      x: 100 + idx, y: 200, endX: 0, endY: 0, radius: 0, startAngle: 0, endAngle: 0, fontSize: 0, text: '',
    }));
    const sightBytes = encodeEnvelope({
      sightState: { roomCode: '123456', mapId: 0, resetSequence: 1, robotId: 3, joinSeq: 1, muzzleSpeed: 0, graphics },
    });
    expect(sightBytes.constructor).toBe(Uint8Array);
    // Without zero-padding 10+ zero scalar fields per graphic, 512 simple graphics stay well under 9 KiB.
    expect(sightBytes.byteLength).toBeLessThan(9000);
    const decodedSight = decodeEnvelope(sightBytes).sightState!;
    expect(decodedSight.graphics).toHaveLength(512);
    expect(decodedSight.graphics![0]).toMatchObject({ name: 1, width: 2, x: 100, y: 200 });
    expect(decodedSight.graphics![0].layer).toBeUndefined();
    expect(decodedSight.graphics![0].text).toBeUndefined();
    expect(decodedSight.mapId).toBeUndefined();
    expect(decodedSight.muzzleSpeed).toBe(0); // Proto3 `optional double` preserves explicit presence.

    // 3. MatchTick preserves explicit zeros, native rfidMask1/rfidMask2, and all #104 fields.
    const tick: MatchTickMsg = {
      sequence: 7,
      stage: 0,
      phaseRemainingSeconds: 0,
      serverUnixMs: 1700000000000,
      robots: [{
        robotId: 3,
        hp: 0,
        maxHp: 200,
        chassisPowerWatts: 0,
        chassisPowerLimitWatts: 65535,
        currentHeat: 0,
        heatLimit: 240,
        ammoRemaining: 0,
        rfidMask1: 0x15,
        rfidMask2: 0x03,
        customOverrideMask: 0x07,
        damageBreakdown: { armorHit: 40, projectile17mm: 40 },
      }],
    };
    const tickBytes = encodeEnvelope({ matchTick: tick });
    const roundTripped = decodeEnvelope(tickBytes).matchTick!;
    expect(roundTripped.stage).toBe(0);
    expect(roundTripped.phaseRemainingSeconds).toBe(0);
    expect(roundTripped.robots?.[0]).toMatchObject({
      robotId: 3,
      hp: 0,
      chassisPowerLimitWatts: 65535,
      rfidMask1: 0x15,
      rfidMask2: 0x03,
      customOverrideMask: 0x07,
      damageBreakdown: { armorHit: 40, projectile17mm: 40 },
    });

    // 4. PropPoseState preserves #104 fields (energy, outpost kinematics, 9-axis tech core joints).
    const propBytes = encodeEnvelope({
      propOverride: {
        arenaEpoch: 2,
        state: {
          team: 1,
          device: FieldDevice.CORE,
          operation: FieldOperation.EDIT,
          revision: 5,
          energyTeam: 1,
          energyLitMask: 0b10101,
          energyLockedMask: 0b00100,
          outpostSpeedRadS: 0.8,
          outpostAngleRad: 0.75,
          coreTurnDeg: 15,
          coreShoulderDeg: 25,
          coreElbowDeg: -30,
          coreWristDeg: 12,
          coreYawDeg: 45,
          coreSpinDeg: 90,
          coreRollDeg: -10,
          coreLiftMm: 120,
          corePitchDeg: 5,
        },
      },
    });
    const decodedProp = decodeEnvelope(propBytes).propOverride!.state!;
    expect(decodedProp).toMatchObject({
      team: 1,
      device: FieldDevice.CORE,
      revision: 5,
      energyTeam: 1,
      energyLitMask: 0b10101,
      energyLockedMask: 0b00100,
      coreTurnDeg: 15,
      coreLiftMm: 120,
      corePitchDeg: 5,
    });
    expect(decodedProp.outpostSpeedRadS).toBeCloseTo(0.8, 5);
    expect(decodedProp.outpostAngleRad).toBeCloseTo(0.75, 5);
  });
});

describe('Issue #108 — Solo Zero-Worker Lifecycle, Monotonic Clock & RoomMatchSync', () => {
  it('spawns ZERO Blob Workers or fallback timers in solo mode, starts them only in a room, and cleans them up on leave', async () => {
    const terminated = vi.fn();
    class FakeWorker {
      onmessage: ((e: unknown) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      terminate = terminated;
    }
    const workerSpy = vi.fn(() => new FakeWorker());
    const createUrlSpy = vi.fn(() => 'blob:mock-worker');
    const revokeUrlSpy = vi.fn();
    vi.stubGlobal('Worker', workerSpy);
    vi.stubGlobal('URL', { ...URL, createObjectURL: createUrlSpy, revokeObjectURL: revokeUrlSpy });
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

    const bus = createRoomBus();
    let mono = 1000;
    const identity = new IdentityService({ storage: new MemoryStorage() });
    await identity.createIdentity('SoloHost');
    const mp = new UnifiedMultiplayerManager({
      identityService: identity, localEngineClient: new LocalEngineClient(), network: bus, nowFn: () => mono,
    });
    const session = new WebLocalSession({ enableWasmWorker: false });
    const bridge = new MultiplayerSessionBridge(mp, session, {
      nowFn: () => mono, enableFallbackTimer: true,
    });
    disposables.push(async () => { bridge.stop(); session.dispose(); await mp.dispose(); });

    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
    const intervalsBeforeStart = setIntervalSpy.mock.calls.length;
    bridge.start();

    // Solo mode: ZERO workers and ZERO fallback intervals created!
    expect(bridge.isBound()).toBe(false);
    expect(workerSpy).not.toHaveBeenCalled();
    expect(createUrlSpy).not.toHaveBeenCalled();
    expect(setIntervalSpy.mock.calls.length).toBe(intervalsBeforeStart);

    // Entering a room binds the fallback timer; leaving tears it down cleanly.
    await mp.hostRoom({
      roomCode: '654321', arenaId: 'rmuc2027_7v7', venueId: 'shenzhen_bay_sports_center_gymnasium',
      roomName: 'SoloToRoom', robotId: 3, broadcastInLobby: false,
    });
    expect(bridge.isBound()).toBe(true);
    expect(workerSpy).toHaveBeenCalledTimes(1);

    await mp.leaveRoom();
    expect(bridge.isBound()).toBe(false);
    expect(terminated).toHaveBeenCalledTimes(1);
    expect(revokeUrlSpy).toHaveBeenCalledTimes(1);
  });

  it('survives a 10 s NTP Date.now() rollback using monotonic timing while keeping MatchTick.serverUnixMs on wall clock', async () => {
    const bus = createRoomBus();
    let mono = 5000;
    let wall = 1_750_000_010_000;
    const identity = new IdentityService({ storage: new MemoryStorage() });
    await identity.createIdentity('ClockHost');
    const mp = new UnifiedMultiplayerManager({
      identityService: identity, localEngineClient: new LocalEngineClient(), network: bus, nowFn: () => mono,
    });
    const session = new WebLocalSession({ enableWasmWorker: false });
    const bridge = new MultiplayerSessionBridge(mp, session, {
      nowFn: () => mono, wallNowFn: () => wall, enableFallbackTimer: false,
    });
    disposables.push(async () => { bridge.stop(); session.dispose(); await mp.dispose(); });

    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
    bridge.start();
    await mp.hostRoom({
      roomCode: '112233', arenaId: 'rmuc2027_7v7', venueId: 'shenzhen_bay_sports_center_gymnasium',
      roomName: 'MonoClock', robotId: 3, broadcastInLobby: false,
    });

    const ticks: MatchTickMsg[] = [];
    const publishSpy = vi.spyOn(mp, 'publishAuthoritativeMatchTick').mockImplementation((tick) => {
      ticks.push(tick);
      return true;
    });

    bridge.pumpNow(mono, true);
    expect(ticks).toHaveLength(1);
    expect(ticks[0].serverUnixMs).toBe(1_750_000_010_000);

    // Wall clock jumps BACKWARD by 10 seconds while monotonic clock advances +600 ms (past 2 Hz idle tick bucket).
    wall -= 10_000;
    mono += 600;
    bridge.pumpNow(mono, false);
    expect(publishSpy).toHaveBeenCalledTimes(2);
    expect(ticks[1].serverUnixMs).toBe(1_750_000_000_000);
  });

  it('syncs WELCOME { props: [] } to clear stale guest props and avoids JSON.stringify during syncRoomMeta', async () => {
    const bus = createRoomBus();
    let mono = 10_000;
    const makePeer = async (name: string) => {
      const identity = new IdentityService({ storage: new MemoryStorage() });
      await identity.createIdentity(name);
      const mp = new UnifiedMultiplayerManager({
        identityService: identity, localEngineClient: new LocalEngineClient(), network: bus, nowFn: () => mono,
      });
      const session = new WebLocalSession({ enableWasmWorker: false });
      const bridge = new MultiplayerSessionBridge(mp, session, { nowFn: () => mono, enableFallbackTimer: false });
      disposables.push(async () => { bridge.stop(); session.dispose(); await mp.dispose(); });
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', name === 'host' ? 3 : 103);
      bridge.start();
      return { mp, session, bridge };
    };

    const host = await makePeer('host');
    const guest = await makePeer('guest');
    await host.mp.hostRoom({
      roomCode: '445566', arenaId: 'rmuc2027_7v7', venueId: 'shenzhen_bay_sports_center_gymnasium',
      roomName: 'PropsSync', robotId: 3, broadcastInLobby: false,
    });
    await guest.mp.joinRoomByCode('445566');
    await flushBus();

    // Seed an edited prop on both peers.
    host.mp.publishAuthoritativePropOverride({
      team: 1,
      device: FieldDevice.BASE,
      operation: FieldOperation.EDIT,
      revision: 1,
      baseOpening: 0.75,
    });
    await flushBus();
    expect(guest.mp.getSnapshot().propStates).toHaveLength(1);

    // Guest leaves while prop was hydrated, host resets props to empty, guest reconnects receiving WELCOME { props: [] }.
    const hydrateSpy = vi.spyOn(guest.session, 'hydrateFromPropStates');
    const stringifySpy = vi.spyOn(JSON, 'stringify');

    await guest.mp.leaveRoom();
    host.mp.syncAuthoritativePropStates([]);
    expect(host.mp.getSnapshot().propStates).toEqual([]);

    stringifySpy.mockClear();
    hydrateSpy.mockClear();
    await guest.mp.joinRoomByCode('445566');
    await flushBus();

    expect(guest.mp.getSnapshot().propStates).toEqual([]);
    expect(hydrateSpy).toHaveBeenCalledWith([]);
    // syncRoomMeta must not call JSON.stringify on formations or props.
    const metaStringifies = stringifySpy.mock.calls.filter(([arg]) =>
      arg && typeof arg === 'object' && ('red' in (arg as Record<string, unknown>) || Array.isArray(arg)),
    );
    expect(metaStringifies).toEqual([]);
  });
});

describe('Issue #108 — RoomActions Throttle & Arena/Round Fencing', () => {
  it('throttles rapid public lobby visibility toggles, preserves unchanged refs, and reports frozen state', async () => {
    vi.useFakeTimers();
    const bus = createRoomBus();
    const published: Array<unknown> = [];
    const customNetwork = {
      ...bus,
      directory: () => {
        const inner = bus.directory();
        return {
          startDiscovery: (cb: (rooms: RoomDirectoryEntry[]) => void) => inner.startDiscovery(cb),
          publishRoom: (entry: RoomDirectoryEntry | null) => {
            published.push(entry);
            inner.publishRoom(entry);
          },
          refreshNow: () => inner.refreshNow(),
          stop: () => inner.stop(),
        };
      },
    };
    const identity = new IdentityService({ storage: new MemoryStorage() });
    await identity.createIdentity('ToggleHost');
    const mp = new UnifiedMultiplayerManager({
      identityService: identity, localEngineClient: new LocalEngineClient(), network: customNetwork,
      nowFn: () => Date.now(),
    });
    disposables.push(async () => { await mp.dispose(); });

    await mp.hostRoom({
      roomCode: '778899', arenaId: 'rmuc2027_7v7', venueId: 'shenzhen_bay_sports_center_gymnasium',
      roomName: 'ToggleTest', robotId: 3, broadcastInLobby: false,
    });
    published.length = 0;

    const snapBefore = mp.getSnapshot();
    // 1. No-op toggle does nothing and emits zero MQTT publishes.
    expect(mp.setRoomAccess({ allowJoin: true, publicVisible: false })).toMatchObject({
      applied: false, reason: 'unchanged', publicVisible: false,
    });
    expect(published).toHaveLength(0);

    // 2. Rapid burst of 5 toggles (true/false/true/false/true):
    //    First publish and first withdraw execute immediately (privacy-first dual budget),
    //    then subsequent rapid flapping within 500 ms is throttled & coalesced to 1 trailing publish!
    mp.setRoomAccess({ publicVisible: true });
    mp.setRoomAccess({ publicVisible: false });
    mp.setRoomAccess({ publicVisible: true });
    mp.setRoomAccess({ publicVisible: false });
    mp.setRoomAccess({ publicVisible: true });
    expect(published).toHaveLength(2);
    expect(published[0]).toMatchObject({ roomCode: '778899' });
    expect(published[1]).toBeNull();
    expect(mp.getSnapshot().publicVisible).toBe(true);
    // Unchanged collections keep exact object references (no unnecessary cloning).
    expect(mp.getSnapshot().members).toBe(snapBefore.members);
    expect(mp.getSnapshot().rules).toBe(snapBefore.rules);
    expect(mp.getSnapshot().startingFormations).toBe(snapBefore.startingFormations);

    vi.advanceTimersByTime(500);
    expect(published).toHaveLength(3);
    expect(published[2]).toMatchObject({ roomCode: '778899' });

    // 3. Frozen mutations surface explicit error and return applied: false instead of silent drop.
    vi.spyOn(mp, 'isMutationFrozen').mockReturnValue(true);
    const frozenRes = mp.setRoomAccess({ publicVisible: false });
    expect(frozenRes).toMatchObject({ applied: false, reason: 'frozen', publicVisible: true });
    expect(mp.getSnapshot().lastError).toBe(ROOM_MUTATION_FROZEN_ERROR);
  });

  it('enforces arena & round fencing on RefereeCommand and all 8 PlayerActions, sanitizes admin formations, and validates set-base-shield floats', async () => {
    // 1. set-base-shield float guard
    expect(encodeRefereeCommandAction('set-base-shield', 1, 1.5)).toEqual({ action: RefereeWireAction.SetBaseShield, targetId: 1, value: 1 });
    expect(encodeRefereeCommandAction('set-base-shield', 1, 0)).toEqual({ action: RefereeWireAction.SetBaseShield, targetId: 1, value: 0 });
    expect(encodeRefereeCommandAction('set-base-shield', 1, Number.NaN)).toEqual({ action: RefereeWireAction.SetBaseShield, targetId: 1 });
    expect(encodeRefereeCommandAction('set-base-shield', 1, Number.POSITIVE_INFINITY)).toEqual({ action: RefereeWireAction.SetBaseShield, targetId: 1 });

    // 2. Host + guest fencing check across RefereeCommand and all 8 PlayerActions
    const bus = createRoomBus();
    let mono = 10_000;
    const makePeer = async (name: string, robotId: number) => {
      const identity = new IdentityService({ storage: new MemoryStorage() });
      await identity.createIdentity(name);
      const mp = new UnifiedMultiplayerManager({
        identityService: identity, localEngineClient: new LocalEngineClient(), network: bus, nowFn: () => mono,
      });
      const session = new WebLocalSession({ enableWasmWorker: false });
      const bridge = new MultiplayerSessionBridge(mp, session, { nowFn: () => mono, enableFallbackTimer: false });
      disposables.push(async () => { bridge.stop(); session.dispose(); await mp.dispose(); });
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', robotId);
      bridge.start();
      return { mp, session, bridge, uid: mp.getSelfPeerId() };
    };

    const host = await makePeer('host', 3);
    const guest = await makePeer('guest', 103);
    await host.mp.hostRoom({
      roomCode: '334455', arenaId: 'rmuc2027_7v7', venueId: 'shenzhen_bay_sports_center_gymnasium',
      roomName: 'FenceTest', robotId: 3, broadcastInLobby: false,
      rules: { ...DEFAULT_LOBBY_RULES, allowManualSentryControl: true },
    });
    await guest.mp.joinRoomByCode('334455');
    expect(guest.mp.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
    await flushBus();
    expect(host.mp.setMemberAdmin(guest.uid, true)).toBe(true);
    await flushBus();

    // Admin startingFormations sanitization via configurationPatch
    const poisoned = { red: [{ robotId: 999, slotIndex: -5 }], blue: null } as unknown as ReturnType<typeof createDefaultMatchFormations>;
    const patched = configurationPatch(host.mp.getSnapshot(), { mapId: 0, startingFormations: poisoned }, false);
    expect(patched?.startingFormations).toBeDefined();
    expect(patched?.startingFormations?.red).toEqual(createDefaultMatchFormations().red);

    // Stale mapId / stale resetSequence on RefereeCommand is rejected!
    const applyRefSpy = vi.spyOn(host.session, 'applyRefereeCommand');
    const curEpoch = Math.max(host.mp.getArenaEpoch(), host.session.getMonotonicResetSequence());
    guest.mp.sendEnvelope({
      refereeCmd: { action: RefereeWireAction.StartMatch, mapId: 1, resetSequence: curEpoch },
    }, host.uid);
    guest.mp.sendEnvelope({
      refereeCmd: { action: RefereeWireAction.StartMatch, mapId: 0, resetSequence: curEpoch + 9 },
    }, host.uid);
    await flushBus();
    expect(applyRefSpy).not.toHaveBeenCalled();

    // Matching mapId & resetSequence is accepted!
    guest.mp.sendEnvelope({
      refereeCmd: { action: RefereeWireAction.StartMatch, mapId: 0, resetSequence: curEpoch },
    }, host.uid);
    await flushBus();
    expect(applyRefSpy).toHaveBeenCalledTimes(1);

    // All 8 non-overpower/non-sentry PlayerActions rejected when mapId or resetSequence is stale!
    const refEngine = host.session.getRefereeEngine();
    const buyAmmoSpy = vi.spyOn(refEngine, 'buyAmmo');
    const buyHpSpy = vi.spyOn(refEngine, 'buyRemoteHealth');
    const beginRespawnSpy = vi.spyOn(refEngine, 'beginRespawn');
    const respawnOutsideSpy = vi.spyOn(refEngine, 'respawnOutsideMatch');
    const buyRespawnSpy = vi.spyOn(refEngine, 'buyRespawn');
    const setPerfSpy = vi.spyOn(refEngine, 'setPerformance');
    const triggerRuneSpy = vi.spyOn(refEngine, 'triggerPowerRune');
    const selectRuneSpy = vi.spyOn(refEngine, 'selectPracticeRune');

    const allEightActions = [
      PlayerActionType.BUY_AMMO,
      PlayerActionType.BUY_HP,
      PlayerActionType.CONFIRM_RESPAWN,
      PlayerActionType.BUY_RESPAWN,
      PlayerActionType.SELECT_PERFORMANCE,
      PlayerActionType.REMOTE_AMMO,
      PlayerActionType.TRIGGER_POWER_RUNE,
      PlayerActionType.SELECT_PRACTICE_RUNE,
    ];
    for (const action of allEightActions) {
      guest.mp.sendEnvelope({
        playerAction: { action, robotId: 103, amount: 10, mapId: 2, resetSequence: curEpoch },
      }, host.uid);
      guest.mp.sendEnvelope({
        playerAction: { action, robotId: 103, amount: 10, mapId: 0, resetSequence: curEpoch + 1 },
      }, host.uid);
    }
    // Invalid BUY_AMMO / REMOTE_AMMO non-zero amounts (-5, -1, 999999) rejected even on current epoch!
    for (const badAmount of [-5, -1, 999999]) {
      guest.mp.sendEnvelope({
        playerAction: { action: PlayerActionType.BUY_AMMO, robotId: 103, amount: badAmount, mapId: 0, resetSequence: curEpoch },
      }, host.uid);
      guest.mp.sendEnvelope({
        playerAction: { action: PlayerActionType.REMOTE_AMMO, robotId: 103, amount: badAmount, mapId: 0, resetSequence: curEpoch },
      }, host.uid);
    }
    await flushBus();

    expect(buyAmmoSpy).not.toHaveBeenCalled();
    expect(buyHpSpy).not.toHaveBeenCalled();
    expect(beginRespawnSpy).not.toHaveBeenCalled();
    expect(respawnOutsideSpy).not.toHaveBeenCalled();
    expect(buyRespawnSpy).not.toHaveBeenCalled();
    expect(setPerfSpy).not.toHaveBeenCalled();
    expect(triggerRuneSpy).not.toHaveBeenCalled();
    expect(selectRuneSpy).not.toHaveBeenCalled();
  });
});

describe('Issue #108 — Security, Identity Persistence, Directory & Edge Caching', () => {
  it('rejects Ed25519 low-order / torsion public keys even with forged (R=(0,1), s=0) signatures', () => {
    const forgedSig = new Uint8Array(64);
    forgedSig[0] = 1; // R = (0, 1) identity point, s = 0
    const msg = new TextEncoder().encode('simmaster-join-challenge');

    const lowOrderPubKeys = [
      // Identity point (0, 1)
      Uint8Array.from([1, ...new Array(31).fill(0)]),
      // Order-2 point (0, p - 1) = (0, 2^255 - 20)
      Uint8Array.from([0xec, ...new Array(30).fill(0xff), 0x7f]),
      // Order-4 points: y = 0, sign bit 0 and 1
      Uint8Array.from(new Array(32).fill(0)),
      Uint8Array.from([...new Array(31).fill(0), 0x80]),
      // Order-8 points (canonical RFC 8032 small-order encodings)
      Uint8Array.from([
        0xc7, 0x17, 0x6a, 0x70, 0x3d, 0x4d, 0xd8, 0x4f, 0xba, 0x3c, 0x0b, 0x76, 0x0d, 0x10, 0x67, 0x0f,
        0x2a, 0x20, 0x53, 0xfa, 0x2c, 0x39, 0xcc, 0xc6, 0x4e, 0xc7, 0xfd, 0x77, 0x92, 0xac, 0x03, 0x7a,
      ]),
      Uint8Array.from([
        0x26, 0xe8, 0x95, 0x8f, 0xc2, 0xb2, 0x27, 0xb0, 0x45, 0xc3, 0xf4, 0x89, 0xf2, 0xef, 0x98, 0xf0,
        0xd5, 0xdf, 0xac, 0x05, 0xd3, 0xc6, 0x33, 0x39, 0xb1, 0x38, 0x02, 0x88, 0x6d, 0x53, 0xfc, 0x05,
      ]),
    ];

    for (const badPub of lowOrderPubKeys) {
      expect(ed25519Verify(forgedSig, msg, badPub)).toBe(false);
    }

    // Valid prime-order key still verifies cleanly.
    const seed = new Uint8Array(32).fill(7);
    const publicKey = ed25519GetPublicKey(seed);
    const signature = ed25519Sign(msg, seed);
    expect(ed25519Verify(signature, msg, publicKey)).toBe(true);
  });

  it('caps share code relay hints to MAX_SHARE_CODE_RELAYS and enforces MAX_SHARE_CODE_LENGTH', () => {
    const sixRelays = Array.from({ length: 6 }, (_, i) => `wss://relay${i}.example.com/mqtt`);
    const encoded = encodeRoomShareCode('123456', { mqtt: sixRelays });
    const parsed = parseRoomShareCode(encoded);
    expect(parsed?.customMqttRelays).toHaveLength(MAX_SHARE_CODE_RELAYS);

    // Manually crafted share code with > MAX_SHARE_CODE_RELAYS is rejected!
    const tooManyPayload = btoa(JSON.stringify(sixRelays)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(parseRoomShareCode(`SMROOM-123456-${tooManyPayload}`)).toBeNull();

    // Oversized share code > MAX_SHARE_CODE_LENGTH is rejected!
    expect(parseRoomShareCode(`SMROOM-123456-${'A'.repeat(MAX_SHARE_CODE_LENGTH)}`)).toBeNull();
  });

  it('awaits IndexedDB Vault persistence before createIdentity resolves', async () => {
    const store = new Map<string, unknown>();
    let resolvePut!: () => void;
    let putCompleted = false;
    const delayedIdb = {
      open: () => {
        const db = {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => ({}),
          transaction: () => {
            const tx: {
              oncomplete: (() => void) | null;
              onerror: (() => void) | null;
              onabort: (() => void) | null;
              objectStore: () => {
                put: (entry: { id: string }) => void;
                get: (key: string) => { onsuccess: (() => void) | null; result?: unknown };
              };
            } = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore: () => ({
                put: (entry: { id: string }) => {
                  store.set(entry.id, entry);
                  new Promise<void>((r) => { resolvePut = r; }).then(() => {
                    putCompleted = true;
                    tx.oncomplete?.();
                  });
                },
                get: (key: string) => {
                  const req: { onsuccess: (() => void) | null; result?: unknown } = { onsuccess: null, result: store.get(key) };
                  queueMicrotask(() => req.onsuccess?.());
                  return req;
                },
              }),
            };
            return tx;
          },
          close: () => {},
        };
        const openReq: { result: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null; onupgradeneeded: (() => void) | null } = {
          result: db, onsuccess: null, onerror: null, onupgradeneeded: null,
        };
        queueMicrotask(() => openReq.onsuccess?.());
        return openReq;
      },
    } as unknown as IDBFactory;

    const svc = new IdentityService({ storage: new MemoryStorage(), indexedDB: delayedIdb });
    let finished = false;
    const createPromise = svc.createIdentity('AwaitVault').then((rec) => {
      finished = true;
      return rec;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(putCompleted).toBe(false);
    expect(finished).toBe(false);

    resolvePut();
    const created = await createPromise;
    expect(putCompleted).toBe(true);
    expect((await loadIdentityFromVault({ indexedDB: delayedIdb }))?.publicPlayerId).toBe(created.publicPlayerId);
  });

  it('removes foreign-version rooms on empty-payload MQTT withdrawal and deduplicates %2B/%2b encodings', () => {
    vi.useFakeTimers({ toFake: ['performance', 'setInterval', 'clearInterval'] });
    const directory = new MqttLobbyDirectory([]);
    const receive = (directory as unknown as { receive: (t: string, b: Uint8Array) => void }).receive;
    const seen: Array<Array<{ roomCode: string; protocolVersion: string }>> = [];
    directory.startDiscovery((rooms) => { seen.push(rooms.map(r => ({ roomCode: r.roomCode, protocolVersion: r.protocolVersion }))); });
    disposables.push(() => directory.stop());

    const parseSpy = vi.spyOn(JSON, 'parse');
    receive('simmaster/v1/lobby/v9.9.9%2Bbuild1/654321', Uint8Array.of(1, 2, 3));
    receive('simmaster/v1/lobby/v9.9.9%2bbuild1/654321', Uint8Array.of(4, 5, 6));
    expect(parseSpy).not.toHaveBeenCalled();
    expect(seen.at(-1)).toEqual([{ roomCode: '654321', protocolVersion: 'v9.9.9+build1' }]);

    // Empty-payload withdrawal MUST remove the foreign-version room (never resurrect/extend TTL)!
    receive('simmaster/v1/lobby/v9.9.9%2Bbuild1/654321', new Uint8Array());
    expect(seen.at(-1)).toEqual([]);
    // Empty withdrawal for a non-existent foreign room must NOT resurrect it!
    receive('simmaster/v1/lobby/v8.8.8/999999', new Uint8Array());
    expect(seen.at(-1)).toEqual([]);
    expect(parseSpy).not.toHaveBeenCalled();
    expect(APP_VERSION).toBeTruthy();
  });

  it('SiteStats uses O(1) counters on cold start (zero COUNT(DISTINCT) rescans) and GET /api/stats hits Cloudflare Edge Cache', async () => {
    const db = new DatabaseSync(':memory:');
    disposables.push(() => db.close());
    const queries: string[] = [];
    const exec = vi.fn((query: string, ...bindings: (string | number)[]) => {
      queries.push(query);
      const rows = db.prepare(query).all(...bindings);
      return { one: () => rows[0] as Record<string, number>, toArray: () => rows as Record<string, string>[] };
    });
    const storage = { sql: { exec } };

    // First boot initializes counters table and records 2 unique visitors.
    let obj = new SiteStats({ storage });
    const fetchSpy = vi.fn((req: Request) => obj.fetch(req));
    const env = { SITE_STATS: { idFromName: String, get: () => ({ fetch: fetchSpy }) } };

    await onStatsRequest({
      request: new Request('https://simmaster.app/api/stats', {
        method: 'POST', headers: { 'CF-Connecting-IP': '192.0.2.10', 'X-Stats-Client': crypto.randomUUID() },
      }),
      env,
    });
    await onStatsRequest({
      request: new Request('https://simmaster.app/api/stats', {
        method: 'POST', headers: { 'CF-Connecting-IP': '192.0.2.11', 'X-Stats-Client': crypto.randomUUID() },
      }),
      env,
    });

    // Cold restart MUST read the O(1) counters table and run ZERO COUNT(DISTINCT hash) scans!
    queries.length = 0;
    obj = new SiteStats({ storage });
    expect(queries.some((q) => q.includes('COUNT(DISTINCT'))).toBe(false);
    expect(queries.some((q) => q.includes('FROM counters'))).toBe(true);

    // Mock Cloudflare Edge Cache (`caches.default`) and verify GET hits cache while POST bypasses it.
    const cacheMap = new Map<string, Response>();
    const defaultCache = {
      match: vi.fn(async (key: Request) => cacheMap.get(key.url)?.clone()),
      put: vi.fn(async (key: Request, res: Response) => { cacheMap.set(key.url, res.clone()); }),
    };
    vi.stubGlobal('caches', { default: defaultCache });

    fetchSpy.mockClear();
    const waitPromises: Promise<unknown>[] = [];
    const waitUntil = (p: Promise<unknown>) => { waitPromises.push(p); };

    const get1 = await onStatsRequest({ request: new Request('https://simmaster.app/api/stats'), env, waitUntil });
    await Promise.all(waitPromises);
    expect(get1.status).toBe(200);
    expect(await get1.json()).toEqual({ online: 0, todayDau: 2, totalUniqueVisitors: 2 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Second GET hits Edge Cache -> DO is NOT invoked again!
    const get2 = await onStatsRequest({ request: new Request('https://simmaster.app/api/stats'), env, waitUntil });
    expect(get2.status).toBe(200);
    expect(await get2.json()).toEqual({ online: 0, todayDau: 2, totalUniqueVisitors: 2 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // POST always bypasses Edge Cache and reaches DO with Cache-Control: no-store.
    const postRes = await onStatsRequest({
      request: new Request('https://simmaster.app/api/stats', {
        method: 'POST', headers: { 'CF-Connecting-IP': '192.0.2.12', 'X-Stats-Client': crypto.randomUUID() },
      }),
      env,
      waitUntil,
    });
    expect(postRes.headers.get('Cache-Control')).toBe('no-store');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
