import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUDIO_STORAGE_KEY,
  AudioManager,
  readPersistedAudioSettings,
} from '../AudioManager';

interface MockGainRecord {
  value: number;
  setValueAtTimeCalls: Array<[number, number]>;
  setTargetAtTimeCalls: Array<[number, number, number]>;
  cancelScheduledValuesCalls: number[];
}

interface AudioHarness {
  audioCtorCalls: number;
  playCalls: number;
  pauseCalls: number;
  audioCtxCtorCalls: number;
  resumeCalls: number;
  oscillatorCalls: number;
  bufferSourceCalls: number;
  audioElements: MockHtmlAudio[];
  gainRecords: MockGainRecord[];
  restore: () => void;
}

class MockHtmlAudio {
  src: string;
  loop = false;
  preload = '';
  muted = false;
  volume = 1;
  paused = true;
  playCount = 0;
  pauseCount = 0;

  private readonly onPlay: () => void;
  private readonly onPause: () => void;

  constructor(url: string, onPlay: () => void, onPause: () => void) {
    this.src = url;
    this.onPlay = onPlay;
    this.onPause = onPause;
  }

  play(): Promise<void> {
    this.paused = false;
    this.playCount += 1;
    this.onPlay();
    return Promise.resolve();
  }

  pause(): void {
    this.paused = true;
    this.pauseCount += 1;
    this.onPause();
  }
}

function installAudioMocks(): AudioHarness {
  const harness: AudioHarness = {
    audioCtorCalls: 0,
    playCalls: 0,
    pauseCalls: 0,
    audioCtxCtorCalls: 0,
    resumeCalls: 0,
    oscillatorCalls: 0,
    bufferSourceCalls: 0,
    audioElements: [],
    gainRecords: [],
    restore: () => {},
  };

  const origAudio = (globalThis as { Audio?: unknown }).Audio;
  const origAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;

  class MockGainNode {
    private readonly record: MockGainRecord;
    gain: {
      value: number;
      setValueAtTime: (v: number, t: number) => void;
      setTargetAtTime: (v: number, t: number, tc: number) => void;
      cancelScheduledValues: (t: number) => void;
      linearRampToValueAtTime: () => void;
      exponentialRampToValueAtTime: () => void;
    };

    constructor() {
      const rec: MockGainRecord = {
        value: 1,
        setValueAtTimeCalls: [],
        setTargetAtTimeCalls: [],
        cancelScheduledValuesCalls: [],
      };
      this.record = rec;
      harness.gainRecords.push(rec);
      this.gain = {
        get value() {
          return rec.value;
        },
        set value(v: number) {
          rec.value = v;
        },
        setValueAtTime(v: number, t: number) {
          rec.value = v;
          rec.setValueAtTimeCalls.push([v, t]);
        },
        setTargetAtTime(v: number, t: number, tc: number) {
          rec.value = v;
          rec.setTargetAtTimeCalls.push([v, t, tc]);
        },
        cancelScheduledValues(t: number) {
          rec.cancelScheduledValuesCalls.push(t);
        },
        linearRampToValueAtTime: () => {},
        exponentialRampToValueAtTime: () => {},
      };
    }

    connect(): void {}
  }

  class MockAudioContext {
    state: AudioContextState = 'running';
    currentTime = 0;
    sampleRate = 48000;
    destination = { kind: 'destination' };

    constructor() {
      harness.audioCtxCtorCalls += 1;
    }

    createGain() {
      return new MockGainNode();
    }

    createMediaElementSource(_el: HTMLAudioElement) {
      return {
        connect: () => {},
        disconnect: () => {},
      };
    }

    createOscillator() {
      harness.oscillatorCalls += 1;
      return {
        type: 'sine',
        frequency: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
        connect: () => {},
        start: () => {},
        stop: () => {},
      };
    }

    createBuffer(_channels: number, length: number) {
      const data = new Float32Array(length);
      return { getChannelData: () => data };
    }

    createBufferSource() {
      harness.bufferSourceCalls += 1;
      return { buffer: null, connect: () => {}, start: () => {}, stop: () => {} };
    }

    createBiquadFilter() {
      return {
        type: 'bandpass',
        frequency: { setValueAtTime: () => {} },
        Q: { setValueAtTime: () => {} },
        connect: () => {},
      };
    }

    decodeAudioData(_buf: ArrayBuffer) {
      return Promise.resolve({ duration: 0.5 } as AudioBuffer);
    }

    resume() {
      harness.resumeCalls += 1;
      this.state = 'running';
      return Promise.resolve();
    }

    close() {
      return Promise.resolve();
    }
  }

  class MockAudioCtor extends MockHtmlAudio {
    constructor(url = '') {
      harness.audioCtorCalls += 1;
      super(
        url,
        () => {
          harness.playCalls += 1;
        },
        () => {
          harness.pauseCalls += 1;
        },
      );
      harness.audioElements.push(this);
    }
  }

  (globalThis as { Audio?: unknown }).Audio = MockAudioCtor;
  (globalThis as { AudioContext?: unknown }).AudioContext = MockAudioContext;

  harness.restore = () => {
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
  };

  return harness;
}

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) ?? null) : null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

