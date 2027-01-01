import type { SimPerformanceStats } from '@/contracts';
import { clamp } from '../math3d';

export interface ClockIsolatorConfig {
  /** Minimum allowable local robot time scale under extreme CPU load (e.g. 0.1 = 10%) */
  minLocalTimeScale: number;
  /** Maximum local robot dt per single frame to prevent spiral-of-death */
  maxLocalStepDtSec: number;
  /** Smoothing factor for local time scale transitions (0..1) */
  smoothingAlpha: number;
  /** Margin ratio of real frame budget usable by local physics step before throttling (default 0.85) */
  budgetUtilizationRatio: number;
}

export const DEFAULT_CLOCK_ISOLATOR_CONFIG: ClockIsolatorConfig = {
  minLocalTimeScale: 0.1,
  maxLocalStepDtSec: 0.05,
  smoothingAlpha: 0.35,
  budgetUtilizationRatio: 0.85,
};

export interface IsolatedStepTick {
  /** Authoritative world dt (ALWAYS equals realDtSec, 1.0x real-time!) */
  worldDtSec: number;
  /** Isolated local robot simulation dt (throttled < worldDtSec when local host is slow) */
  localRobotDtSec: number;
  /** Authoritative world clock in seconds */
  worldClockSec: number;
  /** Local robot accumulated simulation clock in seconds */
  localRobotClockSec: number;
  /** Always 1.0 in live simulation */
  worldTimeScale: number;
  /** <= 1.0; strictly < 1.0 when local host cannot keep up with real-time budget */
  localRobotTimeScale: number;
  /** True whenever local slowdown isolation is actively throttling the local robot */
  isLocalSlowdownActive: boolean;
}

/**
 * Enforces Maintenance Gate #3 (Slow-Host Local-Only Slowdown Isolation):
 * - Authoritative `worldClockSec` (referee countdown, props, remote robots) NEVER slows down (`worldTimeScale = 1.0`).
 * - When local physics/WASM step execution exceeds frame budget, ONLY the local robot's
 *   accumulated simulation `dt` is clamped (`localRobotTimeScale < 1.0`, `isLocalSlowdownActive = true`).
 */
export class LocalClockIsolator {
  private readonly cfg: ClockIsolatorConfig;
  private worldClock = 0;
  private localClock = 0;
  private localTimeScale = 1.0;
  private slowdownActive = false;
  private lastStepMs = 0;
  private lastWorkerTimeSec?: number;
  private consecutiveOverruns = 0;
  private smoothedWorldDtSec = 1 / 60;

  constructor(config: Partial<ClockIsolatorConfig> = {}) {
    this.cfg = { ...DEFAULT_CLOCK_ISOLATOR_CONFIG, ...config };
  }

  get worldClockSec(): number {
    return this.worldClock;
  }

  get localRobotClockSec(): number {
    return this.localClock;
  }

  get worldTimeScale(): number {
    return 1.0;
  }

  get localRobotTimeScale(): number {
    return this.localTimeScale;
  }

  get isLocalSlowdownActive(): boolean {
    return this.slowdownActive;
  }

  reset(): void {
    this.worldClock = 0;
    this.localClock = 0;
    this.resetLoad();
    this.smoothedWorldDtSec = 1 / 60;
  }

  resetLoad(): void {
    this.localTimeScale = 1.0;
    this.slowdownActive = false;
    this.lastStepMs = 0;
    this.lastWorkerTimeSec = undefined;
    this.consecutiveOverruns = 0;
  }

  /** One WASM reply can span several render frames. Count only new, completed simulation steps. */
  recordWorkerStep(stepMs: number, simTimeSec: number | undefined): void {
    const previous = this.lastWorkerTimeSec;
    if (simTimeSec === undefined || (previous !== undefined && simTimeSec < previous)) {
      this.resetLoad();
    }
    this.lastWorkerTimeSec = simTimeSec;
    if (simTimeSec === undefined || previous === undefined || simTimeSec <= previous) return;
    this.recordDirectStep(stepMs, simTimeSec - previous);
  }

