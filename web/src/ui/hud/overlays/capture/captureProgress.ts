import {
  MatchStage,
  type LanguagePreference,
  type MatchRobotSnapshot,
  type MatchSnapshot,
  type MatchTerritorySnapshot,
} from '@/contracts';
import { createLanguageTranslator } from '@/i18n';
import { RefereeBuffKind, RefereeBuffSource, RefereeTerritoryKind } from '@/sim/referee/RuleSet2027';
import { territoryProgressRate } from '@/sim/referee/fieldProgress';

/** Matches legacy `MatchBanners.InterpolationLimit` (0.65 s). */
export const BANNER_INTERPOLATION_LIMIT_SECONDS = 0.65;
/** Matches legacy `MatchBanners.Fortress` active capture forward clamp (0.15 s). */
export const FORTRESS_ACTIVE_INTERPOLATION_LIMIT_SECONDS = 0.15;

export const CAPTURE_BANNER_COLORS = {
  surface: 'rgba(10, 24, 34, 0.93)',
  cardSurface: 'rgba(10, 24, 34, 0.90)',
  redOwnedSurface: 'linear-gradient(90deg, rgba(230, 57, 70, 0.32) 0%, rgba(16, 18, 28, 0.92) 100%)',
  redCapturingSurface: 'linear-gradient(90deg, rgba(230, 57, 70, 0.18) 0%, rgba(12, 18, 28, 0.92) 100%)',
  blueOwnedSurface: 'linear-gradient(90deg, rgba(31, 164, 245, 0.32) 0%, rgba(12, 20, 32, 0.92) 100%)',
  blueCapturingSurface: 'linear-gradient(90deg, rgba(31, 164, 245, 0.18) 0%, rgba(12, 20, 32, 0.92) 100%)',
  track: '#1A2736',
  cardTrack: '#1A2736',
  labelText: '#F0F6FC',
  cyan: '#1FA4F5',
  cyanBorder: 'rgba(31, 164, 245, 0.82)',
  red: '#FF4655',
  redDeep: '#E63946',
  redBarGradient: 'linear-gradient(90deg, #E63946 0%, #FF4655 100%)',
  redBorder: 'rgba(255, 70, 85, 0.82)',
  blue: '#1FA4F5',
  blueBright: '#28B2FF',
  blueBarGradient: 'linear-gradient(90deg, #1FA4F5 0%, #28B2FF 100%)',
  blueBorder: 'rgba(31, 164, 245, 0.82)',
  neutral: '#B8C7DB',
  amberAccent: '#F4A261',
  amberBar: '#FFD376',
  amberBorder: 'rgba(244, 162, 97, 0.78)',
  contestedBorder: '#FFD376',
} as const;

interface CaptureBannerState {
  text: string;
  value: number;
  animate: boolean;
  accentColor: string;
  barColor: string;
  borderColor: string;
}

export type TerritoryBannerMode = 'capture' | 'retreat' | 'contested' | 'recovery';

export interface TerritoryBannerState extends CaptureBannerState {
  mode: TerritoryBannerMode;
  maximum: 5;
  team: 'red' | 'blue';
}

export type FortressBannerMode = 'capture' | 'hold';

export interface FortressBannerState extends CaptureBannerState {
  mode: FortressBannerMode;
  maximum: 10 | 3;
  captureSeconds: number;
  holdSeconds: number;
  attackerRobotId: number;
}

// Progress colors are independent of team. Amber marks a pause, decay or hold.
const ACTIVE_COLORS = {
  accentColor: CAPTURE_BANNER_COLORS.blue,
  barColor: CAPTURE_BANNER_COLORS.blue,
  borderColor: CAPTURE_BANNER_COLORS.blueBorder,
};
const HOLD_COLORS = {
  accentColor: CAPTURE_BANNER_COLORS.amberAccent,
  barColor: CAPTURE_BANNER_COLORS.amberBar,
  borderColor: CAPTURE_BANNER_COLORS.amberBorder,
};

export function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function outpostRate(territory: MatchTerritorySnapshot): -1 | 0 | 1 {
  const controller = territory.temporaryOwner === 'none' ? territory.fullOwner : territory.temporaryOwner;
  return territoryProgressRate(controller, Boolean(territory.redActive), Boolean(territory.blueActive));
}

/** Show elapsed time to gain temporary control and remaining time to regain full control. */
export function computeOutpostProgress(
  territory: MatchTerritorySnapshot,
  dtSeconds: number,
): number {
  const safeDt = clamp(Number.isFinite(dtSeconds) ? dtSeconds : 0, 0, BANNER_INTERPOLATION_LIMIT_SECONDS);
  const delta = outpostRate(territory) * safeDt;
  if (territory.temporaryOwner !== 'none') {
    return clamp(5 - territory.fullControlProgressSeconds - delta, 0, 5);
  }
  return clamp(territory.captureProgressSeconds + delta, 0, 5);
}