describe('AudioManager F5 persistence & strict zero-leak mute gate', () => {
  const TEST_KEY = 'simmaster.audio.f5.test';
  let origStorage: Storage | undefined;
  let storage: MemoryStorage;
  let mocks: AudioHarness;

  beforeEach(() => {
    origStorage = globalThis.localStorage;
    storage = new MemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: storage,
    });
    mocks = installAudioMocks();
  });

  afterEach(() => {
    mocks.restore();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: origStorage,
    });
  });

  it('persists mute & volumes to localStorage and hydrates synchronously on F5 with ZERO audio leakage', async () => {
    // Session 1: user adjusts volumes and mutes audio before F5
    const beforeRefresh = new AudioManager({
      storageKey: TEST_KEY,
      defaultBgmVolume: 0.35,
      defaultSfxVolume: 0.75,
      defaultMuted: false,
    });
    beforeRefresh.setBgmVolume(0.22);
    beforeRefresh.setSfxVolume(0.64);
    beforeRefresh.setMuted(true);
    beforeRefresh.dispose();

    // Verify exact persisted payload in localStorage
    const saved = readPersistedAudioSettings(TEST_KEY);
    expect(saved).toEqual({
      bgmVolume: 0.22,
      sfxVolume: 0.64,
      muted: true,
    });

    // Session 2 (simulated F5 reload): construct fresh AudioManager
    const afterRefresh = new AudioManager({
      storageKey: TEST_KEY,
      defaultBgmVolume: 0.35,
      defaultSfxVolume: 0.75,
      defaultMuted: false,
    });

    // Synchronous constructor hydration BEFORE any unlock or BGM call
    expect(afterRefresh.getState()).toMatchObject({
      muted: true,
      bgmVolume: 0.22,
      sfxVolume: 0.64,
      unlocked: false,
      activeBgm: null,
    });

    // Runtime boots, sets BGM context, user clicks/presses key (unlock), SFX & cues fire
    expect(await afterRefresh.playBgm('robot_heart')).toBe(false);
    expect(await afterRefresh.playBgm('match_loop')).toBe(false);
    expect(await afterRefresh.unlock()).toBe(false);
    expect(await afterRefresh.playSfx('level_up')).toBe(false);
    expect(await afterRefresh.playSfx('fire_17mm')).toBe(false);
    await afterRefresh.playCue('countdown_5s');

    // STRICT GUARANTEE: ZERO Audio elements, ZERO play() calls, ZERO AudioContext wakeups, ZERO nodes!
    expect(mocks.audioCtorCalls).toBe(0);
    expect(mocks.playCalls).toBe(0);
    expect(mocks.audioCtxCtorCalls).toBe(0);
    expect(mocks.resumeCalls).toBe(0);
    expect(mocks.oscillatorCalls).toBe(0);
    expect(mocks.bufferSourceCalls).toBe(0);

    // Track context is still remembered silently so unmuting starts the latest intended BGM
    expect(afterRefresh.getState().activeBgm).toBe('match_loop');

    // User later unmutes -> starts the deferred match_loop cleanly and persists muted=false
    afterRefresh.setMuted(false);
    await vi.waitFor(() => {
      expect(mocks.playCalls).toBe(1);
    });
    expect(mocks.audioElements[0]?.src).toContain('audio/bgm/match_loop.mp3');
    expect(mocks.audioElements[0]?.muted).toBe(false);
    expect(readPersistedAudioSettings(TEST_KEY).muted).toBe(false);

    afterRefresh.dispose();
  });

  it('immediately zeroes masterGain (no 15ms decay ramp leak) and pauses HTMLAudioElement on mute', async () => {
    const manager = new AudioManager({
      storageKey: TEST_KEY,
      defaultBgmVolume: 0.5,
      defaultSfxVolume: 0.8,
      defaultMuted: false,
    });

    expect(await manager.playBgm('robot_heart', { fadeMs: 0 })).toBe(true);
    expect(mocks.playCalls).toBe(1);
    const el = mocks.audioElements[0]!;
    const masterGain = mocks.gainRecords[0]!;
    expect(el.paused).toBe(false);
    expect(el.muted).toBe(false);

    // Mute while actively playing
    manager.setMuted(true);

    // Master gain MUST be hard-set to 0 immediately (setValueAtTime, NOT setTargetAtTime ramp!)
    expect(masterGain.value).toBe(0);
    expect(masterGain.setValueAtTimeCalls.some(([v]) => v === 0)).toBe(true);
    expect(masterGain.setTargetAtTimeCalls.some(([v]) => v === 0)).toBe(false);
    expect(el.muted).toBe(true);
    expect(el.volume).toBe(0);
    expect(el.paused).toBe(true);
    expect(mocks.pauseCalls).toBeGreaterThanOrEqual(1);

    // Subsequent unlock() while muted MUST NOT resume playback
    expect(await manager.unlock()).toBe(false);
    expect(el.paused).toBe(true);
    expect(mocks.playCalls).toBe(1);

    // Unmuting resumes playback cleanly
    manager.setMuted(false);
    expect(el.muted).toBe(false);
    expect(el.paused).toBe(false);
    expect(mocks.playCalls).toBe(2);

    manager.dispose();
  });

  it('aborts in-flight async playBgm() and playCue() if user mutes before asset resolution finishes', async () => {
    let resolveUrl!: (url: string) => void;
    let resolveBytes!: (bytes: ArrayBuffer) => void;

    const manager = new AudioManager({
      storageKey: TEST_KEY,
      defaultMuted: false,
      assetManager: {
        getObjectUrl: () =>
          new Promise<string>((r) => {
            resolveUrl = r;
          }),
        getArrayBuffer: () =>
          new Promise<ArrayBuffer>((r) => {
            resolveBytes = r;
          }),
        getAssetUrl: (p) => `./assets/${p}`,
      },
    });

    const bgmPromise = manager.playBgm('prep_3min', { fadeMs: 0 });
    const cuePromise = manager.playCue('countdown_5s');

    // User clicks Mute while asset lookups are still in-flight!
    manager.setMuted(true);
    resolveUrl('blob:prep_3min');
    resolveBytes(new ArrayBuffer(16));

    expect(await bgmPromise).toBe(false);
    await cuePromise;

    expect(mocks.playCalls).toBe(0);
    expect(mocks.bufferSourceCalls).toBe(0);
    expect(mocks.oscillatorCalls).toBe(0);
    expect(manager.getState().activeBgm).toBe('prep_3min');

    manager.dispose();
  });

  it('supports non-persisted ephemeral mute ({ persist: false }) so Desktop handoff never corrupts F5 preference', async () => {
    const manager = new AudioManager({
      storageKey: TEST_KEY,
      defaultBgmVolume: 0.4,
      defaultSfxVolume: 0.7,
      defaultMuted: false,
    });
    manager.setMuted(false); // Explicitly persist unmuted preference
    expect(await manager.playBgm('robot_heart', { fadeMs: 0 })).toBe(true);

    // Ephemeral silence (e.g. parking Web session during Desktop handoff)
    manager.setMuted(true, { persist: false });
    expect(manager.getState().muted).toBe(true);
    expect(mocks.audioElements[0]?.paused).toBe(true);
    // Persisted user preference on disk remains unmuted!
    expect(readPersistedAudioSettings(TEST_KEY).muted).toBe(false);

    manager.dispose();

    // After F5, user returns unmuted as originally chosen
    const afterRefresh = new AudioManager({ storageKey: TEST_KEY });
    expect(afterRefresh.getState().muted).toBe(false);
    afterRefresh.dispose();
  });

  it('safely handles corrupt/out-of-range localStorage payloads and supports reloadFromStorage()', () => {
    expect(AUDIO_STORAGE_KEY).toBe('simmaster.audio.v1');

    // Corrupt JSON
    storage.setItem(TEST_KEY, '{not-valid-json');
    expect(readPersistedAudioSettings(TEST_KEY)).toEqual({});

    // Out-of-range / invalid field types
    storage.setItem(
      TEST_KEY,
      JSON.stringify({ bgmVolume: 4.2, sfxVolume: -1.5, muted: 'true' }),
    );
    expect(readPersistedAudioSettings(TEST_KEY)).toEqual({
      bgmVolume: 1,
      sfxVolume: 0,
      muted: undefined,
    });

    // Valid reloadFromStorage() updates runtime without clobbering disk
    const manager = new AudioManager({ storageKey: TEST_KEY, defaultMuted: false });
    storage.setItem(
      TEST_KEY,
      JSON.stringify({ bgmVolume: 0.15, sfxVolume: 0.85, muted: true }),
    );
    const reloaded = manager.reloadFromStorage();
    expect(reloaded).toMatchObject({
      bgmVolume: 0.15,
      sfxVolume: 0.85,
      muted: true,
    });
    expect(readPersistedAudioSettings(TEST_KEY)).toEqual({
      bgmVolume: 0.15,
      sfxVolume: 0.85,
      muted: true,
    });

    manager.dispose();
  });
});