  recordDirectStep(stepMs: number, simulatedSec: number): void {
    // Allow a 60 Hz batch on high-refresh displays and ignore isolated scheduling/GC stalls.
    const budgetSec = Math.max(1 / 60, simulatedSec);
    this.lastStepMs = stepMs;
    if (stepMs > budgetSec * 1000) {
      if (++this.consecutiveOverruns < 3) return;
    } else {
      this.consecutiveOverruns = 0;
    }
    this.applyBudget(stepMs, budgetSec * 1000);
  }

  /**
   * Advances clocks for one frame given real elapsed `realDtSec` and optional
   * `measuredStepDurationMs` (the actual CPU time spent stepping local physics).
   *
   * Note: `worldDtSec` ALWAYS equals `realDtSec` so referee & remote entities stay at 1.0x real time.
   */
  tick(realDtSec: number, measuredStepDurationMs?: number): IsolatedStepTick {
    const worldDtSec = realDtSec > 0 && Number.isFinite(realDtSec) ? realDtSec : 0;
    this.worldClock += worldDtSec;

    if (worldDtSec > 0) {
      this.smoothedWorldDtSec = this.smoothedWorldDtSec * 0.8 + worldDtSec * 0.2;
    }

    if (measuredStepDurationMs !== undefined && Number.isFinite(measuredStepDurationMs)) {
      this.recordStepDuration(measuredStepDurationMs, worldDtSec);
    }

    const rawLocalDt = worldDtSec * this.localTimeScale;
    const localRobotDtSec = Math.min(rawLocalDt, this.cfg.maxLocalStepDtSec);
    this.localClock += localRobotDtSec;

    return {
      worldDtSec,
      localRobotDtSec,
      worldClockSec: this.worldClock,
      localRobotClockSec: this.localClock,
      worldTimeScale: 1.0,
      localRobotTimeScale: this.localTimeScale,
      isLocalSlowdownActive: this.slowdownActive,
    };
  }

  /**
   * Feeds actual measured local physics execution time (ms) against the frame's real-time budget.
   * If `stepDurationMs > budgetMs`, computes a target scale = `budgetMs / stepDurationMs < 1.0`
   * and activates local-only slowdown isolation.
   */
  recordStepDuration(stepDurationMs: number, frameWorldDtSec = this.smoothedWorldDtSec): void {
    const safeMs = Math.max(0, stepDurationMs);
    this.lastStepMs = safeMs;

    const frameBudgetMs = Math.max(1.0, frameWorldDtSec * 1000 * this.cfg.budgetUtilizationRatio);
    this.applyBudget(safeMs, frameBudgetMs);
  }

  private applyBudget(safeMs: number, frameBudgetMs: number): void {
    let targetScale = 1.0;
    if (safeMs > frameBudgetMs) {
      targetScale = clamp(frameBudgetMs / safeMs, this.cfg.minLocalTimeScale, 0.99);
    }

    // Immediate downward clamp when over budget so slow host never stalls the world;
    // smooth upward recovery when CPU catches back up.
    if (targetScale < this.localTimeScale) {
      this.localTimeScale =
        this.localTimeScale + (targetScale - this.localTimeScale) * Math.max(this.cfg.smoothingAlpha, 0.5);
      if (safeMs > frameBudgetMs * 1.15) {
        this.localTimeScale = Math.min(this.localTimeScale, targetScale);
      }
    } else {
      this.localTimeScale =
        this.localTimeScale + (targetScale - this.localTimeScale) * this.cfg.smoothingAlpha;
      if (this.localTimeScale > 0.992 && safeMs <= frameBudgetMs) {
        this.localTimeScale = 1.0;
      }
    }

    this.localTimeScale = clamp(this.localTimeScale, this.cfg.minLocalTimeScale, 1.0);
    this.slowdownActive = this.localTimeScale < 0.985;
  }

  getStats(engineBackend: SimPerformanceStats['engineBackend']): SimPerformanceStats {
    const hz = this.smoothedWorldDtSec > 1e-6 ? 1 / this.smoothedWorldDtSec : 60;
    return {
      worldTimeScale: 1.0,
      localRobotTimeScale: Number(this.localTimeScale.toFixed(4)),
      physicsStepMs: Number(this.lastStepMs.toFixed(3)),
      physicsHz: Math.round(hz),
      isLocalSlowdownActive: this.slowdownActive,
      engineBackend,
    };
  }
}
