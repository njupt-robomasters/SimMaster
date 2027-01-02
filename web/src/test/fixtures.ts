import {
  MatchStage,
  type MatchRobotSnapshot,
  type MatchRuneSnapshot,
  type MatchSnapshot,
  type PlayerIdentityRecord,
  type RenderStats,
  type RoomDirectoryEntry,
  type RoomMemberView,
  type SimPerformanceStats,
} from '@/contracts';
import type { LanguagePreference } from '@/i18n';
import { useAppStore } from '@/store';

export const TEST_RENDER_STATS: RenderStats = {
  backendId: 'three-webgpu',
  backendBadge: 'WebGPU',
  gpuName: 'Test GPU',
  fps: 60,
  frameTimeMs: 16.6,
  drawCalls: 16,
  triangles: 8000,
  activeArenaId: 'rmuc2027_7v7',
};

export const TEST_PERF_STATS: SimPerformanceStats = {
  worldTimeScale: 1,
  localRobotTimeScale: 1,
  physicsStepMs: 2.0,
  physicsHz: 200,
  isLocalSlowdownActive: false,
  engineBackend: 'mujoco-wasm',
};

export function makeRenderStats(overrides: Partial<RenderStats> = {}): RenderStats {
  return { ...TEST_RENDER_STATS, ...overrides };
}

export function makePerfStats(overrides: Partial<SimPerformanceStats> = {}): SimPerformanceStats {
  return { ...TEST_PERF_STATS, ...overrides };
}

export function makeRuneSnapshot(overrides: Partial<MatchRuneSnapshot> = {}): MatchRuneSnapshot {
  return {
    angleRad: 0,
    direction: 1,
    redStage: 0,
    blueStage: 0,
    redLitMask: 0,
    blueLitMask: 0,
    redRemainingSec: 0,
    blueRemainingSec: 0,
    isLarge: false,
    isStopped: false,
    ...overrides,
  };
}

export function makeRobot(overrides: Partial<MatchRobotSnapshot> = {}): MatchRobotSnapshot {
  const robotId = overrides.robotId ?? 3;
  const team = overrides.team ?? (robotId >= 100 ? 'blue' : 'red');
  return {
    robotId,
    team,
    profileId: 'wheel_leg',
    hp: 200,
    maxHp: 200,
    level: 1,
    experience: 0,
    ammoRemaining: 100,
    ammoReserve: 0,
    currentHeat: 0,
    heatLimit: 100,
    coolingRate: 20,
    chassisPowerWatts: 45,
    chassisPowerLimitWatts: 60,
    superCapEnergyRatio: 1,
    chassisCutSeconds: 0,
    overpowerRemainingSeconds: 0,
    respawnRemainingSeconds: 0,
    respawnTotalSeconds: 15,
    invulnerableSeconds: 0,
    weaknessRemainingSeconds: 0,
    fireLockRemainingSeconds: 0,
    isAlive: true,
    isOnline: true,
    isDisabled: false,
    isHeatLocked: false,
    isMatchFireLocked: false,
    isRedCardEjected: false,
    yellowCards: 0,
    yellowWindowSeconds: 0,
    screenBlockSeconds: 0,
    inSupplyZone: true,
    damageDealt: 0,
    kills: 0,
    rfidMask1: 0,
    rfidMask2: 0,
    buffs: [],
    ...overrides,
  };
}

export function makeSnapshot(overrides: Partial<MatchSnapshot> = {}): MatchSnapshot {
  return {
    sequence: 1,
    resetSequence: 1,
    arenaId: 'rmuc2027_7v7',
    stage: MatchStage.InProgress,
    phaseRemainingSeconds: 300,
    elapsedSeconds: 120,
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
    rune: makeRuneSnapshot(),
    customUiGraphics: [],
    muzzleSpeedMps: 24,
    ...overrides,
  };
}

export function makeRoomMember(overrides: Partial<RoomMemberView> = {}): RoomMemberView {
  return {
    uid: '1000-0000-0001',
    joinSeq: 1,
    displayName: 'Host',
    role: 0,
    robotId: 3,
    profileId: 'wheel_leg',
    isReady: true,
    isAdmin: true,
    isOnline: true,
    isVerifiedIdentity: true,
    connectionPath: 'local-host',
    rttMs: 0,
    hasLocalEngine: false,
    ...overrides,
  };
}

export function makeRoomEntry(overrides: Partial<RoomDirectoryEntry> = {}): RoomDirectoryEntry {
  return {
    protocolVersion: '0.1.0',
    roomCode: '882027',
    roomName: '战术训练房',
    format: '7V7',
    memberCount: 1,
    hasPassword: false,
    ...overrides,
  };
}

export function makeTestIdentity(
  overrides: Partial<PlayerIdentityRecord> = {},
): PlayerIdentityRecord {
  return {
    version: 1,
    algorithm: 'Ed25519',
    publicPlayerId: '4829-1034-7261',
    displayName: 'TestPilot',
    publicKeyB64: 'pub',
    privateKeyB64: 'priv',
    identityCode: '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA==\n-----END PRIVATE KEY-----',
    createdAtIso: '2026-12-25T00:00:00.000Z',
    ...overrides,
  };
}

export function resetAppStore(language?: LanguagePreference): void {
  const store = useAppStore.getState();
  store.resetStore();
  if (language) {
    store.setLanguage(language);
  }
}
