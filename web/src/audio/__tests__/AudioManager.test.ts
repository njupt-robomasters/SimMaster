import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MatchStage, type MatchRobotSnapshot, type MatchSnapshot } from '@/contracts';
import { ArenaViewportController } from '@/app/ArenaViewportController';
import { SimMasterRuntime } from '@/app/SimMasterRuntime';
import { useAppStore } from '@/store';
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
      expect(mEntry!.bundleId).toBe('audio_sfx_combat');
      expect(mEntry!.stage).toBe(2);
    }

    // All 21 clips stay compact (< 1.5 MiB total)
    expect(totalBytes).toBeLessThan(1.5 * 1024 * 1024);
    for (const track of Object.values(AUDIO_TRACKS)) {
      const file = manifestByPath.get(track.path);
      if (track.channel === 'sfx') {
        expect(file).toMatchObject({ bundleId: 'audio_sfx_combat', stage: 2 });
      } else if (track.id === 'robot_heart') {
        expect(file).toMatchObject({ bundleId: 'audio_menu', stage: 1 });
      } else {
        expect(file).toMatchObject({ bundleId: 'audio_bgm', stage: 3 });
      }
    }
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
    expect(AUDIO_TRACKS.prep_3min.path).toBe('audio/bgm/prep_3min.mp3');
    expect(AUDIO_TRACKS.match_loop.path).toBe('audio/bgm/match_loop.mp3');
    expect(AUDIO_TRACKS.robot_heart.path).toBe('audio/bgm/robot_heart.mp3');
    expect(AUDIO_TRACKS.countdown_5s.path).toBe('audio/bgm/countdown_5s.mp3');
    expect(AUDIO_TRACKS.match_end.path).toBe('audio/bgm/match_end.mp3');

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

      const rune = manager.preloadSfx('rune_activate');
      const repeated = manager.preloadSfx('rune_activate');
      expect(await Promise.all([rune, repeated])).toEqual([true, true]);
      expect(bufferSourceCount).toBe(2);
      expect(await manager.playSfx('rune_activate')).toBe(true);
      expect(fetchedPaths).toEqual(['audio/sfx/fire_17mm.mp3', 'audio/sfx/rune_activate.mp3']);
      expect(bufferSourceCount).toBe(3);

      // Muted or sfxVolume=0 produces ZERO playback
      manager.setSfxVolume(0);
      expect(await manager.playSfx('fire_42mm')).toBe(false);
      manager.setSfxVolume(0.8);
      manager.setMuted(true);
      expect(await manager.playSfx('level_up')).toBe(false);
      expect(await manager.preloadSfx('level_up')).toBe(false);
      expect(fetchedPaths).toHaveLength(2);
      expect(bufferSourceCount).toBe(3);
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

  it('prepares the activation cue on the first lit group and plays it only on completion', () => {
    const audio = {
      preloadSfx: vi.fn(async () => true),
      playSfx: vi.fn(async () => true),
    };
    const controller = new GameplaySfxController({ audio });
    const context = { localRobotId: 3, viewerTeam: 'red' as const };
    const initial = makeSnapshot();
    const lit = makeSnapshot({ rune: { ...initial.rune, blueStage: 1 } });
    controller.handleMatchSnapshot(initial, context);
    expect(audio.preloadSfx).not.toHaveBeenCalled();
    controller.handleMatchSnapshot(lit, context);
    controller.handleMatchSnapshot(lit, context);
    expect(audio.preloadSfx).toHaveBeenCalledExactlyOnceWith('rune_activate');
    expect(audio.playSfx).not.toHaveBeenCalled();
    controller.handleMatchSnapshot(makeSnapshot({ rune: { ...lit.rune, blueStage: 2 } }), context);
    expect(audio.playSfx).toHaveBeenCalledExactlyOnceWith('rune_activate');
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

  it('silences BGM during countdown and holds settlement BGM until match_end SFX completes (with early cancellation)', async () => {
    const startedCueSources: Array<{ onended: (() => void) | null; stopped: boolean }> = [];
    const createdAudioElements: Array<{ src: string; paused: boolean; playCalls: number }> = [];

    class SequencedAudio {
      src: string;
      loop = false;
      preload = '';
      muted = false;
      volume = 1;
      paused = true;
      playCalls = 0;

      constructor(url = '') {
        this.src = url;
        createdAudioElements.push(this);
      }

      play(): Promise<void> {
        this.paused = false;
        this.playCalls += 1;
        return Promise.resolve();
      }

      pause(): void {
        this.paused = true;
      }
    }

    class SequencedAudioContext {
      state = 'running';
      currentTime = 0;
      sampleRate = 48000;
      destination = {};

      createGain() {
        return {
          gain: {
            value: 1,
            setValueAtTime: () => {},
            setTargetAtTime: () => {},
            cancelScheduledValues: () => {},
            linearRampToValueAtTime: () => {},
            exponentialRampToValueAtTime: () => {},
          },
          connect: () => {},
        };
      }

      createMediaElementSource() {
        return { connect: () => {}, disconnect: () => {} };
      }

      decodeAudioData() {
        return Promise.resolve({ duration: 5.0 } as AudioBuffer);
      }

      createBufferSource() {
        const rec = { onended: null as (() => void) | null, stopped: false };
        startedCueSources.push(rec);
        return {
          buffer: null,
          get onended() {
            return rec.onended;
          },
          set onended(fn: (() => void) | null) {
            rec.onended = fn;
          },
          connect: () => {},
          disconnect: () => {},
          start: () => {},
          stop: () => {
            rec.stopped = true;
          },
        };
      }

      resume() {
        return Promise.resolve();
      }

      close() {
        return Promise.resolve();
      }
    }

    const origAudio = (globalThis as { Audio?: unknown }).Audio;
    const origAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
    (globalThis as { Audio?: unknown }).Audio = SequencedAudio;
    (globalThis as { AudioContext?: unknown }).AudioContext = SequencedAudioContext;

    try {
      const manager = new AudioManager({
        defaultBgmVolume: 0.5,
        defaultSfxVolume: 0.8,
        defaultMuted: false,
        storageKey: 'simmaster.audio.timing.test',
        assetManager: {
          getObjectUrl: async (path) => `blob:${path}`,
          getArrayBuffer: async () => new ArrayBuffer(32),
          getAssetUrl: (path) => `./assets/${path}`,
        },
      });

      // 1. Preparation BGM plays
      expect(await manager.playBgm('prep_3min', { fadeMs: 0 })).toBe(true);
      expect(manager.getState().activeBgm).toBe('prep_3min');
      expect(createdAudioElements).toHaveLength(1);
      expect(createdAudioElements[0].paused).toBe(false);

      // 2. Countdown5s: stop BGM immediately (NO BGM during countdown), play countdown_5s cue ONLY
      manager.stopBgm(0);
      expect(manager.getState().activeBgm).toBeNull();
      expect(createdAudioElements[0].paused).toBe(true);

      const flushMicrotasks = async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      };
      const countdownCuePromise = manager.playCue('countdown_5s');
      await flushMicrotasks();
      expect(startedCueSources).toHaveLength(1);
      expect(manager.isCuePlaying('countdown_5s')).toBe(true);
      expect(manager.getState().activeBgm).toBeNull();
      expect(createdAudioElements).toHaveLength(1); // Zero match_loop created during countdown!

      // 3. Entering InProgress while countdown_5s is finishing waits for countdown_5s onended, THEN starts match_loop
      const matchBgmAfterCountdown = manager.playBgmAfterActiveCue('countdown_5s', 'match_loop', { fadeMs: 0 });
      await Promise.resolve();
      expect(manager.getState().activeBgm).toBeNull();
      expect(createdAudioElements).toHaveLength(1);

      startedCueSources[0].onended?.();
      expect(await countdownCuePromise).toBe(true);
      expect(await matchBgmAfterCountdown).toBe(true);
      expect(manager.getState().activeBgm).toBe('match_loop');
      expect(createdAudioElements).toHaveLength(2);
      expect(createdAudioElements[1].src).toContain('match_loop');
      expect(createdAudioElements[1].paused).toBe(false);

      // 4. MatchStage.Paused pauses match_loop in place without switching tracks, and resumeBgm resumes it
      manager.pauseBgm();
      expect(manager.getState().activeBgm).toBe('match_loop');
      expect(createdAudioElements[1].paused).toBe(true);
      manager.resumeBgm();
      expect(createdAudioElements[1].paused).toBe(false);

      // 5. Settlement: immediately silences match_loop BGM, plays match_end SFX to FULL completion, THEN resumes robot_heart
      const settlementPromise = manager.playCueThenBgm('match_end', 'robot_heart', { fadeMs: 0 });
      expect(manager.getState().activeBgm).toBeNull();
      expect(createdAudioElements[1].paused).toBe(true);

      await flushMicrotasks();
      expect(startedCueSources).toHaveLength(2);
      // BGM MUST still be completely silent while match_end SFX is playing!
      expect(manager.getState().activeBgm).toBeNull();
      expect(createdAudioElements).toHaveLength(2);

      // Complete match_end SFX -> robot_heart BGM starts ONLY now!
      startedCueSources[1].onended?.();
      expect(await settlementPromise).toBe(true);
      expect(manager.getState().activeBgm).toBe('robot_heart');
      expect(createdAudioElements).toHaveLength(3);
      expect(createdAudioElements[2].src).toContain('robot_heart');

      // 6. Early cancellation: resetting/switching stage before match_end completes stops SFX & cancels pending BGM
      const interruptedSettlement = manager.playCueThenBgm('match_end', 'robot_heart', { fadeMs: 0 });
      await flushMicrotasks();
      expect(startedCueSources).toHaveLength(3);
      expect(manager.getState().activeBgm).toBeNull();

      // Match resets to prep_3min mid-SFX
      expect(await manager.playBgm('prep_3min', { fadeMs: 0 })).toBe(true);
      expect(startedCueSources[2].stopped).toBe(true);
      expect(await interruptedSettlement).toBe(false);
      // Stale onended callback cannot overwrite prep_3min with robot_heart
      startedCueSources[2].onended?.();
      await Promise.resolve();
      expect(manager.getState().activeBgm).toBe('prep_3min');

      manager.dispose();
    } finally {
      if (origAudio === undefined) {
        delete (globalThis as { Audio?: unknown }).Audio;
      } else {
        (globalThis as { Audio?: unknown }).Audio = origAudio;
      }
      if (origAudioCtx === undefined) {
        delete (globalThis as { AudioContext?: unknown }).AudioContext;
      } else {
        (globalThis as { AudioContext?: unknown }).AudioContext = origAudioCtx;
      }
    }
  });

  it('orchestrates SimMasterRuntime BGM across SelfCheck, silent Countdown5s, InProgress, Paused, Settlement SFX-before-BGM, and Menu return', async () => {
    const playBgmSpy = vi.spyOn(audioManager, 'playBgm').mockResolvedValue(true);
    const stopBgmSpy = vi.spyOn(audioManager, 'stopBgm').mockImplementation(() => {});
    const pauseBgmSpy = vi.spyOn(audioManager, 'pauseBgm').mockImplementation(() => {});
    const resumeBgmSpy = vi.spyOn(audioManager, 'resumeBgm').mockImplementation(() => {});
    const playCueSpy = vi.spyOn(audioManager, 'playCue').mockResolvedValue(true);
    const stopCueSpy = vi.spyOn(audioManager, 'stopCue').mockImplementation(() => {});
    const playCueThenBgmSpy = vi.spyOn(audioManager, 'playCueThenBgm').mockResolvedValue(true);
    const playBgmAfterActiveCueSpy = vi
      .spyOn(audioManager, 'playBgmAfterActiveCue')
      .mockResolvedValue(true);
    const getStateSpy = vi.spyOn(audioManager, 'getState').mockReturnValue({
      bgmVolume: 0.5,
      sfxVolume: 0.7,
      muted: false,
      unlocked: true,
      activeBgm: 'match_loop',
    });

    const rt = new SimMasterRuntime({ registerGlobalDiag: false, enableWasmWorker: false });
    const syncBgm = () => (rt as unknown as { syncBgmForCurrentContext: () => void }).syncBgmForCurrentContext();
    const setStage = (stage: MatchStage) => {
      const base = rt.session.getLatestMatchSnapshot();
      useAppStore.getState().setMatchSnapshot({ ...base, stage } as MatchSnapshot);
      syncBgm();
    };

    try {
      useAppStore.getState().resetStore();
      useAppStore.getState().setScreen('arena');

      // NotStarted -> robot_heart
      setStage(MatchStage.NotStarted);
      expect(playBgmSpy).toHaveBeenLastCalledWith('robot_heart');

      // Preparation -> prep_3min
      setStage(MatchStage.Preparation);
      expect(playBgmSpy).toHaveBeenLastCalledWith('prep_3min');

      // SelfCheck -> stays on prep_3min (NEVER falls back to robot_heart!)
      playBgmSpy.mockClear();
      setStage(MatchStage.SelfCheck);
      expect(playBgmSpy).toHaveBeenCalledWith('prep_3min');
      expect(playBgmSpy).not.toHaveBeenCalledWith('robot_heart');

      // Countdown5s -> stops BGM (NO BGM!) and plays ONLY countdown_5s cue
      playBgmSpy.mockClear();
      stopBgmSpy.mockClear();
      playCueSpy.mockClear();
      setStage(MatchStage.Countdown5s);
      expect(stopBgmSpy).toHaveBeenCalledWith(0);
      expect(playCueSpy).toHaveBeenCalledWith('countdown_5s');
      expect(playBgmSpy).not.toHaveBeenCalled();

      // InProgress -> starts match_loop AFTER active countdown_5s finishes
      playBgmAfterActiveCueSpy.mockClear();
      setStage(MatchStage.InProgress);
      expect(playBgmAfterActiveCueSpy).toHaveBeenCalledWith('countdown_5s', 'match_loop', { fadeMs: 0 });

      // Paused -> pauses BGM in place instead of switching to robot_heart
      playBgmSpy.mockClear();
      pauseBgmSpy.mockClear();
      setStage(MatchStage.Paused);
      expect(pauseBgmSpy).toHaveBeenCalledTimes(1);
      expect(playBgmSpy).not.toHaveBeenCalled();

      // Resume to InProgress -> resumes paused match_loop cleanly
      resumeBgmSpy.mockClear();
      setStage(MatchStage.InProgress);
      expect(resumeBgmSpy).toHaveBeenCalledTimes(1);

      // Settlement -> plays match_end SFX to completion BEFORE resuming robot_heart
      playBgmSpy.mockClear();
      playCueThenBgmSpy.mockClear();
      setStage(MatchStage.Settlement);
      expect(playCueThenBgmSpy).toHaveBeenCalledWith('match_end', 'robot_heart', { fadeMs: 250 });
      expect(playBgmSpy).not.toHaveBeenCalled();

      // Leaving to menu -> stops active cue and plays menu robot_heart cleanly
      playBgmSpy.mockClear();
      stopCueSpy.mockClear();
      stopBgmSpy.mockClear();
      useAppStore.getState().setScreen('menu');
      syncBgm();
      expect(stopCueSpy).toHaveBeenCalledTimes(1);
      expect(playBgmSpy).toHaveBeenCalledWith('robot_heart');
      expect(stopBgmSpy).not.toHaveBeenCalled();
    } finally {
      rt.session.dispose();
      void rt.multiplayer.dispose();
      useAppStore.getState().resetStore();
      playBgmSpy.mockRestore();
      stopBgmSpy.mockRestore();
      pauseBgmSpy.mockRestore();
      resumeBgmSpy.mockRestore();
      playCueSpy.mockRestore();
      stopCueSpy.mockRestore();
      playCueThenBgmSpy.mockRestore();
      playBgmAfterActiveCueSpy.mockRestore();
      getStateSpy.mockRestore();
    }
  });

  it('preserves First Blood, killstreaks, and 30s Base Alarm cooldown across MatchStage.Paused -> InProgress resume', () => {
    const played: SfxTrackId[] = [];
    let nowMs = 50_000;
    const ctrl = new GameplaySfxController({
      audio: {
        playSfx: async (id) => {
          played.push(id);
          return true;
        },
      },
      now: () => nowMs,
    });

    const snap0 = makeSnapshot({
      sequence: 1,
      robots: [
        makeRobot({ robotId: 3, team: 'red' }),
        makeRobot({ robotId: 4, team: 'red' }),
        makeRobot({ robotId: 103, team: 'blue' }),
        makeRobot({ robotId: 104, team: 'blue' }),
        makeRobot({ robotId: 107, team: 'blue' }),
      ],
    });
    ctrl.handleMatchSnapshot(snap0, { localRobotId: 3, viewerTeam: 'red', openBaseBitmask: 0 });

    // First Blood + Base Alarm triggered before Pause
    const snap1 = makeSnapshot({
      ...snap0,
      sequence: 2,
      redBaseHp: 9800,
      robots: snap0.robots.map((r) =>
        r.robotId === 3
          ? { ...r, kills: 1 }
          : r.robotId === 103
            ? { ...r, hp: 0, isAlive: false }
            : r,
      ),
    });
    ctrl.handleMatchSnapshot(snap1, { localRobotId: 3, viewerTeam: 'red', openBaseBitmask: 0 });
    expect(played).toEqual(['base_alarm', 'robot_death', 'firstblood']);
    played.length = 0;

    // Pause then Resume
    const snapPaused = makeSnapshot({ ...snap1, sequence: 3, stage: MatchStage.Paused });
    ctrl.handleMatchSnapshot(snapPaused, { localRobotId: 3, viewerTeam: 'red', openBaseBitmask: 0 });
    const snapResumed = makeSnapshot({ ...snap1, sequence: 4, stage: MatchStage.InProgress });
    ctrl.handleMatchSnapshot(snapResumed, { localRobotId: 3, viewerTeam: 'red', openBaseBitmask: 0 });
    expect(played).toEqual([]);

    // 5s after resume: another Base hit MUST stay suppressed by 30s cooldown, AND Red 3's 2nd kill MUST play `doublekill` (NOT duplicate `firstblood`!)
    nowMs += 5_000;
    const snap2 = makeSnapshot({
      ...snapResumed,
      sequence: 5,
      redBaseHp: 9600,
      robots: snapResumed.robots.map((r) =>
        r.robotId === 3
          ? { ...r, kills: 2 }
          : r.robotId === 104
            ? { ...r, hp: 0, isAlive: false }
            : r,
      ),
    });
    ctrl.handleMatchSnapshot(snap2, { localRobotId: 3, viewerTeam: 'red', openBaseBitmask: 0 });
    expect(played).toEqual(['robot_death', 'doublekill']);

    ctrl.dispose();
  });

  it('enforces suspended-context start gate, cue fallback stop/disconnect, unmute unlock/resume, fade cancel resolution, fallback SFX tracking, and dispose reset', async () => {
    vi.useFakeTimers();
    let ctxState: AudioContextState = 'suspended';
    let allowResume = false;
    let resumeCalls = 0;
    let startCalls = 0;
    let stopCalls = 0;
    let disconnectCalls = 0;
    const fallbackAudioEls: Array<{ paused: boolean; src: string; muted: boolean; volume: number }> = [];

    class MockEl {
      src: string;
      loop = false;
      preload = '';
      muted = false;
      volume = 1;
      paused = true;
      duration = 0;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url = '') {
        this.src = url;
        fallbackAudioEls.push(this);
      }
      play(): Promise<void> {
        this.paused = false;
        return Promise.resolve();
      }
      pause(): void {
        this.paused = true;
      }
    }

    class GuardedAudioContext {
      get state() {
        return ctxState;
      }
      currentTime = 0;
      sampleRate = 48000;
      destination = {};
      createGain() {
        return {
          gain: {
            value: 1,
            setValueAtTime: () => {},
            setTargetAtTime: () => {},
            cancelScheduledValues: () => {},
          },
          connect: () => {},
        };
      }
      createMediaElementSource() {
        return { connect: () => {}, disconnect: () => {} };
      }
      decodeAudioData() {
        return Promise.resolve({ duration: 0.1 } as AudioBuffer);
      }
      createBufferSource() {
        return {
          buffer: null,
          onended: null as (() => void) | null,
          connect: () => {},
          disconnect: () => {
            disconnectCalls += 1;
          },
          start: () => {
            startCalls += 1;
          },
          stop: () => {
            stopCalls += 1;
          },
        };
      }
      resume() {
        resumeCalls += 1;
        if (allowResume) ctxState = 'running';
        return Promise.resolve();
      }
      close() {
        ctxState = 'closed';
        return Promise.resolve();
      }
    }

    const origAudio = (globalThis as { Audio?: unknown }).Audio;
    const origAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
    (globalThis as { Audio?: unknown }).Audio = MockEl;
    (globalThis as { AudioContext?: unknown }).AudioContext = GuardedAudioContext;

    try {
      const manager = new AudioManager({
        defaultBgmVolume: 0.5,
        defaultSfxVolume: 0.8,
        defaultMuted: false,
        storageKey: 'simmaster.audio.wt79.guard.test',
        assetManager: {
          getObjectUrl: async (p) => `blob:${p}`,
          getArrayBuffer: async () => new ArrayBuffer(16),
          getAssetUrl: (p) => `./assets/${p}`,
        },
      });

      // 1. Suspended AudioContext drops playSfx & playCue cleanly without calling source.start(0)
      expect(await manager.playSfx('fire_17mm')).toBe(false);
      expect(await manager.playCue('countdown_5s')).toBe(false);
      expect(startCalls).toBe(0);

      // 2. Allow resume: playBgmInternal resumes suspended ctx; cue fallback timer stops & disconnects source
      allowResume = true;
      expect(await manager.playBgm('match_loop', { fadeMs: 0 })).toBe(true);
      expect(resumeCalls).toBeGreaterThanOrEqual(1);
      expect(ctxState).toBe('running');

      const cueDone = manager.playCue('countdown_5s');
      await vi.advanceTimersByTimeAsync(300);
      expect(await cueDone).toBe(true);
      expect(startCalls).toBe(1);
      expect(stopCalls).toBeGreaterThanOrEqual(1);
      expect(disconnectCalls).toBeGreaterThanOrEqual(1);

      // 3. Mid-fade cancellation by pauseBgm() resolves fadeOutBgmElement Promise immediately (never hangs!)
      const switchPromise = manager.playBgm('robot_heart', { fadeMs: 300 });
      await vi.advanceTimersByTimeAsync(30);
      manager.pauseBgm();
      expect(await switchPromise).toBe(false);

      // 4. setMuted(false) calls unlock() synchronously before resuming BGM
      ctxState = 'suspended';
      manager.resumeBgm();
      manager.setMuted(true);
      const unlockSpy = vi.spyOn(manager, 'unlock');
      manager.setMuted(false);
      expect(unlockSpy).toHaveBeenCalledTimes(1);
      unlockSpy.mockRestore();

      // 5. Tracked HTMLAudioElement fallback SFX stops immediately on mute & dispose
      const fallbackOnlyMgr = new AudioManager({
        defaultBgmVolume: 0.5,
        defaultSfxVolume: 0.8,
        defaultMuted: false,
        storageKey: 'simmaster.audio.wt79.fallback.test',
        assetManager: {
          getObjectUrl: async (p) => `blob:${p}`,
          getArrayBuffer: async () => new ArrayBuffer(0), // force HTMLAudioElement fallback path
          getAssetUrl: (p) => `./assets/${p}`,
        },
      });
      const countBefore = fallbackAudioEls.length;
      expect(await fallbackOnlyMgr.playSfx('hit_17mm')).toBe(true);
      expect(fallbackAudioEls.length).toBe(countBefore + 1);
      const sfxEl = fallbackAudioEls[fallbackAudioEls.length - 1]!;
      expect(sfxEl.paused).toBe(false);
      fallbackOnlyMgr.setMuted(true);
      expect(sfxEl.paused).toBe(true);
      expect(sfxEl.src).toBe('');

      // 6. dispose() resets unlocked=false and activeBgm=null
      expect(manager.getState().activeBgm).not.toBeNull();
      manager.dispose();
      expect(manager.getState().unlocked).toBe(false);
      expect(manager.getState().activeBgm).toBeNull();

      fallbackOnlyMgr.dispose();
    } finally {
      vi.useRealTimers();
      if (origAudio === undefined) {
        delete (globalThis as { Audio?: unknown }).Audio;
      } else {
        (globalThis as { Audio?: unknown }).Audio = origAudio;
      }
      if (origAudioCtx === undefined) {
        delete (globalThis as { AudioContext?: unknown }).AudioContext;
      } else {
        (globalThis as { AudioContext?: unknown }).AudioContext = origAudioCtx;
      }
    }
  });
});
