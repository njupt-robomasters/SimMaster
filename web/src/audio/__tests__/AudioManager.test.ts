import { describe, expect, it } from 'vitest';
import { AUDIO_TRACKS, AudioManager } from '../AudioManager';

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
    manager.playSfx('hitmarker');
    manager.playSfx('launch-17mm');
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
});
