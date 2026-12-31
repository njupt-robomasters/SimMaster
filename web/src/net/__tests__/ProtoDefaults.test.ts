import { describe, expect, it } from 'vitest';
import { decodeEnvelope, encodeEnvelope, getProtoRoot, type LobbyRulesStateMsg, type NetEnvelopePayload, type UpdateConfigMsg } from '../ProtoCodec';

describe('Proto3 defaults and wire field numbers', () => {
  it('preserves explicit 0 and false scalars on MatchTick, TeamStats, Robots, Zones, Territories, Rune, and RoomMeta while keeping proto3_optional fields undefined when absent', () => {
    const tickWire = encodeEnvelope({
      matchTick: {
        stage: 0,
        phaseRemainingSeconds: 0,
        elapsed: 0,
        winnerTeam: 0,
        winReasonCode: 0,
        sequence: 0,
        resetSequence: 0,
        redGold: 0,
        blueGold: 0,
        redBaseHp: 0,
        blueBaseHp: 0,
        redOutpostHp: 0,
        blueOutpostHp: 0,
        redScore: 0,
        blueScore: 0,
        openBaseMask: 0,
        stoppedOutposts: 0,
        red: {
          control: 0,
          damage: 0,
          shots: 0,
          hp: 0,
          logistics: 0,
          shield: false,
          ammoPurchased: 0,
          controlRemainder: 0,
        },
        blue: {
          control: 0,
          damage: 0,
          shots: 0,
          hp: 0,
          logistics: 0,
          shield: false,
          ammoPurchased: 0,
          controlRemainder: 0,
          dartWindowSeconds: 0,
          minimumBaseHp: 0,
        },
        robots: [
          {
            robotId: 3,
            hp: 0,
            maxHp: 200,
            ammoRemaining: 0,
            reserve: 0,
            currentHeat: 0,
            heatLimit: 40,
            cooling: 0,
            chassisPowerWatts: 0,
            chassisPowerLimitWatts: 45,
            level: 1,
            experience: 0,
            respawn: 0,
            invulnerable: 0,
            weaknessRemaining: 0,
            fireLockRemainingSeconds: 0,
            isHeatLocked: false,
            isMatchFireLocked: false,
            online: false,
            isFortressActive: false,
            rfidMask1: 0,
            rfidMask2: 0,
            penaltyPercent: 0,
            penaltyOffenderId: 0,
          },
          {
            robotId: 103,
            hp: 0,
            maxHp: 200,
            customOverride: true,
            customCoolingRate: 0,
          },
        ],
        zones: [
          { id: 0, owner: 0, red: 0, blue: 0, redActive: false, blueActive: false },
        ],
        territories: [
          {
            team: 0,
            territoryKind: 0,
            fullOwner: 0,
            temporaryOwner: 0,
            captureProgressSeconds: 0,
            fullControlProgressSeconds: 0,
            redActive: false,
            blueActive: false,
            highGroundHolder: 0,
          },
        ],
        rune: {
          angle: 0,
          direction: 0,
          stopped: false,
          practiceLarge: false,
          red: { stage: 0, large: false, lit: 0, remaining: 0 },
          blue: { stage: 0, large: false, lit: 0, remaining: 0 },
        },
      },
    });

    const decodedTick = decodeEnvelope(tickWire).matchTick!;
    expect(decodedTick.stage).toBe(0);
    expect(decodedTick.winnerTeam).toBe(0);
    expect(decodedTick.phaseRemainingSeconds).toBe(0);
    expect(decodedTick.elapsed).toBe(0);
    expect(decodedTick.sequence).toBe(0);
    expect(decodedTick.resetSequence).toBe(0);
    expect(decodedTick.redBaseHp).toBe(0);
    expect(decodedTick.blueBaseHp).toBe(0);
    expect(decodedTick.redOutpostHp).toBe(0);
    expect(decodedTick.blueOutpostHp).toBe(0);
    expect(decodedTick.redGold).toBe(0);
    expect(decodedTick.blueGold).toBe(0);
    expect(decodedTick.redScore).toBe(0);
    expect(decodedTick.blueScore).toBe(0);
    expect(decodedTick.openBaseMask).toBe(0);
    expect(decodedTick.stoppedOutposts).toBe(0);

    // TeamStats: non-optional defaults preserved, proto3_optional remains undefined when absent
    expect(decodedTick.red?.control).toBe(0);
    expect(decodedTick.red?.damage).toBe(0);
    expect(decodedTick.red?.shield).toBe(false);
    expect(decodedTick.red?.firstDamage).toBeUndefined();
    expect(decodedTick.red?.firstShot).toBeUndefined();
    expect(decodedTick.red?.dartWindowSeconds).toBeUndefined();
    expect(decodedTick.red?.minimumBaseHp).toBeUndefined();
    // Explicit proto3_optional 0 values remain 0 when explicitly set!
    expect(decodedTick.blue?.dartWindowSeconds).toBe(0);
    expect(decodedTick.blue?.minimumBaseHp).toBe(0);

    // Robots: zero/false scalars preserved, proto3_optional customCoolingRate untouched
    const r3 = decodedTick.robots![0];
    expect(r3.robotId).toBe(3);
    expect(r3.hp).toBe(0);
    expect(r3.ammoRemaining).toBe(0);
    expect(r3.reserve).toBe(0);
    expect(r3.currentHeat).toBe(0);
    expect(r3.cooling).toBe(0);
    expect(r3.chassisPowerWatts).toBe(0);
    expect(r3.respawn).toBe(0);
    expect(r3.invulnerable).toBe(0);
    expect(r3.weaknessRemaining).toBe(0);
    expect(r3.fireLockRemainingSeconds).toBe(0);
    expect(r3.isHeatLocked).toBe(false);
    expect(r3.isMatchFireLocked).toBe(false);
    expect(r3.online).toBe(false);
    expect(r3.isFortressActive).toBe(false);
    expect(r3.rfidMask1).toBe(0);
    expect(r3.rfidMask2).toBe(0);
    expect(r3.penaltyPercent).toBe(0);
    expect(r3.penaltyOffenderId).toBe(0);
    expect(r3.customCoolingRate).toBeUndefined();
    expect(decodedTick.robots![1].customCoolingRate).toBe(0);

    // Zone #0, Territory #0, PowerRune
    expect(decodedTick.zones?.[0]).toEqual({
      id: 0,
      owner: 0,
      red: 0,
      blue: 0,
      redActive: false,
      blueActive: false,
    });
    expect(decodedTick.territories?.[0]).toMatchObject({
      team: 0,
      territoryKind: 0,
      fullOwner: 0,
      temporaryOwner: 0,
      redActive: false,
      blueActive: false,
      highGroundHolder: 0,
    });
    expect(decodedTick.rune?.stopped).toBe(false);
    expect(decodedTick.rune?.red?.stage).toBe(0);
    expect(decodedTick.rune?.red?.large).toBe(false);
    expect(decodedTick.rune?.red?.remaining).toBe(0);

    // RoomMeta & RoomMember zero/false defaults
    const metaWire = encodeEnvelope({
      roomMeta: {
        roomName: 'Zero Defaults',
        hasPassword: false,
        acceptsNewConnections: false,
        broadcastInLobby: false,
        revision: 0,
        members: [
          {
            uid: '1000-0000-0001', joinSeq: 1, hasLocalEngine: false, connectionPath: 'lan', rttMs: 1,
            displayName: 'Player1',
            role: 0,
            robotId: 0,
            isReady: false,
            isAdmin: false,
            isOnline: false,
          },
        ],
      },
    });
    const decodedMeta = decodeEnvelope(metaWire).roomMeta!;
    expect(decodedMeta.hasPassword).toBe(false);
    expect(decodedMeta.acceptsNewConnections).toBe(false);
    expect(decodedMeta.broadcastInLobby).toBe(false);
    expect(decodedMeta.revision).toBe(0);
    expect(decodedMeta.members?.[0]).toMatchObject({
      uid: '1000-0000-0001', joinSeq: 1, hasLocalEngine: false, connectionPath: 'lan', rttMs: 1,
      role: 0,
      robotId: 0,
      isReady: false,
      isAdmin: false,
      isOnline: false,
    });
  });

  it('keeps the typed envelope, lobby rules and update fields in sync with the descriptor', () => {
    const fields = (name: string) => Object.fromEntries(
      getProtoRoot().lookupType('simmaster.' + name).fieldsArray.map(field => [field.name, field.id]),
    );
    expect(fields('NetEnvelope')).toEqual({
      join: 1, welcome: 2, roomMeta: 11, clientFrame: 12, worldFrame: 13, hitReport: 15,
      playerAction: 17, refereeCmd: 18, fireShot: 23, propOverride: 24, restingShots: 30,
      joinRejected: 34, roomCommand: 35, seatRejected: 36, updateConfig: 39, membershipEnded: 46,
      matchTick: 51, sightState: 54, presence: 56,
    } satisfies Record<keyof NetEnvelopePayload, number>);
    expect(fields('LobbyRulesState')).toEqual({
      allowExtraCameras: 1, allowManualSentryControl: 2, allowDirectControl: 3, allowRobotUpright: 4,
      allowDebugMode: 5, minimapVisibility: 6, allowOverheadHealthBars: 7, showEnemyInfo: 8,
      allowReturnToSpawn: 11, followHostRobotParams: 21,
    } satisfies Record<keyof LobbyRulesStateMsg, number>);
    expect(fields('UpdateConfig')).toEqual({
      mapId: 1, rules: 2, pwdHash: 5, acceptsNewConnections: 7, broadcastInLobby: 8,
      robotParameters: 11, changeMap: 12, venueId: 13, startingFormations: 14,
    } satisfies Record<keyof UpdateConfigMsg, number>);
    expect(fields('RoomMeta').roomName).toBe(2);
    expect(fields('MatchTick').memberRttMs).toBe(49);
  });
});
