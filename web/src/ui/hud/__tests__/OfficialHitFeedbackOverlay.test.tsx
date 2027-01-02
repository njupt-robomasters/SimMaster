// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderUi } from '@/ui/__tests__/uiTestRoot';
import {
  MatchStage,
  type MatchRobotDamageBreakdownSnapshot,
  type MatchRobotSnapshot,
  type MatchSnapshot,
} from '@/contracts';
import { ArenaViewportController, type ViewportHitMarker } from '@/app/ArenaViewportController';
import { MATCH_STAGE, RefereeEngine2027 } from '@/sim/referee';
import { ArenaHudRoot } from '../ArenaHudRoot';
import {
  HIT_FLASH_DURATION_SEC,
  LOW_HP_PULSE_REMAIN_SEC,
  MASK_BLEEDING2_PEAK_ALPHA,
  MASK_BLEEDING_PEAK_ALPHA,
  OfficialHitFeedbackOverlay,
  PENALTY_PULSE_DURATION_SEC,
  clearHitVignetteState,
  computeMaskBleeding2Alpha,
  computeMaskBleedingAlpha,
  createInitialHitVignetteState,
  drawOfficialHitVignettes,
  extractDamageBreakdownDeltas,
  isHitVignetteActive,
  stepHitVignetteState,
  syncLowHpState,
  triggerArmorHitFlash,
  triggerPenaltyPulse,
} from '../OfficialHitFeedbackOverlay';
import type { HitMarkerState } from '../hudTypes';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface RecordedGradient {
  args: [number, number, number, number, number, number];
  stops: Array<{ offset: number; color: string }>;
}

interface MockCanvas2DRecorder {
  ctx: CanvasRenderingContext2D;
  radialGradients: RecordedGradient[];
  linearGradientCalls: number;
  beginPathCalls: number;
  moveToCalls: number;
  lineToCalls: number;
  strokeCalls: number;
  fillRectCalls: Array<[number, number, number, number]>;
  clearRectCalls: number;
  reset(): void;
}

function createMockCanvas2DRecorder(): MockCanvas2DRecorder {
  const recorder: MockCanvas2DRecorder = {
    ctx: null as unknown as CanvasRenderingContext2D,
    radialGradients: [],
    linearGradientCalls: 0,
    beginPathCalls: 0,
    moveToCalls: 0,
    lineToCalls: 0,
    strokeCalls: 0,
    fillRectCalls: [],
    clearRectCalls: 0,
    reset() {
      this.radialGradients.length = 0;
      this.linearGradientCalls = 0;
      this.beginPathCalls = 0;
      this.moveToCalls = 0;
      this.lineToCalls = 0;
      this.strokeCalls = 0;
      this.fillRectCalls.length = 0;
      this.clearRectCalls = 0;
    },
  };

  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    setTransform: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    clearRect: vi.fn(() => {
      recorder.clearRectCalls += 1;
    }),
    fillRect: vi.fn((x: number, y: number, w: number, h: number) => {
      recorder.fillRectCalls.push([x, y, w, h]);
    }),
    createRadialGradient: vi.fn(
      (x0: number, y0: number, r0: number, x1: number, y1: number, r1: number) => {
        const entry: RecordedGradient = {
          args: [x0, y0, r0, x1, y1, r1],
          stops: [],
        };
        recorder.radialGradients.push(entry);
        return {
          addColorStop: (offset: number, color: string) => {
            entry.stops.push({ offset, color });
          },
        } as unknown as CanvasGradient;
      },
    ),
    createLinearGradient: vi.fn(() => {
      recorder.linearGradientCalls += 1;
      return { addColorStop: vi.fn() } as unknown as CanvasGradient;
    }),
    beginPath: vi.fn(() => {
      recorder.beginPathCalls += 1;
    }),
    moveTo: vi.fn(() => {
      recorder.moveToCalls += 1;
    }),
    lineTo: vi.fn(() => {
      recorder.lineToCalls += 1;
    }),
    stroke: vi.fn(() => {
      recorder.strokeCalls += 1;
    }),
    closePath: vi.fn(),
    fill: vi.fn(),
  } as unknown as CanvasRenderingContext2D;

  recorder.ctx = ctx;
  return recorder;
}

