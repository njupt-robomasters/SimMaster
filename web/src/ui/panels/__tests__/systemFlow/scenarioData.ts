import { MatchStage, type MatchRobotSnapshot, type MatchSnapshot, type RoomDirectoryEntry, type RoomMemberView } from '@/contracts';
import { APP_VERSION } from '@/net/ProtoCodec';
import type { assetManager } from '@/assets';

export const SAMPLE_ROOM: RoomDirectoryEntry = {
  protocolVersion: APP_VERSION,
  roomCode: '123456',
  roomName: '测试对抗房间',
  format: '7V7',
  memberCount: 2,
  hasPassword: false,
};

export const SAMPLE_MEMBERS: RoomMemberView[] = [
  {
    uid: '1111-2222-3333',
    joinSeq: 1,
    displayName: 'HostCaptain',
    role: 0,
    robotId: 3,
    profileId: 'wheel_leg',
    isReady: true,
    isAdmin: true,
    isOnline: true,
    isVerifiedIdentity: true,
    connectionPath: 'local-host',
    rttMs: 0,
    hasLocalEngine: true,
  },
  {
    uid: '4444-5555-6666',
    joinSeq: 2,
    displayName: 'GuestPilot',
    role: 0,
    robotId: 103,
    profileId: 'wheel_leg',
    isReady: true,
    isAdmin: false,
    isOnline: true,
    isVerifiedIdentity: true,
    connectionPath: 'direct',
    rttMs: 18,
    hasLocalEngine: false,
  },
];

export function matchSnapshot(overrides: Partial<MatchSnapshot> = {}): MatchSnapshot {
  return {
    sequence: 1,
    resetSequence: 1,
    arenaId: 'rmuc2027_7v7',
    stage: MatchStage.InProgress,
    phaseRemainingSeconds: 360,
    elapsedSeconds: 60,
    redGold: 800,
    blueGold: 800,
    redBaseHp: 10000,
    blueBaseHp: 10000,
    redOutpostHp: 1000,
    blueOutpostHp: 1000,
    redScore: 0,
    blueScore: 0,
    redControl: 0,
    blueControl: 0,
    winnerTeam: 0,
    winReasonCode: 0,
    currentRound: 1,
    totalRounds: 3,
    robots: [],
    territories: [],
    rune: {
      angleRad: 0, direction: 1, redStage: 0, blueStage: 0, redLitMask: 0, blueLitMask: 0,
      redRemainingSec: 0, blueRemainingSec: 0, isLarge: false, isStopped: false,
    },
    customUiGraphics: [],
    muzzleSpeedMps: 24,
    ...overrides,
  };
}

export function playerRobot(profileId: string): MatchRobotSnapshot {
  return {
    robotId: 3, team: 'red', profileId, hp: 200, maxHp: 200, level: 1, experience: 0,
    ammoRemaining: 999, ammoReserve: 0, currentHeat: 0, heatLimit: 100, coolingRate: 20,
    chassisPowerWatts: 40, chassisPowerLimitWatts: 60, superCapEnergyRatio: 1,
    chassisCutSeconds: 0, overpowerRemainingSeconds: 0, respawnRemainingSeconds: 0, respawnTotalSeconds: 15,
    invulnerableSeconds: 0, weaknessRemainingSeconds: 0, fireLockRemainingSeconds: 0,
    isAlive: true, isOnline: true, isDisabled: false, isHeatLocked: false, isRedCardEjected: false,
    yellowCards: 0, inSupplyZone: false, damageDealt: 0, kills: 0, rfidMask1: 0, rfidMask2: 0, buffs: [],
  };
}

export function assetDirectory(): Awaited<ReturnType<typeof assetManager.getAssetDirectorySnapshot>> {
  return {
    origin: 'https://sim.example.com',
    manifestUrl: 'https://sim.example.com/assets/manifest.json',
    appVersion: '0.13.0',
    generatedAtIso: '2026-01-01T00:00:00.000Z',
    storageBackend: 'indexeddb',
    folders: [
      {
        dirPath: 'arenas/rmuc2027_7v7/',
        cachedFiles: 3,
        totalFiles: 4,
        cachedBytes: 3_000_000,
        totalBytes: 4_000_000,
        files: [
          {
            path: 'arenas/rmuc2027_7v7/field.glb',
            sizeBytes: 1_500_000,
            sha256: 'aaaa1111bbbb2222',
            compression: 'br',
            cached: true,
            fullUrl: 'https://sim.example.com/assets/arenas/rmuc2027_7v7/field.glb',
          },
          {
            path: 'arenas/rmuc2027_7v7/floor-print.png',
            sizeBytes: 500_000,
            sha256: 'cccc3333dddd4444',
            compression: 'none',
            cached: true,
            fullUrl: 'https://sim.example.com/assets/arenas/rmuc2027_7v7/floor-print.png',
          },
          {
            path: 'arenas/rmuc2027_7v7/props/base.glb',
            sizeBytes: 1_000_000,
            sha256: 'eeee5555ffff6666',
            compression: 'br',
            cached: true,
            fullUrl: 'https://sim.example.com/assets/arenas/rmuc2027_7v7/props/base.glb',
          },
          {
            path: 'arenas/rmuc2027_7v7/props/energy.glb',
            sizeBytes: 1_000_000,
            sha256: '1111999922228888',
            compression: 'br',
            cached: false,
            fullUrl: 'https://sim.example.com/assets/arenas/rmuc2027_7v7/props/energy.glb',
          },
        ],
      },
      {
        dirPath: 'arenas/rmul2027_3v3/',
        cachedFiles: 1,
        totalFiles: 1,
        cachedBytes: 800_000,
        totalBytes: 800_000,
        files: [
          {
            path: 'arenas/rmul2027_3v3/field.glb',
            sizeBytes: 800_000,
            sha256: '7777666655554444',
            compression: 'br',
            cached: true,
            fullUrl: 'https://sim.example.com/assets/arenas/rmul2027_3v3/field.glb',
          },
        ],
      },
    ],
  };
}
