import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatchStage } from '@/contracts';
import type { RoomAudioAnchor } from '@/net/sync/RoomAudioClock';
import { AudioManager } from '../AudioManager';
import { alignBgmElement } from '../RoomAudioPlayback';

class Media extends EventTarget {
  static elements: Media[] = [];
  duration = 30;
  currentTime = 0;
  volume = 1;
  playbackRate = 1;
  preservesPitch = false;
  paused = true;
  constructor(public src: string) {
    super();
    Media.elements.push(this);
    if (src.includes('match_end')) this.duration = 19;
  }
  async play() { this.paused = false; }
  pause() { this.paused = true; }
}

const starts: number[] = [];
class Context {
  state = 'running';
  destination = {};
  currentTime = 0;
  createGain() { return { gain: { value: 1 }, connect() {} }; }
  createMediaElementSource() { return { connect() {}, disconnect() {} }; }
  createBufferSource() {
    return { connect() {}, disconnect() {}, stop() {}, start(_when: number, offset: number) { starts.push(offset); } };
  }
  async decodeAudioData() { return { duration: 19 }; }
  async resume() { this.state = 'running'; }
  async close() {}
}

let audio: AudioManager;
let now: number;
function anchor(stage: MatchStage, paused = false): RoomAudioAnchor {
  return { stage, paused, positionMs: () => now };
}

beforeEach(() => {
  vi.useFakeTimers();
  now = 0;
  starts.length = 0;
  Media.elements = [];
  vi.stubGlobal('Audio', Media);
  vi.stubGlobal('AudioContext', Context);
  audio = new AudioManager({
    defaultMuted: false,
    storageKey: 'room-audio-test',
    assetManager: {
      getObjectUrl: async (path) => 'blob:' + path,
      getArrayBuffer: async () => new ArrayBuffer(8),
      getAssetUrl: (path) => path,
    },
  });
});