function makeBreakdown(
  overrides: Partial<MatchRobotDamageBreakdownSnapshot> = {},
): MatchRobotDamageBreakdownSnapshot {
  return {
    projectile17mm: 0,
    projectile42mm: 0,
    collision: 0,
    moduleOffline: 0,
    penalty: 0,
    armorHit: 0,
    overspeed: 0,
    overheat: 0,
    overpower: 0,
    offline: 0,
    ...overrides,
  };
}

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
    isDisabled: false,
    isHeatLocked: false,
    isRedCardEjected: false,
    yellowCards: 0,
    inSupplyZone: true,
    damageDealt: 0,
    kills: 0,
    rfidMask1: 0,
    rfidMask2: 0,
    damageBreakdown: makeBreakdown(),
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
    phaseRemainingSeconds: 300,
    elapsedSeconds: 120,
    redGold: 800,
    blueGold: 800,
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
    totalRounds: 3,
    robots: [makeRobot({ robotId: 3, team: 'red' }), makeRobot({ robotId: 103, team: 'blue' })],
    territories: [],
    controlZones: [],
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
    recentEvents: [],
    customUiGraphics: [],
    muzzleSpeedMps: 24,
    ...overrides,
  };
}

describe('OfficialHitFeedbackOverlay — 1:1 Official RoboMaster Hit Flash & Low-HP Vignette', () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;
  let recorder: MockCanvas2DRecorder;
  let origGetContext: typeof HTMLCanvasElement.prototype.getContext;
  let origInnerWidth: number;
  let origInnerHeight: number;

  beforeEach(() => {
    recorder = createMockCanvas2DRecorder();
    origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      kind: string,
    ) {
      if (kind !== '2d') return null;
      return this.hasAttribute('data-hit-feedback-overlay') ? recorder.ctx : null;
    } as unknown as typeof HTMLCanvasElement.prototype.getContext;
    origInnerWidth = window.innerWidth;
    origInnerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { value: 1920, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 1080, configurable: true });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root!.unmount());
      root = null;
    }
    if (host) {
      host.remove();
      host = null;
    }
    HTMLCanvasElement.prototype.getContext = origGetContext;
    Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true });
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('1. Pure radial alpha math (Mask-Bleeding & Mask-Bleeding2)', () => {
    it('computes exact Layer 1 (Mask-Bleeding) circular radial alpha across center, edges & corners', () => {
      const W = 1920;
      const H = 1080;

      // Center, vignette center, top-center, bottom-center stay 100% transparent
      expect(computeMaskBleedingAlpha(960, 540, W, H)).toBe(0);
      expect(computeMaskBleedingAlpha(960, 500, W, H)).toBe(0);
      expect(computeMaskBleedingAlpha(960, 0, W, H)).toBe(0);
      expect(computeMaskBleedingAlpha(960, 1080, W, H)).toBe(0);

      // Left / right mid edges (~0.153..0.157) and symmetric
      const leftMid = computeMaskBleedingAlpha(0, 540, W, H);
      const rightMid = computeMaskBleedingAlpha(W, 540, W, H);
      expect(leftMid).toBeCloseTo(rightMid, 6);
      expect(leftMid).toBeGreaterThan(0.145);
      expect(leftMid).toBeLessThan(0.165);

      // Four corners glow ~0.20 (peak 52/255 = 0.2039)
      const tl = computeMaskBleedingAlpha(0, 0, W, H);
      const tr = computeMaskBleedingAlpha(W, 0, W, H);
      const bl = computeMaskBleedingAlpha(0, H, W, H);
      const br = computeMaskBleedingAlpha(W, H, W, H);
      expect(tl).toBeCloseTo(tr, 6);
      expect(bl).toBeCloseTo(br, 6);
      expect(tl).toBeGreaterThan(0.195);
      expect(tl).toBeLessThanOrEqual(MASK_BLEEDING_PEAK_ALPHA + 1e-6);
      expect(bl).toBeCloseTo(52 / 255, 6);

      // Scales identically to 1280x720
      expect(computeMaskBleedingAlpha(640, 360, 1280, 720)).toBe(0);
      expect(computeMaskBleedingAlpha(0, 360, 1280, 720)).toBeCloseTo(leftMid, 6);
      expect(computeMaskBleedingAlpha(0, 0, 1280, 720)).toBeCloseTo(tl, 6);
    });

    it('computes exact Layer 2 (Mask-Bleeding2) elliptical radial alpha across center, edges & corners', () => {
      const W = 1920;
      const H = 1080;

      // Center, vignette center, top-center, and bottom inner ellipse stay 0
      expect(computeMaskBleeding2Alpha(960, 540, W, H, 1)).toBe(0);
      expect(computeMaskBleeding2Alpha(960, 500, W, H, 1)).toBe(0);
      expect(computeMaskBleeding2Alpha(960, 0, W, H, 1)).toBe(0);
      expect(computeMaskBleeding2Alpha(960, 1056, W, H, 1)).toBe(0);
      // Bottom-most edge pixel remains near zero (<= 0.035)
      expect(computeMaskBleeding2Alpha(960, 1080, W, H, 1)).toBeLessThan(0.035);

      // Left / right mid edges (~0.40..0.43) and symmetric
      const leftMid = computeMaskBleeding2Alpha(0, 540, W, H, 1);
      const rightMid = computeMaskBleeding2Alpha(W, 540, W, H, 1);
      expect(leftMid).toBeCloseTo(rightMid, 6);
      expect(leftMid).toBeGreaterThan(0.39);
      expect(leftMid).toBeLessThan(0.45);

      // Four corners reach ~0.54..0.557 (peak 142/255)
      for (const [x, y] of [
        [0, 0],
        [W, 0],
        [0, H],
        [W, H],
      ]) {
        const a = computeMaskBleeding2Alpha(x, y, W, H, 1);
        expect(a).toBeGreaterThan(0.53);
        expect(a).toBeCloseTo(MASK_BLEEDING2_PEAK_ALPHA, 5);
      }

      // Linear phase modulation (HittedTransAlpha)
      expect(computeMaskBleeding2Alpha(0, 0, W, H, 0.5)).toBeCloseTo(MASK_BLEEDING2_PEAK_ALPHA * 0.5, 6);
      expect(computeMaskBleeding2Alpha(0, 0, W, H, 0)).toBe(0);

      // Scales identically to 1280x720
      expect(computeMaskBleeding2Alpha(640, 360, 1280, 720, 1)).toBe(0);
      expect(computeMaskBleeding2Alpha(0, 360, 1280, 720, 1)).toBeCloseTo(leftMid, 6);
      expect(computeMaskBleeding2Alpha(1280, 720, 1280, 720, 1)).toBeCloseTo(MASK_BLEEDING2_PEAK_ALPHA, 6);
    });
  });

  describe('2. Layer 1 (0.5s AttackedMask, rapid-hit refresh without stacking, ZERO directional crosshair arc in 7V7 & 3V3)', () => {
    it('runs exact 0.5s timer and refreshes without stacking on rapid incoming hits', () => {
      const s = createInitialHitVignetteState();
      expect(isHitVignetteActive(s)).toBe(false);

      // Initial hit starts 0.5s timer
      triggerArmorHitFlash(s);
      expect(s.layer1RemainSec).toBeCloseTo(HIT_FLASH_DURATION_SEC, 6);
      expect(isHitVignetteActive(s)).toBe(true);

      // Advance 0.3s -> 0.2s remaining
      stepHitVignetteState(s, 0.3, false);
      expect(s.layer1RemainSec).toBeCloseTo(0.2, 6);

      // Rapid second hit refreshes back to 0.5s (no duplicate instance, no alpha stacking)
      triggerArmorHitFlash(s);
      expect(s.layer1RemainSec).toBeCloseTo(0.5, 6);

      // Drawing emits strictly ONE pure-#FF0000 radial gradient at 52/255 (never stacked to 104/255)
      drawOfficialHitVignettes(recorder.ctx, 1920, 1080, s.layer1RemainSec > 0, 0);
      expect(recorder.radialGradients).toHaveLength(1);
      expect(recorder.radialGradients[0].stops[0].color).toBe('rgba(255, 0, 0, 0)');
      expect(recorder.radialGradients[0].stops[1].color).toBe(
        `rgba(255, 0, 0, ${MASK_BLEEDING_PEAK_ALPHA.toFixed(6)})`,
      );
      expect(recorder.beginPathCalls).toBe(0);
      expect(recorder.moveToCalls).toBe(0);
      expect(recorder.lineToCalls).toBe(0);
      expect(recorder.strokeCalls).toBe(0);
      expect(recorder.linearGradientCalls).toBe(0);

      // Advance 0.49s -> still active; +0.02s -> cleanly expired
      stepHitVignetteState(s, 0.49, false);
      expect(s.layer1RemainSec).toBeGreaterThan(0);
      stepHitVignetteState(s, 0.02, false);
      expect(s.layer1RemainSec).toBe(0);
      expect(isHitVignetteActive(s)).toBe(false);
    });

    it('renders ZERO crosshair directional arc or edge strips in BOTH 7V7 and 3V3 and runs zero idle rAF', async () => {
      vi.useFakeTimers();
      const rafSpy = vi.spyOn(window, 'requestAnimationFrame');

      host = document.createElement('div');
      document.body.appendChild(host);
      root = createRoot(host);

      for (const arenaId of ['rmuc2027_7v7', 'rmul2027_3v3'] as const) {
        recorder.reset();
        rafSpy.mockClear();

        const snap = makeSnapshot({ arenaId });
        const renderStats = {
          backendId: 'three-webgl2' as const,
          backendBadge: 'WebGL2',
          gpuName: 'Test',
          fps: 60,
          frameTimeMs: 16.6,
          drawCalls: 10,
          triangles: 100,
          activeArenaId: arenaId,
        };
        const perf = {
          worldTimeScale: 1,
          localRobotTimeScale: 1,
          physicsStepMs: 2,
          physicsHz: 200,
          isLocalSlowdownActive: false,
          engineBackend: 'mujoco-wasm' as const,
        };
        const renderHud = (hitMarker: HitMarkerState | null) => renderUi(
          root!,
          <ArenaHudRoot
            snapshot={snap}
            viewerTeam="red"
            localRobotId={3}
            cameraMode={1}
            renderStats={renderStats}
            perf={perf}
            assistInfoEnhanced={false}
            hitMarker={hitMarker}
          />,
        );

        // Idle: ZERO requestAnimationFrame scheduled by OfficialHitFeedbackOverlay
        await renderHud(null);
        expect(rafSpy).not.toHaveBeenCalled();

        // Trigger incoming hit WITHOUT relativeAngleRad (must still flash Mask-Bleeding!)
        recorder.reset();
        await renderHud({ timestampMs: arenaId === 'rmuc2027_7v7' ? 1001 : 2001 });

        // Pure radial Mask-Bleeding only; zero directional arc / chevron / edge-strip calls
        expect(recorder.radialGradients.length).toBeGreaterThanOrEqual(1);
        const lastGrad = recorder.radialGradients[recorder.radialGradients.length - 1];
        expect(lastGrad.stops[0].color).toBe('rgba(255, 0, 0, 0)');
        expect(lastGrad.stops[1].color).toBe(`rgba(255, 0, 0, ${MASK_BLEEDING_PEAK_ALPHA.toFixed(6)})`);
        expect(recorder.beginPathCalls).toBe(0);
        expect(recorder.moveToCalls).toBe(0);
        expect(recorder.lineToCalls).toBe(0);
        expect(recorder.strokeCalls).toBe(0);
        expect(recorder.linearGradientCalls).toBe(0);

        // Advance past 500ms -> rAF loop terminates cleanly with zero further calls
        await act(async () => {
          await vi.advanceTimersByTimeAsync(650);
        });
        const callsAfterExpiry = rafSpy.mock.calls.length;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(500);
        });
        expect(rafSpy.mock.calls.length).toBe(callsAfterExpiry);
      }
    });

    it('triggers Layer 1 on collision damage breakdown increase and suppresses in spectator, settlement & yellow-card block', () => {
      host = document.createElement('div');
      document.body.appendChild(host);
      root = createRoot(host);

      // Baseline mount (collision = 0)
      act(() => {
        root!.render(
          <OfficialHitFeedbackOverlay
            robotId={3}
            hp={200}
            maxHp={200}
            isAlive={true}
            damageBreakdown={makeBreakdown({ collision: 0 })}
          />,
        );
      });
      expect(recorder.radialGradients).toHaveLength(0);

      // Collision damage increases 0 -> 15 -> triggers Layer 1 (Mask-Bleeding)
      recorder.reset();
      act(() => {
        root!.render(
          <OfficialHitFeedbackOverlay
            robotId={3}
            hp={185}
            maxHp={200}
            isAlive={true}
            damageBreakdown={makeBreakdown({ collision: 15 })}
          />,
        );
      });
      expect(recorder.radialGradients).toHaveLength(1);
      expect(recorder.radialGradients[0].stops[1].color).toBe(
        `rgba(255, 0, 0, ${MASK_BLEEDING_PEAK_ALPHA.toFixed(6)})`,
      );

      // Suppressed when spectator, settlement, or yellow-card blocked (canvas unmounted)
      for (const props of [
        { isSpectator: true },
        { isSettlement: true },
        { blocked: true },
        { isAlive: false, hp: 0 },
      ]) {
        act(() => {
          root!.render(
            <OfficialHitFeedbackOverlay
              robotId={3}
              hp={185}
              maxHp={200}
              isAlive={true}
              hitMarker={{ timestampMs: 9999 }}
              {...props}
            />,
          );
        });
        expect(host!.querySelector('[data-hit-feedback-overlay]')).toBeNull();
      }
    });
  });

  describe('3. Layer 2 (HittedTransAlpha 2.0s linear triangle wave, heal wind-down, death clear & penalty pulse)', () => {
    it('oscillates exact 2.0s linear triangle wave at <= 20% HP and winds down gracefully on heal > 20%', () => {
      const s = createInitialHitVignetteState();

      // Enter low HP (<= 20%): remainSec = 420, phase starts at 0 rising
      syncLowHpState(s, true);
      expect(s.layer2Active).toBe(true);
      expect(s.layer2RemainSec).toBe(LOW_HP_PULSE_REMAIN_SEC);
      expect(s.layer2Phase).toBe(0);
      expect(s.layer2Rising).toBe(true);

      // 0 -> 1 in 1.0s, 1 -> 0 in 1.0s
      stepHitVignetteState(s, 0.5, true);
      expect(s.layer2Phase).toBeCloseTo(0.5, 6);
      expect(s.layer2Rising).toBe(true);

      stepHitVignetteState(s, 0.5, true);
      expect(s.layer2Phase).toBeCloseTo(1.0, 6);
      expect(s.layer2Rising).toBe(false);

      stepHitVignetteState(s, 0.5, true);
      expect(s.layer2Phase).toBeCloseTo(0.5, 6);
      expect(s.layer2Rising).toBe(false);

      // Completes 2.0s cycle and continues breathing continuously while still <= 20% HP
      stepHitVignetteState(s, 0.5, true);
      expect(s.layer2Active).toBe(true);
      expect(s.layer2Phase).toBeCloseTo(0.0, 6);
      expect(s.layer2Rising).toBe(true);

      // Rise to 0.6 then heal > 20%: sets remainSec = 2.0 and does NOT pop off abruptly!
      stepHitVignetteState(s, 0.6, true);
      expect(s.layer2Phase).toBeCloseTo(0.6, 6);
      syncLowHpState(s, false);
      expect(s.layer2Active).toBe(true);
      expect(s.layer2RemainSec).toBe(PENALTY_PULSE_DURATION_SEC);
      expect(s.layer2Phase).toBeCloseTo(0.6, 6);

      // Finishes rising 0.6 -> 1.0 (0.4s) then falling 1.0 -> 0.0 (1.0s), stopping cleanly at phase = 0
      stepHitVignetteState(s, 0.4, false);
      expect(s.layer2Active).toBe(true);
      expect(s.layer2Phase).toBeCloseTo(1.0, 6);
      stepHitVignetteState(s, 0.5, false);
      expect(s.layer2Active).toBe(true);
      expect(s.layer2Phase).toBeCloseTo(0.5, 6);
      stepHitVignetteState(s, 0.5, false);
      expect(s.layer2Active).toBe(false);
      expect(s.layer2Phase).toBe(0);
    });

    it('clears Layer 2 immediately on death (DestroyAliveMask) and co-exists independently with Layer 1', () => {
      const s = createInitialHitVignetteState();
      syncLowHpState(s, true);
      stepHitVignetteState(s, 0.75, true); // layer2Phase = 0.75

      // Armor hit while at <= 20% HP activates Layer 1 alongside Layer 2
      triggerArmorHitFlash(s);
      expect(s.layer1RemainSec).toBeCloseTo(0.5, 6);
      expect(s.layer2Active).toBe(true);
      expect(s.layer2Phase).toBeCloseTo(0.75, 6);

      recorder.reset();
      drawOfficialHitVignettes(recorder.ctx, 1920, 1080, s.layer1RemainSec > 0, s.layer2Phase);
      // Both sibling radial gradients rendered cleanly!
      expect(recorder.radialGradients).toHaveLength(2);
      expect(recorder.radialGradients[0].stops[1].color).toBe(
        `rgba(255, 0, 0, ${MASK_BLEEDING_PEAK_ALPHA.toFixed(6)})`,
      );
      expect(recorder.radialGradients[1].stops[1].color).toBe(
        `rgba(255, 0, 0, ${(MASK_BLEEDING2_PEAK_ALPHA * 0.75).toFixed(6)})`,
      );

      // After 0.5s, Layer 1 expires while Layer 2 keeps oscillating
      stepHitVignetteState(s, 0.5, true);
      expect(s.layer1RemainSec).toBe(0);
      expect(s.layer2Active).toBe(true);
      expect(s.layer2Phase).toBeCloseTo(0.75, 6);

      // Immediate stop & clear on death
      clearHitVignetteState(s);
      expect(s.layer1RemainSec).toBe(0);
      expect(s.layer2Active).toBe(false);
      expect(s.layer2Phase).toBe(0);
      expect(isHitVignetteActive(s)).toBe(false);
    });

    it('triggers exactly 1 cycle on penalty HP-loss without truncating an active 420s low-HP pulse', () => {
      // Case A: Penalty pulse while HP > 20% runs 1 full 2.0s cycle then stops cleanly
      const s = createInitialHitVignetteState();
      triggerPenaltyPulse(s, false);
      expect(s.layer2Active).toBe(true);
      expect(s.layer2Phase).toBe(0);
      expect(s.layer2Rising).toBe(true);
      expect(s.layer2RemainSec).toBe(2.0);

      // Step 120 frames @ 60 Hz (= 2.0s exact)
      for (let i = 0; i < 60; i++) stepHitVignetteState(s, 1 / 60, false);
      expect(s.layer2Phase).toBeCloseTo(1.0, 5);
      expect(s.layer2Active).toBe(true);
      for (let i = 0; i < 60; i++) stepHitVignetteState(s, 1 / 60, false);
      expect(s.layer2Phase).toBe(0);
      expect(s.layer2Active).toBe(false);

      // Case B: Penalty pulse while ALREADY in low-HP NEVER truncates 420s remainSec!
      const low = createInitialHitVignetteState();
      syncLowHpState(low, true);
      stepHitVignetteState(low, 0.4, true);
      expect(low.layer2RemainSec).toBe(LOW_HP_PULSE_REMAIN_SEC);
      triggerPenaltyPulse(low, true);
      expect(low.layer2RemainSec).toBe(LOW_HP_PULSE_REMAIN_SEC);
      expect(low.layer2Phase).toBeCloseTo(0.4, 6);
    });

    it('tracks card, main controller and module HP loss independently across resets', () => {
      const initial = extractDamageBreakdownDeltas(null, makeBreakdown({ offline: 5 }));
      const reset = extractDamageBreakdownDeltas(initial.nextBaseline, makeBreakdown({ moduleOffline: 4 }));
      expect(reset.penaltyDelta).toBe(4);
      const next = extractDamageBreakdownDeltas(reset.nextBaseline, makeBreakdown({
        offline: 10, moduleOffline: 8, penalty: 12,
      }));
      expect(next.penaltyDelta).toBe(26);
    });

    it('pulses on module HP loss with a connected controller and ignores chassis cutoff', () => {
      vi.useFakeTimers();
      const rafSpy = vi.spyOn(window, 'requestAnimationFrame');

      host = document.createElement('div');
      document.body.appendChild(host);
      root = createRoot(host);

      // Mount alive robot at 80% HP with baseline breakdown
      act(() => {
        root!.render(
          <OfficialHitFeedbackOverlay
            robotId={3}
            hp={160}
            maxHp={200}
            isAlive={true}
            damageBreakdown={makeBreakdown()}
          />,
        );
      });
      expect(rafSpy).not.toHaveBeenCalled();

      // Module loss triggers Layer 2 even with an explicit zero controller-loss counter.
      act(() => {
        root!.render(
          <OfficialHitFeedbackOverlay
            robotId={3}
            hp={152}
            maxHp={200}
            isAlive={true}
            damageBreakdown={makeBreakdown({ moduleOffline: 8, offline: 0 })}
          />,
        );
      });
      expect(rafSpy).toHaveBeenCalled();

      // At t = 1.0s (peak of 2.0s triangle wave), Layer 2 peak alpha is drawn near 142/255
      recorder.reset();
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(recorder.radialGradients.length).toBeGreaterThan(0);
      const peakGrad = recorder.radialGradients[recorder.radialGradients.length - 1];
      expect(peakGrad.stops[1].color).toMatch(/^rgba\(255, 0, 0, 0\.5[2-6]/);

      // After full 2.0s cycle, Layer 2 finishes cleanly and stops scheduling rAF
      act(() => {
        vi.advanceTimersByTime(1200);
      });
      const rafCountAfterDone = rafSpy.mock.calls.length;
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(rafSpy.mock.calls.length).toBe(rafCountAfterDone);

      const ref = new RefereeEngine2027('rmuc2027_7v7');
      ref.skipToStage(MATCH_STAGE.InProgress);
      const robot = (id: number) => ref.getSnapshot().robots.find((r) => r.robotId === id)!;
      const initialHp = robot(3).hp;
      expect(ref.applyChassisOverpower(3)).toBe(true);
      expect(robot(3)).toMatchObject({
        hp: initialHp, chassisCutSeconds: 5, damageBreakdown: { overpower: 0, penalty: 0 },
      });
      ref.applyCommand('offline-modules', 4, 1);
      ref.setRobotOnline(103, false);
      ref.advance(2.0);
      expect(robot(4).damageBreakdown).toMatchObject({ moduleOffline: 16, offline: 0 });
      expect(robot(103).damageBreakdown?.offline).toBeGreaterThan(0);
      expect(robot(103).damageBreakdown?.moduleOffline).toBe(0);
    });
  });

  describe('4. Outgoing shooter hits do NOT trigger self-hit flash (while incoming hits DO & preserve MCU 0x0206)', () => {
    it('flags outgoing shooter hits as incoming=false so OfficialHitFeedbackOverlay produces ZERO self-hit flash', () => {
      const emittedHits: ViewportHitMarker[] = [];
      const mcuTriggerHits: unknown[] = [];

      const fakeSession: {
        onArmorHit?: (hit: {
          shooterId: number;
          targetId: number;
          surfaceKind?: 'robot-armor' | 'outpost-armor';
          ammoType?: '17mm' | '42mm';
          armorId: number;
          hitPosXMm: number;
          hitPosYMm: number;
          worldPosition: { x: number; y: number; z: number };
        }) => void;
        getPhysicsBridge: () => null;
        getLatestRenderFrame: () => null;
        getLatestMatchSnapshot: () => MatchSnapshot;
      } = {
        getPhysicsBridge: () => null,
        getLatestRenderFrame: () => null,
        getLatestMatchSnapshot: () => makeSnapshot(),
      };

      let now = 5000;
      const controller = new ArenaViewportController(
        { onArmorHit: (h) => emittedHits.push(h) },
        {
          runtime: {
            session: fakeSession,
            engineBridge: {
              isMcuHilActive: () => false,
              sendMcuTriggerHit: (payload: unknown) => mcuTriggerHits.push(payload),
              syncRefereeSnapshot: vi.fn(),
            },
          } as never,
          now: () => {
            now += 50;
            return now;
          },
        },
      );

      host = document.createElement('div');
      document.body.appendChild(host);
      root = createRoot(host);

      const rafSpy = vi.spyOn(window, 'requestAnimationFrame');
      const unbind = controller.bindArmorHitFeedback(3);
      try {
        // 1. Outgoing shooter hit (local robot 3 shoots enemy 103)
        fakeSession.onArmorHit?.({
          shooterId: 3,
          targetId: 103,
          surfaceKind: 'robot-armor',
          ammoType: '17mm',
          armorId: 1,
          hitPosXMm: 5,
          hitPosYMm: 2,
          worldPosition: { x: 4, y: 0, z: 0.3 },
        });
        expect(emittedHits).toHaveLength(1);
        expect(emittedHits[0].incoming).toBe(false);

        // Even if passed directly into OfficialHitFeedbackOverlay, outgoing hit produces ZERO flash & ZERO rAF
        recorder.reset();
        rafSpy.mockClear();
        act(() => {
          root!.render(
            <OfficialHitFeedbackOverlay
              robotId={3}
              hp={200}
              maxHp={200}
              isAlive={true}
              hitMarker={emittedHits[0] as HitMarkerState}
            />,
          );
        });
        expect(recorder.radialGradients).toHaveLength(0);
        expect(rafSpy).not.toHaveBeenCalled();

        // 2. Incoming armor hit (enemy 103 shoots local robot 3, even with NO physics/frame pose -> relativeAngleRad undefined)
        fakeSession.onArmorHit?.({
          shooterId: 103,
          targetId: 3,
          surfaceKind: 'robot-armor',
          ammoType: '42mm',
          armorId: 2,
          hitPosXMm: 12,
          hitPosYMm: -4,
          worldPosition: { x: 0, y: 0, z: 0.3 },
        });
        expect(emittedHits).toHaveLength(2);
        expect(emittedHits[1].incoming).toBe(true);
        expect(emittedHits[1].hitKind).toBe('42mm');
        expect(emittedHits[1].relativeAngleRad).toBeUndefined();

        recorder.reset();
        act(() => {
          root!.render(
            <OfficialHitFeedbackOverlay
              robotId={3}
              hp={100}
              maxHp={200}
              isAlive={true}
              hitMarker={emittedHits[1] as HitMarkerState}
            />,
          );
        });
        expect(recorder.radialGradients).toHaveLength(1);
        expect(recorder.radialGradients[0].stops[1].color).toBe(
          `rgba(255, 0, 0, ${MASK_BLEEDING_PEAK_ALPHA.toFixed(6)})`,
        );
        expect(rafSpy).toHaveBeenCalled();
      } finally {
        unbind();
      }
    });
  });
});
