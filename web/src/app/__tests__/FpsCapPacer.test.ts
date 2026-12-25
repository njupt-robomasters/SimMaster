import { describe, expect, it } from 'vitest';
import { FpsCapPacer } from '../ArenaViewportController';

function simulateRenderedFps(displayHz: number, maxFps: number, durationSec = 2, jitterMs = 0): number {
  const pacer = new FpsCapPacer();
  const stepMs = 1000 / displayHz;
  const totalTicks = Math.round(displayHz * durationSec);
  let rendered = 0;
  let t = 1000;
  for (let i = 0; i < totalTicks; i += 1) {
    // Deterministic slight rAF jitter when requested
    const offset = jitterMs > 0 ? ((i % 2 === 0 ? -1 : 1) * jitterMs) : 0;
    if (pacer.shouldRender(t + offset, maxFps)) rendered += 1;
    t += stepMs;
  }
  return rendered / durationSec;
}

describe('FpsCapPacer (VSync-aware phase accumulator)', () => {
  it('reaches full 60 FPS and 30 FPS on a 75 Hz display (fixing legacy 60->38 and 30->25 notch drops)', () => {
    expect(simulateRenderedFps(75, 60)).toBeGreaterThanOrEqual(59);
    expect(simulateRenderedFps(75, 60)).toBeLessThanOrEqual(61);
    expect(simulateRenderedFps(75, 30)).toBeGreaterThanOrEqual(29);
    expect(simulateRenderedFps(75, 30)).toBeLessThanOrEqual(31);
  });

  it('never double-throttles 60 FPS cap on 60 Hz display even with rAF jitter, and keeps full GPU-bound speed', () => {
    expect(simulateRenderedFps(60, 60, 2, 0.8)).toBe(60);
    expect(simulateRenderedFps(45, 60, 2, 0.5)).toBe(45);
    expect(simulateRenderedFps(60, 0, 2, 0)).toBe(60);
  });

  it('paces 30 / 60 / 120 FPS accurately on 120 Hz and 144 Hz high-refresh monitors', () => {
    expect(simulateRenderedFps(120, 60)).toBeGreaterThanOrEqual(59);
    expect(simulateRenderedFps(120, 60)).toBeLessThanOrEqual(61);
    expect(simulateRenderedFps(144, 60)).toBeGreaterThanOrEqual(59);
    expect(simulateRenderedFps(144, 60)).toBeLessThanOrEqual(61);
    expect(simulateRenderedFps(144, 120)).toBeGreaterThanOrEqual(119);
    expect(simulateRenderedFps(144, 120)).toBeLessThanOrEqual(121);
    expect(simulateRenderedFps(144, 30)).toBeGreaterThanOrEqual(29);
    expect(simulateRenderedFps(144, 30)).toBeLessThanOrEqual(31);
  });
});
