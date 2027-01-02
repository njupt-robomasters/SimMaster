import { describe, expect, it } from 'vitest';
import { IdentityService } from '@/identity/IdentityService';
import { passwordHash, signJoin, validateJoin } from '../multiplayer/join';
import { ParticipantPresence } from '../multiplayer/ParticipantPresence';
import {
  APP_VERSION,
  AmmoType,
  JoinRejectCode, MembershipEndCode, SeatRejectCode, getProtoRoot,
  ProtoVersionMismatchError,
  RoomCommandKind,
  decodeEnvelope,
  encodeEnvelope,
  getChannelForEnvelope,

  type NetEnvelopePayload,
} from '../ProtoCodec';
import { decodePackedJointAngles, encodePackedJointAngles } from '../remotePosePacking';

describe('ProtoCodec (simmaster.NetEnvelope wire codec)', () => {
  it('scopes participant notices and sight updates to the six-digit room code', () => {
    const root = getProtoRoot();
    expect(root.lookupType('simmaster.ParticipantNotice').fields.roomCode.id).toBe(7);
    expect(root.lookupType('simmaster.SightState').fields.roomCode.id).toBe(4);
    const roomCode = '001122';
    expect(decodeEnvelope(encodeEnvelope({ sightState: { roomCode } })).sightState?.roomCode).toBe(roomCode);
    const notice = decodeEnvelope(encodeEnvelope({ presence: {
      type: 'participant_presence', kind: 'lost', roomCode, authorityEpoch: 3, serial: 1,
      uid: 'pilot', displayName: 'Pilot', robotId: 3, profileId: 'wheel_leg', joinSeq: 2,
    } })).presence!;
    const presence = new ParticipantPresence();
    expect(presence.accept(notice, '123456', 3)).toBe(false);
    expect(presence.accept(notice, roomCode, 3)).toBe(true);
    expect(presence.accept(notice, roomCode, 3)).toBe(false);
  });

  it('preserves update intent and arena epoch presence, including explicit false and zero', () => {
    const vectors: [string, NetEnvelopePayload][] = [
      ['BA020408016000', { updateConfig: { mapId: 1, changeMap: false } }],
      ['BA02026001', { updateConfig: { changeMap: true } }],
      ['BA02020801', { updateConfig: { mapId: 1 } }],
      ['C201021800', { propOverride: { arenaEpoch: 0 } }],
      ['C20100', { propOverride: {} }],
    ];
    for (const [hex, payload] of vectors) {
      const bytes = Uint8Array.from(hex.match(/../g)!, pair => parseInt(pair, 16));
      expect(Array.from(encodeEnvelope(payload))).toEqual(Array.from(bytes));
      const decoded = decodeEnvelope(bytes);
      expect(decoded.updateConfig?.changeMap).toBe(payload.updateConfig?.changeMap);
      expect(decoded.propOverride?.arenaEpoch).toBe(payload.propOverride?.arenaEpoch);
    }
  });

  it('keeps measured shots and spectator alerts on the same side of 16.5 m/s on the wire', () => {
    const muzzleVel = { x: 16.377011502081814, y: 2.0108441661849334 };
    const shot = Uint8Array.from('BA011D2A120940A867D38360304011F5EE587735160040510000000000803040'.match(/../g)!, pair => parseInt(pair, 16));
    expect(encodeEnvelope({ fireShot: { muzzleVel, measuredSpeedMps: 16.5 } })).toEqual(shot);
    const velocity = decodeEnvelope(shot).fireShot!.muzzleVel!;
    expect(Math.hypot(velocity.x!, velocity.y!)).toBe(16.5);
    expect(Math.hypot(Math.fround(velocity.x!), Math.fround(velocity.y!))).toBeGreaterThan(16.5);
    const sight = Uint8Array.from('B20309312A7FAD0100803040'.match(/../g)!, pair => parseInt(pair, 16));
    expect(encodeEnvelope({ sightState: { muzzleSpeed: 16.5000001 } })).toEqual(sight);
    expect(decodeEnvelope(sight).sightState?.muzzleSpeed).toBe(16.5000001);
  });

  it('shares the sparse terrain checkpoint and distinct buff origins across clients', () => {
    const terrain = { awards: 9, lastCard: -34, startCard: 33, elapsed: 0.625, middle: true, roadCooldown: 11.25 };
    const matchTick = {
      robots: [{ robotId: 103, terrain }],
      robotBuffs: [{ robotId: 103, sourceId: 2 }, { robotId: 103, customSource: 'custom' }],
    };
    const bytes = Uint8Array.from('9A03357A1F08679A041A08091043184221000000000000E43F28013100000000008026408201040867480282010A08675206637573746F6D'.match(/../g)!, pair => parseInt(pair, 16));
    expect(encodeEnvelope({ matchTick })).toEqual(bytes);
    expect(decodeEnvelope(bytes).matchTick).toMatchObject(matchTick);
  });

  it('shares credited tiers, sentry minutes, XP tenths and the next cooling step across clients', () => {
    const matchTick = {
      robots: [{ robotId: 7, experienceTenths: 7, sentryMinutesCollected: 3 }],
      red: { compensationSteps: 2 }, blue: { compensationSteps: 1 }, heatAccumulator: 0.0625,
    };
    const bytes = Uint8Array.from('9A031E7A080807E80107880303BA01026802C201026801A903000000000000B03F'.match(/../g)!, pair => parseInt(pair, 16));
    expect(encodeEnvelope({ matchTick })).toEqual(bytes);
    expect(decodeEnvelope(bytes).matchTick).toMatchObject(matchTick);
  });

  it('distinguishes the capped buyback limit from its base value during host migration', () => {
    const robot = { respawnPowerBoost: 2.5, chassisPowerLimitWatts: 200, respawnCount: 2, baseChassisPowerLimitWatts: 110 };
    const bytes = Uint8Array.from('9A03167A1481020000000000000440F803C80188040290046E'.match(/../g)!, pair => parseInt(pair, 16));
    expect(encodeEnvelope({ matchTick: { robots: [robot] } })).toEqual(bytes);
    expect(decodeEnvelope(bytes).matchTick?.robots?.[0]).toMatchObject(robot);
  });

  it('preserves map and match identity and strict hit thresholds on the wire', () => {
    const identity = { mapId: 2, resetSequence: 0x1_0000_0001 };
    const impactSpeed = 8 + 2 ** -47, flightTimeS = 0.05 - 2 ** -50;
    const hit = { ...identity, impactSpeed, flightTimeS };
    expect(decodeEnvelope(encodeEnvelope({ hitReport: hit })).hitReport).toMatchObject(hit);
    expect(decodeEnvelope(encodeEnvelope({ fireShot: identity })).fireShot).toMatchObject(identity);
    const order = { ...identity, action: 10, amount: 1 << 24, robotId: 7 };
    expect(decodeEnvelope(encodeEnvelope({ playerAction: order })).playerAction).toMatchObject(order);
    const fields = getProtoRoot().lookupType('simmaster.HitReport').fields;
    expect([fields.impactSpeed.id, fields.flightTimeS.id]).toEqual([14, 15]);
    expect([fields.impactSpeed.type, fields.flightTimeS.type]).toEqual(['double', 'double']);
  });

  it('distinguishes outpost stoppage at the opening instant from an outpost still operating', () => {
    const matchTick = { red: { outpostStoppedAt: 0 }, blue: { control: 1 } };
    const tick = decodeEnvelope(encodeEnvelope({ matchTick })).matchTick!;
    expect(tick.red?.outpostStoppedAt).toBe(0);
    expect(tick.blue?.outpostStoppedAt).toBeUndefined();
  });

  it('preserves the ammunition type in a Ch1 floor contact without a Ch2 shot', () => {
    const payload = { restingShots: { contacts: [{ shooterId: 103, shotId: 1, ammoType: AmmoType.AMMO_42MM }] } };
    const bytes = Uint8Array.from('F201080A06086710012801'.match(/../g)!, pair => parseInt(pair, 16));
    expect(Array.from(encodeEnvelope(payload))).toEqual(Array.from(bytes));
    expect(decodeEnvelope(bytes)).toMatchObject(payload);
  });

  it('binds the Ed25519 JOIN to both sessions and validates admission synchronously', async () => {
    const identity = await new IdentityService().createIdentity('Pilot');
    const room = { code: '012345', pwdHash: passwordHash('012345', '联机'), allow: true, kicked: false };
    const join = signJoin(identity, room.pwdHash, room.code, 'host', 'guest');
    const decoded = decodeEnvelope(encodeEnvelope({ join })).join!;
    expect(Object.keys(decoded).sort()).toEqual(['appVersion', 'name', 'pubKey', 'pwdHash', 'sig']);
    expect(decoded).toEqual(join);
    expect(decoded.appVersion).toBe(APP_VERSION);
    const check = (data = decoded, target = room, host = 'host', guest = 'guest', uid = identity.publicPlayerId) =>
      validateJoin(data, uid, host, guest, target);
    expect(check()).toBe(JoinRejectCode.NONE);
    expect(check(join, room, 'other')).toBe(JoinRejectCode.INVALID_IDENTITY);
    expect(check(join, room, 'host', 'other')).toBe(JoinRejectCode.INVALID_IDENTITY);
    expect(check(join, room, 'host', 'guest', '1234-5678-9012')).toBe(JoinRejectCode.INVALID_IDENTITY);
    expect(check(join, { ...room, code: '999999' })).toBe(JoinRejectCode.INVALID_IDENTITY);
    expect(check({ ...join, sig: '!'.repeat(86) })).toBe(JoinRejectCode.INVALID_IDENTITY);
    expect(check({ ...join, name: '' })).toBe(JoinRejectCode.INVALID_IDENTITY);
    expect(check({ ...join, pwdHash: '' })).toBe(JoinRejectCode.WRONG_PASSWORD);
    expect(check(join, { ...room, kicked: true })).toBe(JoinRejectCode.MEMBERSHIP_ENDED);
    expect(check(join, { ...room, allow: false })).toBe(JoinRejectCode.ROOM_LOCKED);
    expect(check({ ...join, appVersion: '9.9.9' })).toBe(JoinRejectCode.VERSION_MISMATCH);
    expect(() => encodeEnvelope({ join: { ...join, appVersion: '9.9.9' } })).toThrow(ProtoVersionMismatchError);
    expect(passwordHash(room.code)).toBe('');
  });

  it('welcomes with one coherent room snapshot without any local paths, passwords or credentials', () => {
    const root = getProtoRoot();
    for (const type of ['RoomMeta', 'RoomMember']) {
      const fields = Object.keys(root.lookupType('simmaster.' + type).fields).join(' ');
      expect(fields).not.toMatch(/roomPassword|pwdHash|filePath|firmware|simConfig|secret|token|address/i);
      expect(fields).not.toMatch(/localRobotIds|localAssetKey|ecuJson|bodyZip|robotArchive|boardCount/i);
    }
    const welcome = { epoch: 3, roomMeta: { hostUid: 'h', ownerUid: 'o', roomCode: '001122', revision: 5 },
      matchTick: { sequence: 9 }, props: [{ team: 1, device: 2, revision: 3 }] };
    expect(decodeEnvelope(encodeEnvelope({ welcome })).welcome).toMatchObject(welcome);
  });

  it('round-trips MatchTick including robots, negative ammo debt, buffs, territories, and power rune', () => {
    const wire = encodeEnvelope({
      matchTick: {
        stage: 4,
        phaseRemainingSeconds: 235.5,
        redGold: 450,
        blueGold: 320,
        redBaseHp: 5000,
        blueBaseHp: 4250,
        redOutpostHp: 1500,
        blueOutpostHp: 750,
        redScore: 12,
        blueScore: 8,
        sequence: 9012,
        resetSequence: 3,
        currentRound: 1,
        totalRounds: 3,
        serverUnixMs: 1760000000123,
        robots: [
          {
            robotId: 3,
            hp: 200,
            maxHp: 200,
            heatLimit: 240,
            ammoRemaining: -5, // Negative ammo debt deducted on next supply
            reserve: 120,
            level: 2,
            currentHeat: 42.5,
            chassisPowerWatts: 65,
            chassisCutSeconds: 5.0,
            overpowerRemainingSeconds: 2.5,
            online: true,
          },
        ],
        robotBuffs: [
          {
            robotId: 3,
            buffKind: 2,
            value: 1.5,
            remainingSeconds: 15,
            outpostSide: 1,
          },
        ],
        territories: [
          {
            team: 0,
            territoryKind: 1,
            fullOwner: 0,
            temporaryOwner: 1,
            captureProgressSeconds: 4.5,
            fullControlProgressSeconds: 12.0,
            redActive: true,
            blueActive: false,
            highGroundHolder: 1,
          },
        ],
        rune: {
          angle: 1.25,
          direction: -1,
          stopped: false,
          red: { stage: 2, large: true, lit: 0b10101, remaining: 8.5 },
        },
      },
    });

    const decoded = decodeEnvelope(wire);
    expect(decoded.payload).toBe('matchTick');
    expect(decoded.matchTick?.stage).toBe(4);
    expect(decoded.matchTick?.redGold).toBe(450);
    expect(decoded.matchTick?.sequence).toBe(9012);
    expect(decoded.matchTick?.robots?.[0].robotId).toBe(3);
    expect(decoded.matchTick?.robots?.[0].ammoRemaining).toBe(-5);
    expect(decoded.matchTick?.robots?.[0].overpowerRemainingSeconds).toBe(2.5);
    expect(decoded.matchTick?.territories?.[0].temporaryOwner).toBe(1);
    expect(decoded.matchTick?.rune?.direction).toBe(-1);
    expect(decoded.matchTick?.rune?.red?.lit).toBe(0b10101);
  });

  it('round-trips WorldFrame and ClientFrame with packed robot bytes, packed int16 joints, and Z-up ores', () => {
    const packed = new Uint8Array([1, 2, 3, 4, 22, 99, 255, 0, 128, 64]);
    const packedAngles = encodePackedJointAngles([0.45, -0.12, 1.5]);
    const wire = encodeEnvelope({
      worldFrame: {
        serverTimeUs: 9876543210,
        packedRobots: packed,
        mapId: 3,
        manualOverrideMask: 0b101,
        baseOpenMask: 0b10,
        joints: [
          {
            robotId: 3,
            packedAngles,
          },
        ],
        ores: [
          {
            oreId: 2001,
            oreLevel: 2,
            position: { x: 14.0, y: 7.5, z: 0.25 },
            orientation: { x: 0, y: 0, z: 0.7071, w: 0.7071 },
            holderRobotId: 0,
          },
        ],
      },
    });

    const decoded = decodeEnvelope(wire);
    expect(decoded.payload).toBe('worldFrame');
    expect(decoded.worldFrame?.serverTimeUs).toBe(9876543210);
    expect(decoded.worldFrame?.packedRobots).toBeInstanceOf(Uint8Array);
    expect(Array.from(decoded.worldFrame?.packedRobots ?? [])).toEqual(Array.from(packed));
    expect(decoded.worldFrame?.joints?.[0]).not.toHaveProperty('profileId');
    expect(decoded.worldFrame?.joints?.[0].packedAngles?.constructor).toBe(Uint8Array);
    expect(decodePackedJointAngles(decoded.worldFrame?.joints?.[0].packedAngles)[0]).toBeCloseTo(0.45, 4);
    expect(decoded.worldFrame?.ores?.[0].oreId).toBe(2001);
    expect(decoded.worldFrame?.ores?.[0].position?.z).toBeCloseTo(0.25, 5);

    const clientWire = encodeEnvelope({
      clientFrame: { clientTick: 7, packedRobot: packed, packedJoints: packedAngles },
    });
    const decodedClient = decodeEnvelope(clientWire);
    expect(decodedClient.clientFrame?.packedJoints?.constructor).toBe(Uint8Array);
    expect(decodePackedJointAngles(decodedClient.clientFrame?.packedJoints)[2]).toBeCloseTo(1.5, 4);
  });

  it('round-trips FireShot with Z-up muzzle kinematics and measured speed', () => {
    const wire = encodeEnvelope({
      fireShot: {
        shotId: 77,
        shooterId: 103,
        delayMs: 14,
        muzzlePos: { x: 12.25, y: 6.5, z: 0.42 },
        muzzleVel: { x: -24.5, y: 1.2, z: 0.85 },
        ammoType: AmmoType.AMMO_17MM,
        serverTimeMs: 1760000012345,
        protectHeat: true,
        measuredSpeedMps: Math.hypot(-24.5, 1.2, 0.85),
      },
    });

    const decoded = decodeEnvelope(wire);
    expect(decoded.payload).toBe('fireShot');
    expect(decoded.fireShot?.shotId).toBe(77);
    expect(decoded.fireShot?.shooterId).toBe(103);
    expect(decoded.fireShot?.muzzlePos?.x).toBeCloseTo(12.25, 5);
    expect(decoded.fireShot?.muzzleVel?.x).toBeCloseTo(-24.5, 5);
    expect(decoded.fireShot?.measuredSpeedMps).toBe(Math.hypot(-24.5, 1.2, 0.85));
    expect(decoded.fireShot?.protectHeat).toBe(true);
  });

  it('matches the descriptor values of room commands and membership outcomes', () => {
    const root = getProtoRoot();
    expect(root.lookupEnum('simmaster.RoomCommand.Kind').values).toEqual(RoomCommandKind);
    const prefixed = (prefix: string, codes: Record<string, number>) =>
      Object.fromEntries(Object.entries(codes).map(([key, value]) => [prefix + key, value]));
    expect(root.lookupEnum('simmaster.SeatRejectCode').values).toEqual(prefixed('SEAT_REJECT_', SeatRejectCode));
    expect(root.lookupEnum('simmaster.MembershipEndCode').values).toEqual(prefixed('MEMBERSHIP_END_', MembershipEndCode));
    expect(MembershipEndCode.SESSION_REPLACED).toBe(4);
  });

  it('maps envelopes to the four room transport channels', () => {
    expect(getChannelForEnvelope('clientFrame')).toBe(0);
    expect(getChannelForEnvelope('worldFrame')).toBe(0);
    expect(getChannelForEnvelope('matchTick')).toBe(1);
    expect(getChannelForEnvelope('restingShots')).toBe(1);
    expect(getChannelForEnvelope('fireShot')).toBe(2);
    expect(getChannelForEnvelope('hitReport')).toBe(2);
    expect(getChannelForEnvelope('join')).toBe(3);
    expect(getChannelForEnvelope('roomMeta')).toBe(3);
    expect(getChannelForEnvelope('sightState')).toBe(3);

    const cmdWire = encodeEnvelope({
      roomCommand: {
        kind: RoomCommandKind.SELECT_VEHICLE,
        targetUid: 'peer-1',
        value: 3,
        text: 'hero_2027',
      },
    });
    const cmdDecoded = decodeEnvelope(cmdWire);
    expect(cmdDecoded.roomCommand?.kind).toBe(RoomCommandKind.SELECT_VEHICLE);
    expect(cmdDecoded.roomCommand?.text).toBe('hero_2027');
  });
});
