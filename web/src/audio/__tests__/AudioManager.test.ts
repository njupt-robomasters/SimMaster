import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MatchStage, type MatchRobotSnapshot, type MatchSnapshot } from '@/contracts';
import { ArenaViewportController } from '@/app/ArenaViewportController';
import {
  AUDIO_TRACKS,
  AudioManager,
  audioManager,
  BASE_ALARM_COOLDOWN_MS,
  GameplaySfxController,
  type SfxTrackId,
} from '../index';

const OFFICIAL_SFX_IDS: readonly SfxTrackId[] = [
  'fire_17mm',
  'fire_42mm',
  'hit_17mm',
  'hit_42mm',
  'rune_activate',
  'base_alarm',
  'base_destroyed',
  'base_unfold',
  'level_up',
  'robot_death',
  'firstblood',
  'doublekill',
  'triplekill',
  'quadrakill',
  'pentakill',
  'ace',
  'enemy_killed',
  'ally_killed',
  'self_killed',
  'dart_hit',
  'missile',
];

function makeRobot(overrides: Partial<MatchRobotSnapshot> = {}): MatchRobotSnapshot {
  return {
    robotId: 3,
    team: 'red',
    profileId: 'wheel_leg',
    hp: 200,
    maxHp: 200,
    level: 1,
    experience: 0,
    ammoRemaining: 50,
    ammoReserve: 0,
    currentHeat: 0,
    heatLimit: 100,
    coolingRate: 20,
    chassisPowerWatts: 40,
    chassisPowerLimitWatts: 45,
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
    hasParticipated: true,
    isDisabled: false,
    isHeatLocked: false,
    isRedCardEjected: false,
    yellowCards: 0,
    inSupplyZone: true,
    damageDealt: 0,
    kills: 0,
    rfidMask1: 0,
    rfidMask2: 0,
    buffs: [],
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<MatchSnapshot> = {}): MatchSnapshot {
  return {
    sequence: 1,
    resetSequence: 1,
    arenaId: 'rmuc2027_7v7',
    stage: MatchStage.InProgress,
    phaseRemainingSeconds: 400,
    elapsedSeconds: 20,
    redGold: 600,
    blueGold: 600,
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
    totalRounds: 1,
    robots: [
      makeRobot({ robotId: 3, team: 'red' }),
      makeRobot({ robotId: 4, team: 'red' }),
      makeRobot({ robotId: 103, team: 'blue' }),
      makeRobot({ robotId: 104, team: 'blue' }),
    ],
    territories: [],
    rune: {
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
    },
    customUiGraphics: [],
    muzzleSpeedMps: 24,
    ...overrides,
  };
}

describe('AudioManager & Official SFX Assets', () => {
  it('ships all 21 valid official MP3 SFX files in assets/audio/sfx/ and registers them in manifest.json', () => {
    const repoRoot = path.resolve(__dirname, '../../../..');
    const assetsRoot = path.join(repoRoot, 'assets');
    const manifest = JSON.parse(
      fs.readFileSync(path.join(assetsRoot, 'manifest.json'), 'utf8'),
    ) as { files: Array<{ path: string; sizeBytes: number; bundleId: string; stage: number }> };
    const manifestByPath = new Map(manifest.files.map((f) => [f.path, f]));

    let totalBytes = 0;
    for (const id of OFFICIAL_SFX_IDS) {
      const desc = AUDIO_TRACKS[id];
      expect(desc.channel).toBe('sfx');
      expect(desc.path).toBe(`audio/sfx/${id}.mp3`);
      const filePath = path.join(assetsRoot, desc.path);
      expect(fs.existsSync(filePath), `Missing ${desc.path}`).toBe(true);
      const buf = fs.readFileSync(filePath);
      expect(buf.byteLength).toBeGreaterThan(1000);
      expect(buf.byteLength).toBeLessThan(2 * 1024 * 1024);
      const isId3 = buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33;
      const isMpegSync = buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0;
      expect(isId3 || isMpegSync, `Invalid MP3 header for ${desc.path}`).toBe(true);
      totalBytes += buf.byteLength;

      const mEntry = manifestByPath.get(desc.path);
      expect(mEntry, `Missing manifest entry for ${desc.path}`).toBeDefined();
      expect(mEntry!.sizeBytes).toBe(buf.byteLength);
      expect(mEntry!.bundleId).toBe('core');
      expect(mEntry!.stage).toBe(0);
    }

    // All 21 clips stay compact (< 1.5 MiB total)
    expect(totalBytes).toBeLessThan(1.5 * 1024 * 1024);
  });

  it('manages independent BGM/SFX volumes, mute toggle, and degrades cleanly without AudioContext or fabricated synth', async () => {
    const manager = new AudioManager({
      defaultBgmVolume: 0.4,
      defaultSfxVolume: 0.8,
      defaultMuted: false,
      storageKey: 'simmaster.audio.test',
    });

    const snapshots: Array<{ bgmVolume: number; sfxVolume: number; muted: boolean }> = [];
    const unsubscribe = manager.onStateChange((state) => {
      snapshots.push({
        bgmVolume: state.bgmVolume,
        sfxVolume: state.sfxVolume,
        muted: state.muted,
      });
    });

    manager.setBgmVolume(1.5); // clamped to 1
    manager.setSfxVolume(-0.2); // clamped to 0
    expect(manager.getState().bgmVolume).toBe(1);
    expect(manager.getState().sfxVolume).toBe(0);

    expect(manager.toggleMute()).toBe(true);
    expect(manager.getState().muted).toBe(true);
    expect(snapshots.length).toBeGreaterThanOrEqual(4);

    // Must never throw when WebAudio / HTMLAudioElement are unavailable and has NO fake previewBgm method.
    expect('previewBgm' in manager).toBe(false);
    expect(await manager.playSfx('fire_17mm')).toBe(false);
    expect(await manager.playSfx('fire_42mm')).toBe(false);
    await manager.playCue('countdown_5s');
    expect(AUDIO_TRACKS.prep_3min.path).toBe('audio/prep_3min.mp3');
    expect(AUDIO_TRACKS.match_loop.path).toBe('audio/match_loop.mp3');
    expect(AUDIO_TRACKS.robot_heart.path).toBe('audio/robot_heart.mp3');
    expect(AUDIO_TRACKS.countdown_5s.path).toBe('audio/countdown_5s.mp3');
    expect(AUDIO_TRACKS.match_end.path).toBe('audio/match_end.mp3');

    unsubscribe();
    manager.dispose();
  });

  it('plays official MP3 SFX strictly through sfxGain with zero oscillator synthesis and ignores legacy UI synth names', async () => {
    let oscillatorCount = 0;
    let bufferSourceCount = 0;
    const connectedSources: unknown[] = [];
    const createdGains: unknown[] = [];
    const fetchedPaths: string[] = [];

    class CountingGainNode {
      gain = {
        value: 1,
        setTargetAtTime: () => {},
        setValueAtTime: () => {},
        cancelScheduledValues: () => {},
      };
      connect() {}
    }

    class CountingAudioContext {
      state = 'running';
      currentTime = 0;
      sampleRate = 48000;
      destination = {};
      createGain() {
        const g = new CountingGainNode();
        createdGains.push(g);
        return g;
      }
      createOscillator() {
        oscillatorCount += 1;
        return {
          type: 'sine',
          frequency: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
          connect() {},
          start() {},
          stop() {},
        };
      }
      createBufferSource() {
        bufferSourceCount += 1;
        return {
          buffer: null,
          connect(dest: unknown) {
            connectedSources.push(dest);
          },
          start() {},
          stop() {},
        };
      }
      decodeAudioData(_buf: ArrayBuffer) {
        return Promise.resolve({ duration: 0.6 } as AudioBuffer);
      }
      resume() {
        return Promise.resolve();
      }
      close() {
        return Promise.resolve();
      }
    }

    const origAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
    (globalThis as { AudioContext?: unknown }).AudioContext = CountingAudioContext;
    try {
      const manager = new AudioManager({
        defaultBgmVolume: 0.5,
        defaultSfxVolume: 0.8,
        defaultMuted: false,
        storageKey: 'simmaster.audio.official.sfx.test',
        assetManager: {
          getArrayBuffer: async (p) => {
            fetchedPaths.push(p);
            return new Uint8Array([0xff, 0xfb, 0x90, 0x00]).buffer;
          },
          getObjectUrl: async () => null,
          getAssetUrl: (p) => `./assets/${p}`,
        },
      });

      // Legacy fabricated UI/hitmarker synth kinds produce ZERO audio and ZERO fetches
      expect(await manager.playSfx('ui-click' as never)).toBe(false);
      expect(await manager.playSfx('ui-confirm' as never)).toBe(false);
      expect(await manager.playSfx('ui-cancel' as never)).toBe(false);
      expect(await manager.playSfx('hitmarker' as never)).toBe(false);
      expect(oscillatorCount).toBe(0);
      expect(bufferSourceCount).toBe(0);
      expect(fetchedPaths).toHaveLength(0);

      // Official SFX clip loads once, caches decoded AudioBuffer, routes through sfxGain (index 2), ZERO oscillators
      expect(await manager.playSfx('fire_17mm')).toBe(true);
      expect(await manager.playSfx('fire_17mm')).toBe(true);
      expect(fetchedPaths).toEqual(['audio/sfx/fire_17mm.mp3']);
      expect(bufferSourceCount).toBe(2);
      expect(oscillatorCount).toBe(0);
      expect(connectedSources[0]).toBe(createdGains[2]); // [master=0, bgm=1, sfx=2]

      // Muted or sfxVolume=0 produces ZERO playback
      manager.setSfxVolume(0);
      expect(await manager.playSfx('fire_42mm')).toBe(false);
      manager.setSfxVolume(0.8);
      manager.setMuted(true);
      expect(await manager.playSfx('level_up')).toBe(false);
      expect(bufferSourceCount).toBe(2);
      expect(oscillatorCount).toBe(0);

      manager.dispose();
    } finally {
      if (origAudioCtx === undefined) {
        delete (globalThis as { AudioContext?: unknown }).AudioContext;
      } else {
        (globalThis as { AudioContext?: unknown }).AudioContext = origAudioCtx;
      }
    }
  });

  it('wires GameplaySfxController for local fire/incoming hits, rune, base alarm (30s cooldown), base unfold/destroy, level-up, death & killstreaks', () => {
    const played: SfxTrackId[] = [];
    let nowMs = 10_000;
    const ctrl = new GameplaySfxController({
      audio: {
        playSfx: async (id) => {
          played.push(id);
          return true;
        },
      },
      now: () => nowMs,
    });

    // Local 17mm & 42mm firing (remote robot ignored)
    ctrl.handleShotFired({ shooterId: 3, ammoType: '17mm' }, 3);
    ctrl.handleShotFired({ shooterId: 103, ammoType: '17mm' }, 3);
    ctrl.handleShotFired({ shooterId: 1, ammoType: '42mm' }, 1);
    expect(played).toEqual(['fire_17mm', 'fire_42mm']);
    played.length = 0;

    // Incoming armor hits play hit_17mm / hit_42mm; outgoing hits play ZERO SFX
    ctrl.handleArmorHit({ shooterId: 3, targetId: 103, surfaceKind: 'robot-armor', ammoType: '17mm' }, 3);
    expect(played).toEqual([]);
    ctrl.handleArmorHit({ shooterId: 103, targetId: 3, surfaceKind: 'robot-armor', ammoType: '17mm' }, 3);
    nowMs += 100;
    ctrl.handleArmorHit({ shooterId: 101, targetId: 3, surfaceKind: 'robot-armor', ammoType: '42mm' }, 3);
    expect(played).toEqual(['hit_17mm', 'hit_42mm']);
    played.length = 0;

    // Seed baseline match snapshot (no spurious SFX on initial frame)
    const snap0 = makeSnapshot();
    ctrl.handleMatchSnapshot(snap0, { localRobotId: 3, viewerTeam: 'red', openBaseBitmask: 0 });
    expect(played).toEqual([]);

    // Power rune activated + base armor unfold + local level-up + own base hit (alarm starts 30s cooldown)
    const snap1 = makeSnapshot({
      sequence: 2,
      redBaseHp: 9800,
      rune: { ...snap0.rune, redStage: 2 },
      robots: snap0.robots.map((r) => (r.robotId === 3 ? { ...r, level: 2 } : r)),
    });
    ctrl.handleMatchSnapshot(snap1, { localRobotId: 3, viewerTeam: 'red', openBaseBitmask: 1 });
    expect(played).toEqual(['rune_activate', 'base_unfold', 'base_alarm', 'level_up']);
    played.length = 0;

    // Second base hit 10s later MUST be suppressed by official 30s cooldown
    nowMs += 10_000;
    const snap2 = makeSnapshot({
      ...snap1,
      sequence: 3,
      redBaseHp: 9600,
    });
    ctrl.handleMatchSnapshot(snap2, { localRobotId: 3, viewerTeam: 'red', openBaseBitmask: 1 });
    expect(played).toEqual([]);

    // Base hit after 30s cooldown expires plays base_alarm again
    nowMs += BASE_ALARM_COOLDOWN_MS;
    const snap3 = makeSnapshot({
      ...snap2,
      sequence: 4,
      redBaseHp: 9400,
    });
    ctrl.handleMatchSnapshot(snap3, { localRobotId: 3, viewerTeam: 'red', openBaseBitmask: 1 });
    expect(played).toEqual(['base_alarm']);
    played.length = 0;

    // First blood + robot death (Red 3 kills Blue 103)
    const snap4 = makeSnapshot({
      ...snap3,
      sequence: 5,
      robots: snap3.robots.map((r) =>
        r.robotId === 3
          ? { ...r, kills: 1 }
          : r.robotId === 103
            ? { ...r, hp: 0, isAlive: false }
            : r,
      ),
    });
    ctrl.handleMatchSnapshot(snap4, { localRobotId: 3, viewerTeam: 'red', openBaseBitmask: 1 });
    expect(played).toEqual(['robot_death', 'firstblood']);
    played.length = 0;

    // Second kill wipes Blue team (103 + 104 both dead) -> robot_death + ace
    const snap5 = makeSnapshot({
      ...snap4,
      sequence: 6,
      robots: snap4.robots.map((r) =>
        r.robotId === 3
          ? { ...r, kills: 2 }
          : r.robotId === 104
            ? { ...r, hp: 0, isAlive: false }
            : r,
      ),
    });
    ctrl.handleMatchSnapshot(snap5, { localRobotId: 3, viewerTeam: 'red', openBaseBitmask: 1 });
    expect(played).toEqual(['robot_death', 'ace']);
    played.length = 0;

    // Base destroyed -> base_destroyed
    const snap6 = makeSnapshot({
      ...snap5,
      sequence: 7,
      redBaseHp: 0,
    });
    ctrl.handleMatchSnapshot(snap6, { localRobotId: 3, viewerTeam: 'red', openBaseBitmask: 1 });
    expect(played).toEqual(['base_destroyed']);

    ctrl.dispose();
  });

  it('ArenaViewportController armor hit feedback plays official hit_17mm/hit_42mm ONLY on incoming hits, NEVER on outgoing hits', () => {
    const playSfxSpy = vi.spyOn(audioManager, 'playSfx').mockResolvedValue(true);
    const visualHits: Array<{ timestampMs: number; isKill?: boolean; relativeAngleRad?: number }> = [];
    const fakeSession: {
      onArmorHit?: (hit: {
        shooterId: number;
        shotId: number;
        targetId: number;
        armorId: number;
        surfaceKind: 'robot-armor';
        ammoType: '17mm' | '42mm';
        hitPosXMm: number;
        hitPosYMm: number;
        worldPosition: { x: number; y: number; z: number };
        impactNormalSpeedMps: number;
        flightTimeSeconds: number;
      }) => void;
      getPhysicsBridge: () => null;
      getLatestRenderFrame: () => null;
    } = {
      getPhysicsBridge: () => null,
      getLatestRenderFrame: () => null,
    };
    const controller = new ArenaViewportController(
      { onArmorHit: (h) => visualHits.push(h) },
      { runtime: { session: fakeSession } as never, now: () => 12345 },
    );
    const unbind = controller.bindArmorHitFeedback(3);
    try {
      // Outgoing hit (shooterId === local robot) -> visual hitmarker ONLY, ZERO SFX
      fakeSession.onArmorHit?.({
        shooterId: 3,
        shotId: 1,
        targetId: 103,
        armorId: 0,
        surfaceKind: 'robot-armor',
        ammoType: '17mm',
        hitPosXMm: 0,
        hitPosYMm: 0,
        worldPosition: { x: 1, y: 2, z: 0.5 },
        impactNormalSpeedMps: 24,
        flightTimeSeconds: 0.1,
      });
      expect(visualHits).toHaveLength(1);
      expect(playSfxSpy).not.toHaveBeenCalled();

      // Incoming hit (targetId === local robot) -> visual feedback AND official hit_17mm SFX
      fakeSession.onArmorHit?.({
        shooterId: 103,
        shotId: 2,
        targetId: 3,
        armorId: 1,
        surfaceKind: 'robot-armor',
        ammoType: '17mm',
        hitPosXMm: 0,
        hitPosYMm: 0,
        worldPosition: { x: 0, y: 0, z: 0.5 },
        impactNormalSpeedMps: 24,
        flightTimeSeconds: 0.1,
      });
      expect(visualHits).toHaveLength(2);
      expect(playSfxSpy).toHaveBeenCalledWith('hit_17mm');
    } finally {
      unbind();
      playSfxSpy.mockRestore();
    }
  });
});
