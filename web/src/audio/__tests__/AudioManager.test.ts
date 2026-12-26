import { describe, expect, it, vi } from 'vitest';
import { ArenaViewportController } from '@/app/ArenaViewportController';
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
});
