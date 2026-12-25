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
});
