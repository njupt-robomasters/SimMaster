// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioManager } from '@/audio';
import { DEFAULT_AUDIO_CONFIG } from '@/store';
import { AudioVolumeControls } from '@/ui/settings/AudioVolumeControls';
import { createUiTestRoot, mockNavigatorLanguage, resetAppStore } from '@/test';

const { mount, unmount } = createUiTestRoot();
let restoreLanguage: (() => void) | null = null;

beforeEach(() => {
  restoreLanguage = mockNavigatorLanguage('zh-CN');
  resetAppStore('zh-CN');
});

afterEach(async () => {
  await unmount();
  restoreLanguage?.();
  restoreLanguage = null;
  vi.restoreAllMocks();
  resetAppStore();
});

describe('Audio defaults and volume slider order', () => {
  it('defaults SFX to 75% and BGM to 35% and renders SFX above BGM in AudioVolumeControls', async () => {
    expect(DEFAULT_AUDIO_CONFIG).toEqual({
      enabled: true,
      sfxVolume: 0.75,
      bgmVolume: 0.35,
    });

    const freshAudio = new AudioManager({ storageKey: 'simmaster.test.audio.defaults' });
    expect(freshAudio.getState().sfxVolume).toBeCloseTo(0.75, 5);
    expect(freshAudio.getState().bgmVolume).toBeCloseTo(0.35, 5);

    const container = await mount(<AudioVolumeControls />);
    const sliders = Array.from(
      container.querySelectorAll<HTMLInputElement>('[data-tactical-number-slider] input[type="range"]'),
    );
    expect(sliders).toHaveLength(2);
    expect(sliders[0].getAttribute('aria-label')).toBe('音效音量');
    expect(sliders[0].value).toBe('75');
    expect(sliders[1].getAttribute('aria-label')).toBe('背景音乐音量');
    expect(sliders[1].value).toBe('35');
  });
});