afterEach(() => {
  audio.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('room BGM drift control', () => {
  it('keeps the paused cursor across muted pages and only discards it when the track changes', async () => {
    await audio.playBgm('robot_heart');
    const el = Media.elements[0];
    el.currentTime = 12;
    audio.setMuted(true, { persist: false });
    expect(await audio.playBgm('robot_heart')).toBe(false);
    expect(el.paused).toBe(true);
    expect(audio.cursorForStage(MatchStage.NotStarted)).toBe(12000);
    now = 12000;
    audio.setRoomAudioAnchor(anchor(MatchStage.NotStarted));
    expect(audio.cursorForStage(MatchStage.NotStarted)).toBe(12000);
    audio.setMuted(false, { persist: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(Media.elements).toHaveLength(1);
    expect(el.currentTime).toBe(12);
    expect(el.paused).toBe(false);

    audio.setMuted(true, { persist: false });
    audio.setRoomAudioAnchor(anchor(MatchStage.Preparation));
    expect(audio.cursorForStage(MatchStage.Preparation)).toBeNull();
    expect(el.src).toBe('');
    expect(Media.elements).toHaveLength(1);
  });

  it('fades through zero before a large correction, cancels stale seeks, and bounds rate', async () => {
    const el = new Media('test');
    el.volume = 0.4;
    await el.play();
    const media = el as unknown as HTMLAudioElement;
    alignBgmElement(media, 12000);
    await vi.advanceTimersByTimeAsync(40);
    expect(el.currentTime).toBe(0);
    expect(el.volume).toBeCloseTo(0.08);
    await vi.advanceTimersByTimeAsync(10);
    expect(el.volume).toBe(0);
    expect(el.currentTime).toBeCloseTo(12.05);
    await vi.advanceTimersByTimeAsync(50);
    expect(el.volume).toBeCloseTo(0.4);
    for (let i = 0; i < 30; i++) alignBgmElement(media, 12700);
    expect(el.playbackRate).toBeCloseTo(1.03);
    alignBgmElement(media, 1000);
    alignBgmElement(media, null);
    await vi.advanceTimersByTimeAsync(100);
    expect(el.currentTime).toBeCloseTo(12.05);
    expect(el.volume).toBeCloseTo(0.4);
  });

  it.each([
    [39, 1, 10], [40, 1.004, 10], [100, 1.01, 10], [800, 1.015, 10], [801, 1, 10.801],
    [-39, 1, 10], [-40, 0.996, 10], [-800, 0.985, 10], [-801, 1, 9.199],
  ])('corrects a signed drift of %d ms', (drift, rate, seek) => {
    const el = new Media('test');
    el.currentTime = 10;
    alignBgmElement(el as unknown as HTMLAudioElement, 10000 + drift);
    expect(el.playbackRate).toBeCloseTo(rate);
    expect(el.currentTime).toBeCloseTo(seek);
  });

  it('uses the shortest loop arc and restores the default rate on pause, mute, room exit and disposal', async () => {
    const live = anchor(MatchStage.InProgress);
    now = 29890;
    audio.setRoomAudioAnchor(live);
    await vi.advanceTimersByTimeAsync(0);
    const el = Media.elements[0];
    expect(el.preservesPitch).toBe(true);
    el.currentTime = 29.89;
    now = 30050;
    await vi.advanceTimersByTimeAsync(300);
    expect(el.playbackRate).toBeCloseTo(1.0095, 4);
    expect(el.currentTime).toBeCloseTo(29.89);
    audio.setRoomAudioAnchor(anchor(MatchStage.InProgress, true));
    expect(el.playbackRate).toBe(1);
    expect(el.paused).toBe(true);
    expect(el.currentTime).toBeCloseTo(0.05);
    expect(vi.getTimerCount()).toBe(0);
    audio.setRoomAudioAnchor(live);
    expect(el.paused).toBe(false);
    expect(el.playbackRate).toBe(1);
    audio.setMuted(true, { persist: false });
    expect(el.playbackRate).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    now = 39000;
    audio.setMuted(false, { persist: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(el.currentTime).toBe(9);
    now += 600;
    await vi.advanceTimersByTimeAsync(300);
    expect(el.playbackRate).toBeCloseTo(1.015, 4);
    audio.setRoomAudioAnchor(null);
    expect(el.playbackRate).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    audio.setRoomAudioAnchor(live);
    audio.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('seeks after a delayed unlock and resets the same track on a new round', async () => {
    audio.setMuted(true, { persist: false });
    audio.setRoomAudioAnchor(anchor(MatchStage.Preparation));
    expect(Media.elements).toHaveLength(0);
    now = 45000;
    audio.setMuted(false, { persist: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(Media.elements[0].currentTime).toBe(15);
    now = 0;
    audio.setRoomAudioAnchor(anchor(MatchStage.Preparation));
    expect(Media.elements).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(Media.elements[0].currentTime).toBeCloseTo(0.05);
  });

  it('cancels a pending switch when a reset returns to the previous track before asset loading finishes', async () => {
    audio.setRoomAudioAnchor(anchor(MatchStage.NotStarted));
    await vi.advanceTimersByTimeAsync(0);
    audio.setRoomAudioAnchor(anchor(MatchStage.Preparation));
    audio.setRoomAudioAnchor(anchor(MatchStage.NotStarted));
    await vi.advanceTimersByTimeAsync(0);
    expect(audio.getState().activeBgm).toBe('robot_heart');
    expect(Media.elements.filter((el) => !el.paused)).toHaveLength(1);
    expect(Media.elements.at(-1)?.src).toContain('robot_heart');
  });

  it('recalculates the countdown cursor after decoding and suppresses stale or interrupted cues', async () => {
    audio.setRoomAudioAnchor(anchor(MatchStage.Countdown5s));
    now = 3050;
    await vi.advanceTimersByTimeAsync(0);
    expect(starts).toEqual([3.05]);
    expect(Media.elements).toHaveLength(0);
    now = 5100;
    await vi.advanceTimersByTimeAsync(300);
    expect(audio.isCuePlaying()).toBe(false);
    audio.setRoomAudioAnchor(anchor(MatchStage.Countdown5s));
    expect(starts).toHaveLength(1);
    now = 500;
    audio.setRoomAudioAnchor(anchor(MatchStage.Settlement));
    audio.setRoomAudioAnchor(anchor(MatchStage.InProgress));
    await vi.advanceTimersByTimeAsync(0);
    expect(starts).toHaveLength(1);
    expect(audio.getState().activeBgm).toBe('match_loop');
  });

  it('skips an expired settlement clip and starts the next loop at its room position', async () => {
    now = 24000;
    audio.setRoomAudioAnchor(anchor(MatchStage.Settlement));
    await vi.advanceTimersByTimeAsync(0);
    expect(starts).toHaveLength(0);
    expect(audio.getState().activeBgm).toBe('robot_heart');
    expect(Media.elements[0].currentTime).toBe(5);
  });

  it('uses the same cue offset for the HTML fallback and waits for the remaining clip', async () => {
    vi.stubGlobal('AudioContext', undefined);
    now = 18500;
    audio.setRoomAudioAnchor(anchor(MatchStage.Settlement));
    await vi.advanceTimersByTimeAsync(0);
    expect(Media.elements[0].currentTime).toBe(18.5);
    expect(audio.getState().activeBgm).toBeNull();
    now = 19100;
    Media.elements[0].dispatchEvent(new Event('ended'));
    await vi.advanceTimersByTimeAsync(0);
    expect(audio.getState().activeBgm).toBe('robot_heart');
  });
});
