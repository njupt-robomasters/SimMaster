import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetIntegrityError } from '@/assets/assetIntegrity';
import { AudioManager } from '../AudioManager';

class TestAudio extends EventTarget {
  static instances: TestAudio[] = [];
  muted = false;
  volume = 1;
  duration = 3;
  paused = true;
  playbackRate = 1;
  constructor(public src: string) {
    super();
    TestAudio.instances.push(this);
  }
  async play(): Promise<void> { this.paused = false; }
  pause(): void { this.paused = true; }
}

describe('audio playback across source and stage changes', () => {
  beforeEach(() => {
    TestAudio.instances.length = 0;
    vi.stubGlobal('localStorage', undefined);
    vi.stubGlobal('AudioContext', undefined);
    vi.stubGlobal('webkitAudioContext', undefined);
    vi.stubGlobal('Audio', TestAudio);
  });

  afterEach(() => vi.unstubAllGlobals());

  it('honors a synchronous track change during settlement even with SFX volume at zero', async () => {
    const manager = new AudioManager({ defaultSfxVolume: 0 });
    try {
      await manager.playBgm('match_loop');
      let redirect: Promise<boolean> | undefined;
      manager.onStateChange(state => {
        if (!state.activeBgm && !redirect) redirect = manager.playBgm('prep_3min', { fadeMs: 0 });
      });
      expect(await manager.playCueThenBgm('match_end', 'robot_heart')).toBe(false);
      expect(await redirect).toBe(true);
      expect(manager.getState().activeBgm).toBe('prep_3min');
      expect(TestAudio.instances).toHaveLength(2);
    } finally {
      manager.dispose();
    }
  });

  it('never substitutes a direct URL for a rejected asset, and uses the latest source for all channels', async () => {
    const getAssetUrl = vi.fn(() => '/bypass');
    const manager = new AudioManager({
      assetManager: {
        getAssetUrl,
        getObjectUrl: async () => { throw new AssetIntegrityError('Invalid bytes'); },
        getArrayBuffer: async () => null,
      },
    });
    try {
      expect(await manager.playBgm('robot_heart')).toBe(false);
      expect(getAssetUrl).not.toHaveBeenCalled();
      expect(TestAudio.instances).toHaveLength(0);

      manager.setAssetManager({
        getAssetUrl,
        getObjectUrl: async path => 'blob:' + path,
        getArrayBuffer: async () => null,
      });
      expect(await manager.playBgm('match_loop')).toBe(true);
      expect(await manager.playSfx('fire_17mm')).toBe(true);
      const cue = manager.playCue('countdown_5s');
      await Promise.resolve();
      expect(TestAudio.instances.map(a => a.src)).toEqual([
        'blob:audio/bgm/match_loop.mp3', 'blob:audio/sfx/fire_17mm.mp3', 'blob:audio/bgm/countdown_5s.mp3',
      ]);
      TestAudio.instances[2].dispatchEvent(new Event('ended'));
      expect(await cue).toBe(true);
      expect(manager.isCuePlaying()).toBe(false);
    } finally {
      manager.dispose();
    }
  });

  it('does not start a delayed fallback clip from before a mute and unmute', async () => {
    let release!: (url: string) => void;
    const pending = new Promise<string>(resolve => { release = resolve; });
    const manager = new AudioManager({
      assetManager: {
        getAssetUrl: path => path,
        getArrayBuffer: async () => null,
        getObjectUrl: () => pending,
      },
    });
    try {
      const clip = manager.playSfx('hit_42mm');
      manager.setMuted(true);
      manager.setMuted(false);
      release('blob:old');
      expect(await clip).toBe(false);
      expect(TestAudio.instances).toHaveLength(0);
    } finally {
      manager.dispose();
    }
  });
});
