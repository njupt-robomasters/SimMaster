import { describe, expect, it, vi } from 'vitest';
import { ArenaViewportController } from '@/app/ArenaViewportController';
import { SimMasterRuntime } from '@/app/SimMasterRuntime';
import { useAppStore } from '@/store';
import { MatchStage, type MatchSnapshot } from '@/contracts';
import { AUDIO_TRACKS, AudioManager, audioManager } from '../AudioManager';

describe('AudioManager', () => {
  it('manages independent BGM/SFX volumes, mute toggle, and degrades cleanly without AudioContext', async () => {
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

    // Must never throw when WebAudio / HTMLAudioElement are unavailable.
    manager.playSfx('launch-17mm');
    manager.playSfx('launch-42mm');
    await manager.playCue('countdown_5s');
    expect(AUDIO_TRACKS.prep_3min.path).toBe('audio/prep_3min.mp3');
    expect(AUDIO_TRACKS.match_loop.path).toBe('audio/match_loop.mp3');
    expect(AUDIO_TRACKS.robot_heart.path).toBe('audio/robot_heart.mp3');
    expect(AUDIO_TRACKS.countdown_5s.path).toBe('audio/countdown_5s.mp3');
    expect(AUDIO_TRACKS.match_end.path).toBe('audio/match_end.mp3');

    unsubscribe();
    manager.dispose();
  });

  it('routes previewBgm() strictly through bgmGain (respects bgmVolume & mute independently of sfxVolume)', () => {
    const createdGains: Array<{ id: number; connections: unknown[]; gain: { value: number; setTargetAtTime: () => void; setValueAtTime: () => void; linearRampToValueAtTime: () => void; exponentialRampToValueAtTime: () => void } }> = [];
    const connectedDests: unknown[] = [];

    class MockGainNode {
      id = createdGains.length;
      connections: unknown[] = [];
      gain = {
        value: 1,
        setTargetAtTime: () => {},
        setValueAtTime: () => {},
        linearRampToValueAtTime: () => {},
        exponentialRampToValueAtTime: () => {},
      };
      connect(dest: unknown) {
        this.connections.push(dest);
        connectedDests.push(dest);
      }
    }

    class MockOscillatorNode {
      type = 'sine';
      frequency = { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} };
      connect(dest: unknown) {
        connectedDests.push(dest);
      }
      start() {}
      stop() {}
    }

    class MockAudioContext {
      state = 'running';
      currentTime = 0;
      destination = { kind: 'destination' };
      createGain() {
        const g = new MockGainNode();
        createdGains.push(g);
        return g;
      }
      createOscillator() {
        return new MockOscillatorNode();
      }
      resume() {
        return Promise.resolve();
      }
      close() {
        return Promise.resolve();
      }
    }

    const origAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
    (globalThis as { AudioContext?: unknown }).AudioContext = MockAudioContext;
    try {
      const manager = new AudioManager({
        defaultBgmVolume: 0.5,
        defaultSfxVolume: 0,
        defaultMuted: false,
        storageKey: 'simmaster.audio.preview.test',
      });

      // Even with sfxVolume === 0, previewBgm() plays strictly through bgmGain (index 1: [master=0, bgm=1, sfx=2])
      expect(manager.previewBgm()).toBe(true);
      const bgmGain = createdGains[1];
      const sfxGain = createdGains[2];
      expect(connectedDests).toContain(bgmGain);
      expect(connectedDests.filter((d) => d === sfxGain)).toHaveLength(0);

      // Muting silences previewBgm() even when sfxVolume === 1
      manager.setSfxVolume(1.0);
      manager.setMuted(true);
      expect(manager.previewBgm()).toBe(false);

      // Zeroing bgmVolume silences previewBgm() even when unmuted and sfxVolume === 1
      manager.setMuted(false);
      manager.setBgmVolume(0);
      expect(manager.previewBgm()).toBe(false);

      manager.dispose();
    } finally {
      if (origAudioCtx === undefined) {
        delete (globalThis as { AudioContext?: unknown }).AudioContext;
      } else {
        (globalThis as { AudioContext?: unknown }).AudioContext = origAudioCtx;
      }
    }
  });

  it('produces zero audio on armor hits (both outgoing and incoming) while preserving firing/UI/countdown SFX', () => {
    let oscillatorCount = 0;
    let bufferSourceCount = 0;

    class CountingGainNode {
      gain = {
        value: 1,
        setTargetAtTime: () => {},
        setValueAtTime: () => {},
        linearRampToValueAtTime: () => {},
        exponentialRampToValueAtTime: () => {},
      };
      connect() {}
    }

    class CountingAudioContext {
      state = 'running';
      currentTime = 0;
      sampleRate = 48000;
      destination = {};
      createGain() {
        return new CountingGainNode();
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
      createBuffer(_channels: number, length: number) {
        const data = new Float32Array(length);
        return { getChannelData: () => data };
      }
      createBufferSource() {
        bufferSourceCount += 1;
        return { buffer: null, connect() {}, start() {}, stop() {} };
      }
      createBiquadFilter() {
        return {
          type: 'bandpass',
          frequency: { setValueAtTime: () => {} },
          Q: { setValueAtTime: () => {} },
          connect() {},
        };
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
        defaultSfxVolume: 1.0,
        defaultMuted: false,
        storageKey: 'simmaster.audio.nohit.test',
      });

      // Unknown / legacy hitmarker kind produces ZERO audio nodes
      manager.playSfx('hitmarker' as never);
      expect(oscillatorCount).toBe(0);
      expect(bufferSourceCount).toBe(0);

      // Firing, UI, and countdown SFX still synthesize cleanly
      manager.playSfx('launch-17mm');
      expect(oscillatorCount).toBeGreaterThan(0);
      expect(bufferSourceCount).toBeGreaterThan(0);

      const beforeCountdown = oscillatorCount;
      manager.playSfx('countdown-tick');
      expect(oscillatorCount).toBeGreaterThan(beforeCountdown);

      manager.dispose();
    } finally {
      if (origAudioCtx === undefined) {
        delete (globalThis as { AudioContext?: unknown }).AudioContext;
      } else {
        (globalThis as { AudioContext?: unknown }).AudioContext = origAudioCtx;
      }
    }

    // Verify ArenaViewportController armor hit binding triggers visual callbacks only, NEVER hit SFX
    const playSfxSpy = vi.spyOn(audioManager, 'playSfx');
    const visualHits: Array<{ timestampMs: number; isKill?: boolean; relativeAngleRad?: number }> = [];
    const fakeSession: {
      onArmorHit?: (hit: {
        shooterId: number;
        targetId: number;
        worldPosition: [number, number, number];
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
      // Outgoing hit (shooterId === local robot)
      fakeSession.onArmorHit?.({ shooterId: 3, targetId: 103, worldPosition: [1, 2, 0.5] });
      // Incoming hit (targetId === local robot)
      fakeSession.onArmorHit?.({ shooterId: 103, targetId: 3, worldPosition: [0, 0, 0.5] });

      expect(visualHits).toHaveLength(2);
      expect(playSfxSpy).not.toHaveBeenCalled();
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

      const countdownCuePromise = manager.playCue('countdown_5s');
      await Promise.resolve();
      await Promise.resolve();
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

      await Promise.resolve();
      await Promise.resolve();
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
      await Promise.resolve();
      await Promise.resolve();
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
});
