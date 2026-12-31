import { describe, expect, it } from 'vitest';
import {
  APP_VERSION,
  AmmoType,
  HelloRejectCode,
  JoinIntent, JoinRejectCode, MembershipEndCode,
  ProtoVersionMismatchError,
  RoomCommandKind,
  decodeEnvelope,
  encodeEnvelope,
  getChannelForEnvelope,
  validateHelloReq,
  validateHelloResp,
  type NetEnvelopePayload,
} from '../ProtoCodec';

describe('ProtoCodec (simmaster.NetEnvelope wire codec)', () => {
  it('keeps password rotation on Ch3 field 13 and ignores retired plaintext credentials', () => {
    const update = { updateConfig: { passwordRotation: { round: 2, sealedPassword: 's' } } };
    const bytes = Uint8Array.of(0xba, 2, 7, 0x6a, 5, 8, 2, 0x32, 1, 0x73);
    expect(Array.from(encodeEnvelope(update))).toEqual(Array.from(bytes));
    expect(decodeEnvelope(bytes)).toMatchObject(update);
    expect(getChannelForEnvelope(decodeEnvelope(bytes).payload)).toBe(3);
    expect(decodeEnvelope(Uint8Array.of(0xba, 2, 3, 0x2a, 1, 0x73)).updateConfig).not.toHaveProperty('roomPassword');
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

  it('shares the 42 mm calibration across clients independently of 17 mm values', () => {
    const payload = { updateConfig: { robotParameters: { heavyMuzzleSpeedMps: 16.5001, heavySpeedRangeMps: 0.2 } } };
    const bytes = Uint8Array.from('BA02165A14A901C7BAB88D06803040B1019A9999999999C93F'.match(/../g)!, pair => parseInt(pair, 16));
    expect(Array.from(encodeEnvelope(payload))).toEqual(Array.from(bytes));
    const decoded = decodeEnvelope(bytes);
    expect(decoded).toMatchObject(payload);
    expect(decoded.updateConfig?.robotParameters?.projectileMuzzleSpeedMps).toBeUndefined();
  });

  it('preserves the ammunition type in a Ch1 floor contact without a Ch2 shot', () => {
    const payload = { restingShots: { contacts: [{ shooterId: 103, shotId: 1, ammoType: AmmoType.AMMO_42MM }] } };
    const bytes = Uint8Array.from('F201080A06086710012801'.match(/../g)!, pair => parseInt(pair, 16));
    expect(Array.from(encodeEnvelope(payload))).toEqual(Array.from(bytes));
    expect(decodeEnvelope(bytes)).toMatchObject(payload);
  });

  it('matches the NAT reference vectors on Ch3, including a hello without a measurement', () => {
    const vectors: [string, NetEnvelopePayload][] = [
      ['0A0E0A06302E31332E304204636F6E65', { helloReq: { appVersion: APP_VERSION, natType: 'cone' } }],
      ['5A0E520C82010973796D6D6574726963', { roomMeta: { members: [{ natType: 'symmetric' }] } }],
      ['BA03090A07756E6B6E6F776E', { memberNetworkUpdate: { natType: 'unknown' } }],
      ['0A080A06302E31332E30', { helloReq: { appVersion: APP_VERSION } }],
      ['0A0B0A06302E31332E304A0152', { helloReq: { appVersion: APP_VERSION, resumeRoomId: 'R' } }],
      ['0A0A0A06302E31332E305001', { helloReq: { appVersion: APP_VERSION, supportsPasswordProof: true } }],
      ['0A0A0A06302E31332E305801', { helloReq: { appVersion: APP_VERSION, joinIntent: JoinIntent.EXPLICIT } }],
      ['0A100A06302E31332E304A01525802620150', {
        helloReq: { appVersion: APP_VERSION, resumeRoomId: 'R', joinIntent: JoinIntent.RELOAD, previousPeerId: 'P' },
      }],
      ['0A0A0A06302E31332E305803', { helloReq: { appVersion: APP_VERSION, joinIntent: JoinIntent.AUTOMATIC } }],
      ['120C08011206302E31332E303001', {
        helloResp: { accepted: true, serverAppVersion: APP_VERSION, joinIntent: JoinIntent.EXPLICIT },
      }],
      ['F202020804', { membershipEnded: { code: MembershipEndCode.SESSION_REPLACED } }],
      ['9202020805', { joinRejected: { code: JoinRejectCode.ROOM_CHANGED } }],
    ];
    for (const [hex, payload] of vectors) {
      const bytes = Uint8Array.from(hex.match(/../g)!, pair => parseInt(pair, 16));
      expect(Array.from(encodeEnvelope(payload))).toEqual(Array.from(bytes));
      const decoded = decodeEnvelope(bytes);
      expect(decoded).toMatchObject(payload);
      expect(getChannelForEnvelope(decoded.payload)).toBe(3);
      if (payload.helloReq) expect(decoded.helloReq?.natType).toBe(payload.helloReq.natType);
    }
  });

  it('rejects missing, mismatched and incomplete session intents even at the current version', () => {
    const req = { appVersion: APP_VERSION };
    const resp = { serverAppVersion: APP_VERSION, accepted: true };
    expect(validateHelloReq(req)).toMatchObject({ ok: false, rejectCode: HelloRejectCode.APP_VERSION_MISMATCH });
    expect(validateHelloResp(resp)).toMatchObject({ ok: false, errorCode: 'VERSION_REMOTE_OUTDATED' });
    expect(validateHelloReq({ ...req, joinIntent: JoinIntent.RELOAD, previousPeerId: 'p' }).ok).toBe(false);
    expect(validateHelloReq({ ...req, joinIntent: JoinIntent.RELOAD, resumeRoomId: 'r' }).ok).toBe(false);
    expect(validateHelloReq({ ...req, joinIntent: JoinIntent.AUTOMATIC, previousPeerId: 'p' }).ok).toBe(false);
    expect(validateHelloResp({ ...resp, joinIntent: JoinIntent.EXPLICIT }, JoinIntent.RELOAD).ok).toBe(false);
    expect(validateHelloReq({ ...req, joinIntent: JoinIntent.RELOAD, previousPeerId: 'p', resumeRoomId: 'r' }).ok).toBe(true);
  });

  it('discards unknown classifications without dropping the rest of a handshake or roster', () => {
    const invalid = 'untrusted' as never;
    const hello = decodeEnvelope(encodeEnvelope({ helloReq: { appVersion: APP_VERSION, natType: invalid, joinIntent: JoinIntent.AUTOMATIC } }));
    expect(hello.helloReq?.natType).toBeUndefined();
    expect(validateHelloReq(hello.helloReq).ok).toBe(true);
    const meta = decodeEnvelope(encodeEnvelope({ roomMeta: { members: [{ peerId: 'p', natType: invalid }] } }));
    expect(meta.roomMeta?.members?.[0].peerId).toBe('p');
    expect(meta.roomMeta?.members?.[0].natType).toBeUndefined();
    expect(decodeEnvelope(encodeEnvelope({ memberNetworkUpdate: { natType: invalid } })).memberNetworkUpdate).toBeUndefined();
  });

  it('round-trips HelloReq and enforces strict APP_VERSION = 0.13.0 gate', () => {
    const encoded = encodeEnvelope({
      helloReq: {
        appVersion: APP_VERSION,
        accountId: 'sm1_a9f4c28e1b0d', joinIntent: JoinIntent.EXPLICIT,
        displayName: 'Pilot Red-3',
        authToken: 'tok-xyz',
        platformKind: 'web',
        platformId: 'cli_01',
        roomCode: '482913',
      },
    });

    const decoded = decodeEnvelope(encoded);
    expect(decoded.payload).toBe('helloReq');
    expect(decoded.helloReq?.appVersion).toBe('0.13.0');
    expect(decoded.helloReq?.accountId).toBe('sm1_a9f4c28e1b0d');
    expect(decoded.helloReq?.displayName).toBe('Pilot Red-3');
    expect(decoded.helloReq?.roomCode).toBe('482913');
    expect(validateHelloReq(decoded.helloReq).ok).toBe(true);

    // Strict version gate throws on mismatch by default
    expect(() =>
      encodeEnvelope({
        helloReq: { appVersion: '0.12.9', accountId: 'sm1_000000000000' },
      })
    ).toThrow(ProtoVersionMismatchError);

    // Host validation rejects mismatched versions cleanly
    const badWire = encodeEnvelope(
      { helloReq: { appVersion: '0.12.9', accountId: 'sm1_000000000000' } },
      { enforceVersionGate: false }
    );
    const badDecoded = decodeEnvelope(badWire);
    const check = validateHelloReq(badDecoded.helloReq);
    expect(check.ok).toBe(false);
    expect(check.rejectCode).toBe(HelloRejectCode.APP_VERSION_MISMATCH);

    expect(
      validateHelloResp({ accepted: true, serverAppVersion: APP_VERSION, assignedPeerId: 'p1', joinIntent: JoinIntent.EXPLICIT }).ok
    ).toBe(true);
    expect(
      validateHelloResp({ accepted: true, serverAppVersion: '0.12.0', assignedPeerId: 'p1' }).ok
    ).toBe(false);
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

  it('round-trips WorldFrame with packed robot bytes, joint arrays, and Z-up ores', () => {
    const packed = new Uint8Array([1, 2, 3, 4, 22, 99, 255, 0, 128, 64]);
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
            angles: [0.45, -0.12, 1.5],
            profileId: 'standard_infantry',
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
    expect(decoded.worldFrame?.joints?.[0].profileId).toBe('standard_infantry');
    expect(decoded.worldFrame?.joints?.[0].angles?.[0]).toBeCloseTo(0.45, 5);
    expect(decoded.worldFrame?.ores?.[0].oreId).toBe(2001);
    expect(decoded.worldFrame?.ores?.[0].position?.z).toBeCloseTo(0.25, 5);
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

  it('maps envelopes accurately to the 4 canonical WebRTC/LiteNetLib channels', () => {
    expect(getChannelForEnvelope('clientFrame')).toBe(0);
    expect(getChannelForEnvelope('worldFrame')).toBe(0);
    expect(getChannelForEnvelope('matchTick')).toBe(1);
    expect(getChannelForEnvelope('roomPing')).toBe(1);
    expect(getChannelForEnvelope('restingShots')).toBe(1);
    expect(getChannelForEnvelope('fireShot')).toBe(2);
    expect(getChannelForEnvelope('hitReport')).toBe(2);
    expect(getChannelForEnvelope('helloReq')).toBe(3);
    expect(getChannelForEnvelope('roomMeta')).toBe(3);
    expect(getChannelForEnvelope('sightState')).toBe(3);

    const cmdWire = encodeEnvelope({
      roomCommand: {
        kind: RoomCommandKind.SELECT_VEHICLE,
        targetPeerId: 'peer-1',
        value: 3,
        text: 'hero_2027',
      },
    });
    const cmdDecoded = decodeEnvelope(cmdWire);
    expect(cmdDecoded.roomCommand?.kind).toBe(RoomCommandKind.SELECT_VEHICLE);
    expect(cmdDecoded.roomCommand?.text).toBe('hero_2027');
  });

  it('keeps self-righting at field 4 and ignores reserved lobby rule 11 on Ch3', () => {
    const current = Uint8Array.of(0xba, 0x02, 0x04, 0x12, 0x02, 0x20, 0x01);
    const withReservedField = Uint8Array.of(0xba, 0x02, 0x06, 0x12, 0x04, 0x20, 0x01, 0x58, 0x01);
    expect(encodeEnvelope({ updateConfig: { rules: { allowRobotUpright: true } } })).toEqual(current);
    expect(decodeEnvelope(withReservedField).updateConfig?.rules).toEqual(decodeEnvelope(current).updateConfig?.rules);
  });
});