/**
 * 1:1 port of `MatchBanners.UpdateTerritory` + `MatchBanners.Territory`.
 * Evaluates 7V7 Outpost 5s capture, smooth retreat decay, contested pause, and recovery countdown.
 */
export function evaluateTerritoryBanner(
  snapshot: MatchSnapshot | null | undefined,
  focusRobotId: number | null | undefined = null,
  elapsedSeconds = 0,
  language: LanguagePreference = 'zh-CN',
): TerritoryBannerState | null {
  if (!snapshot || snapshot.stage === MatchStage.Settlement || snapshot.territories.length === 0) {
    return null;
  }

  const isSpectator = focusRobotId === null || focusRobotId === undefined || focusRobotId <= 0;
  const robot: MatchRobotSnapshot | undefined = isSpectator
    ? undefined
    : snapshot.robots.find((r) => r.robotId === focusRobotId);
  const attacker = robot?.isAlive && robot.weaknessRemainingSeconds <= 0 ? robot : undefined;

  const isCapturing = (t: MatchTerritorySnapshot): boolean => {
    if (t.kind !== RefereeTerritoryKind.Outpost || t.temporaryOwner !== 'none' || t.captureProgressSeconds <= 0) {
      return false;
    }
    const redActive = Boolean(t.redActive);
    const blueActive = Boolean(t.blueActive);
    const attackerActive = t.fullOwner === 'red' ? blueActive : redActive;
    if (!attackerActive) {
      return isSpectator || (attacker !== undefined && attacker.team !== t.fullOwner);
    }
    if (isSpectator) return true;
    const teamOffset = t.team === 'red' ? 0 : 1;
    const pointsMask = (1 << (6 + teamOffset)) | (1 << (8 + teamOffset));
    return attacker !== undefined && attacker.team !== t.fullOwner &&
      ((attacker.activeZoneMask ?? attacker.rfidMask1) & pointsMask) !== 0;
  };

  const territory =
    snapshot.territories.find(isCapturing) ??
    snapshot.territories.find(
      (t) =>
        t.kind === RefereeTerritoryKind.Outpost &&
        t.temporaryOwner !== 'none' &&
        t.fullControlProgressSeconds > 0,
    );

  if (!territory) return null;

  const isPaused = snapshot.stage === MatchStage.Paused;
  const redActive = Boolean(territory.redActive);
  const blueActive = Boolean(territory.blueActive);
  const contested = redActive && blueActive;
  const restoring = territory.temporaryOwner !== 'none';
  const animate = !contested && !isPaused;
  const safeElapsed = Number.isFinite(elapsedSeconds) ? Math.max(0, elapsedSeconds) : 0;
  const elapsed = animate ? Math.min(BANNER_INTERPOLATION_LIMIT_SECONDS, safeElapsed) : 0;
  const retreating = !restoring && outpostRate(territory) < 0;

  const value = computeOutpostProgress(territory, elapsed);
  if (retreating && value <= 0) return null;
  if (restoring && value >= 5) return null;

  const mode: TerritoryBannerMode = contested
    ? 'contested'
    : restoring
      ? 'recovery'
      : retreating
        ? 'retreat'
        : 'capture';

  const t = createLanguageTranslator(language);
  const valueStr = value.toFixed(1);
  const text =
    mode === 'contested'
      ? t('web.capture.outpostContested')
      : mode === 'recovery'
        ? t('web.capture.outpostRecovery', valueStr)
        : mode === 'retreat'
          ? t('web.capture.outpostRetreat', valueStr)
          : t('web.capture.outpostCapturing', valueStr);

  return {
    mode,
    text,
    value,
    maximum: 5,
    animate: animate && safeElapsed < BANNER_INTERPOLATION_LIMIT_SECONDS,
    team: territory.team,
    ...(mode === 'contested' || mode === 'retreat' ? HOLD_COLORS : ACTIVE_COLORS),
  };
}

function isActivelyHoldingEnemyFortress(robot: MatchRobotSnapshot): boolean {
  if (!robot.isAlive) return false;
  if (robot.activeZoneMask !== undefined) {
    const enemyFortress = 1 << (robot.team === 'red' ? 5 : 4);
    return (robot.activeZoneMask & enemyFortress) !== 0;
  }
  return robot.buffs.some(b =>
    b.kind === RefereeBuffKind.Vulnerability &&
    b.sourceCode === RefereeBuffSource.Fortress && b.isSustainedActive);
}

/**
 * 1:1 port of `MatchBanners.Fortress(MatchStateSnapshot?, RobotSlotId)`.
 * Evaluates Enemy Fortress 10s capture progress and 3s amber retention countdown on leave.
 */
export function evaluateFortressBanner(
  snapshot: MatchSnapshot | null | undefined,
  focusRobotId: number | null | undefined = null,
  elapsedSeconds = 0,
  language: LanguagePreference = 'zh-CN',
): FortressBannerState | null {
  if (!snapshot || snapshot.stage === MatchStage.Settlement || snapshot.robots.length === 0) {
    return null;
  }

  const isSpectator = focusRobotId === null || focusRobotId === undefined || focusRobotId <= 0;
  const candidates = isSpectator
    ? snapshot.robots
    : snapshot.robots.filter((r) => r.robotId === focusRobotId);

  let attacker: MatchRobotSnapshot | undefined;
  let bestCapture = -1;
  for (const r of candidates) {
    const cap = r.captureSeconds ?? 0;
    if (cap > bestCapture) {
      bestCapture = cap;
      attacker = r;
    }
  }

  if (!attacker || bestCapture <= 0 || bestCapture >= 10) {
    return null;
  }

  const isPaused = snapshot.stage === MatchStage.Paused;
  const active = isActivelyHoldingEnemyFortress(attacker);
  const safeElapsed = isPaused ? 0 : Math.max(0, Number.isFinite(elapsedSeconds) ? elapsedSeconds : 0);
  const rawHold = Math.max(0, attacker.captureHoldSeconds ?? 0);
  const hold = Math.max(0, rawHold - safeElapsed);

  if (!active && hold <= 0) {
    return null;
  }

  const t = createLanguageTranslator(language);
  if (active) {
    const value = Math.min(10, bestCapture + Math.min(FORTRESS_ACTIVE_INTERPOLATION_LIMIT_SECONDS, safeElapsed));
    // Active fortress capture is ALWAYS Theme Blue (NEVER Red, even when Red team is capturing).
    return {
      mode: 'capture',
      text: t('web.capture.fortressCapturing', value.toFixed(1)),
      value,
      maximum: 10,
      captureSeconds: value,
      holdSeconds: rawHold,
      animate: !isPaused && safeElapsed < FORTRESS_ACTIVE_INTERPOLATION_LIMIT_SECONDS,
      attackerRobotId: attacker.robotId,
      ...ACTIVE_COLORS,
    };
  }

  const clampedHold = clamp(hold, 0, 3);
  return {
    mode: 'hold',
    text: t('web.capture.fortressHold', bestCapture.toFixed(1), clampedHold.toFixed(1)),
    value: clampedHold,
    maximum: 3,
    captureSeconds: bestCapture,
    holdSeconds: clampedHold,
    animate: !isPaused && clampedHold > 0,
    attackerRobotId: attacker.robotId,
    ...HOLD_COLORS,
  };
}

export function buildSnapshotKey(snapshot: MatchSnapshot, focusRobotId: number | null | undefined): string {
  const territoryKey = snapshot.territories
    .filter((t) => t.kind === RefereeTerritoryKind.Outpost)
    .map(
      (t) =>
        `${t.team}:${t.fullOwner}:${t.temporaryOwner}:${t.captureProgressSeconds.toFixed(3)}:${t.fullControlProgressSeconds.toFixed(3)}:${t.redActive ? 1 : 0}${t.blueActive ? 1 : 0}`,
    )
    .join('|');

  const fortressKey = snapshot.robots
    .filter((r) => (r.captureSeconds ?? 0) > 0 || (r.captureHoldSeconds ?? 0) > 0)
    .map(
      (r) =>
        `${r.robotId}:${(r.captureSeconds ?? 0).toFixed(3)}:${(r.captureHoldSeconds ?? 0).toFixed(3)}:${isActivelyHoldingEnemyFortress(r) ? 1 : 0}`,
    )
    .join('|');

  const zoneKey = (snapshot.controlZones ?? [])
    .map(
      (z) =>
        `${z.id}:${z.owner ?? 'none'}:${z.redCaptureProgressSeconds.toFixed(3)}:${z.blueCaptureProgressSeconds.toFixed(3)}:${z.redActive ? 1 : 0}${z.blueActive ? 1 : 0}`,
    )
    .join('|');

  return `${snapshot.arenaId}#${snapshot.resetSequence}#${snapshot.stage}#${focusRobotId ?? 'spec'}#${territoryKey}#${fortressKey}#${zoneKey}`;
}
