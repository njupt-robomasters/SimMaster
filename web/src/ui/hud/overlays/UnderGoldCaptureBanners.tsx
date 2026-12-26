import React, { useEffect, useRef, useState } from 'react';
import {
  MatchStage,
  type MatchControlZoneSnapshot,
  type MatchRobotSnapshot,
  type MatchSnapshot,
  type MatchTerritorySnapshot,
} from '@/contracts';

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

const OUTPOST_TERRITORY_KIND = 0;
const FORTRESS_BUFF_SOURCE = 1;
const VULNERABILITY_BUFF_KIND = 5;

export type TerritoryBannerMode = 'capture' | 'retreat' | 'contested' | 'recovery';

export interface TerritoryBannerState {
  mode: TerritoryBannerMode;
  text: string;
  value: number;
  maximum: 5;
  animate: boolean;
  team: 'red' | 'blue';
  accentColor: string;
  barColor: string;
  borderColor: string;
}

export type FortressBannerMode = 'capture' | 'hold';

export interface FortressBannerState {
  mode: FortressBannerMode;
  text: string;
  value: number;
  maximum: 10 | 3;
  captureSeconds: number;
  holdSeconds: number;
  animate: boolean;
  attackerRobotId: number;
  accentColor: string;
  barColor: string;
  borderColor: string;
}

export interface ControlZoneCardState {
  id: number; // 0=RedHighGround, 1=BlueHighGround, 2=ControlZone
  title: string;
  owner: 'red' | 'blue' | null;
  team: 'red' | 'blue' | null;
  redActive: boolean;
  blueActive: boolean;
  contested: boolean;
  redProgressSeconds: number;
  blueProgressSeconds: number;
  progressSeconds: number;
  maximum: 5;
  statusText: string;
  timeText: string;
  color: string;
  borderColor: string;
  animate: boolean;
}

export interface UnderGoldCaptureBannersProps {
  snapshot: MatchSnapshot;
  /** Focused robot ID (`null`, `undefined`, or `0` for Spectator). */
  focusRobotId?: number | null;
  /** Continuous HUD uniform scale (`clamp(min(w/1920, h/1080), 0.5, 2.0)`). */
  hudScale?: number;
  /** Whether to display the 3V3 ControlZoneStrip 3-card row under the Gold bar (default `true`). */
  showControlZones?: boolean;
  /** Whether the top scoreboard is collapsed (shifts banners neatly below top chrome). */
  topBarCollapsed?: boolean;
  /** Optional deterministic elapsed time (seconds) since snapshot for tests/previews. */
  elapsedSecondsOverride?: number;
  /** When true, renders inline as a normal flex child inside ArenaHudRoot's unified under-gold stack. */
  embeddedInStack?: boolean;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * 1:1 port of `MatchBanners.OutpostProgress(RefereeTerritorySnapshot, double dt)`.
 * Smoothly increases while occupied, decays (`-dt`) when retreating, or counts down recovery.
 */
export function computeOutpostProgress(
  territory: MatchTerritorySnapshot,
  dtSeconds: number,
): number {
  const safeDt = clamp(Number.isFinite(dtSeconds) ? dtSeconds : 0, 0, BANNER_INTERPOLATION_LIMIT_SECONDS);
  if (territory.temporaryOwner !== 'none') {
    return clamp(5 - territory.fullControlProgressSeconds - safeDt, 0, 5);
  }
  const active = Boolean(territory.redActive) || Boolean(territory.blueActive);
  const delta = active ? safeDt : -safeDt;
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
): TerritoryBannerState | null {
  if (!snapshot || snapshot.stage === MatchStage.Settlement || snapshot.territories.length === 0) {
    return null;
  }

  const isSpectator = focusRobotId === null || focusRobotId === undefined || focusRobotId <= 0;
  const robot: MatchRobotSnapshot | undefined = isSpectator
    ? undefined
    : snapshot.robots.find((r) => r.robotId === focusRobotId);
  const robotEligible = Boolean(robot && robot.isAlive && robot.weaknessRemainingSeconds <= 0);

  const isCapturing = (t: MatchTerritorySnapshot): boolean => {
    if (t.kind !== OUTPOST_TERRITORY_KIND || t.temporaryOwner !== 'none' || t.captureProgressSeconds <= 0) {
      return false;
    }
    const redActive = Boolean(t.redActive);
    const blueActive = Boolean(t.blueActive);
    // After leaving, the attacker's RFID bit is already clear while the capture timer drains.
    if (!redActive && !blueActive) {
      return isSpectator || (robotEligible && robot!.team !== t.fullOwner);
    }
    const attackerActive = t.fullOwner === 'red' ? blueActive : redActive;
    if (!attackerActive) return false;
    if (isSpectator) return true;
    const teamOffset = t.team === 'red' ? 0 : 1;
    const pointsMask = (1 << (6 + teamOffset)) | (1 << (8 + teamOffset));
    return robotEligible && robot!.team !== t.fullOwner && (robot!.rfidMask1 & pointsMask) !== 0;
  };

  const territory =
    snapshot.territories.find(isCapturing) ??
    snapshot.territories.find(
      (t) =>
        t.kind === OUTPOST_TERRITORY_KIND &&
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
  const retreating = !restoring && !redActive && !blueActive;

  const value = computeOutpostProgress(territory, elapsed);
  if (retreating && value <= 0) return null;

  const mode: TerritoryBannerMode = contested
    ? 'contested'
    : restoring
      ? 'recovery'
      : retreating
        ? 'retreat'
        : 'capture';

  const valueStr = value.toFixed(1);
  const text =
    mode === 'contested'
      ? '前哨阵地争夺中（已暂停）'
      : mode === 'recovery'
        ? `前哨阵地恢复完全控制  ${valueStr}s`
        : mode === 'retreat'
          ? `前哨阵地占领回退中  ${valueStr}s / 5.0s`
          : `占领敌方前哨阵地中  ${valueStr}s / 5.0s`;

  // Semantic progress colors (NEVER Red — Red is strictly reserved for critical errors/disconnects):
  // - Active capture & recovery => always Theme Blue (#1FA4F5 / #28B2FF) regardless of team side.
  // - Negative / decaying / blocked (`retreat` & `contested`) => always Warning Yellow/Amber (#F4A261 / #FFD376).
  const isNegativeOrBlocked = mode === 'contested' || mode === 'retreat';
  const accentColor = isNegativeOrBlocked
    ? CAPTURE_BANNER_COLORS.amberAccent
    : CAPTURE_BANNER_COLORS.blue;
  const barColor = isNegativeOrBlocked
    ? CAPTURE_BANNER_COLORS.amberBar
    : CAPTURE_BANNER_COLORS.blue;
  const borderColor = isNegativeOrBlocked
    ? CAPTURE_BANNER_COLORS.amberBorder
    : CAPTURE_BANNER_COLORS.blueBorder;

  return {
    mode,
    text,
    value,
    maximum: 5,
    animate: animate && safeElapsed < BANNER_INTERPOLATION_LIMIT_SECONDS,
    team: territory.team,
    accentColor,
    barColor,
    borderColor,
  };
}

function isActivelyHoldingEnemyFortress(robot: MatchRobotSnapshot): boolean {
  if (!robot.isAlive) return false;
  const rawHold = robot.captureHoldSeconds ?? 0;
  return robot.buffs.some((b) => {
    if (b.kind !== VULNERABILITY_BUFF_KIND) return false;
    if (b.isSustainedActive !== undefined || b.sourceCode !== undefined) {
      return (
        b.isSustainedActive === true &&
        (b.sourceCode === undefined || b.sourceCode === FORTRESS_BUFF_SOURCE)
      );
    }
    // Compatibility fallback for minimal test fixtures omitting optional buff metadata.
    return b.remainingSeconds > 0 && rawHold >= 2.999;
  });
}

/**
 * 1:1 port of `MatchBanners.Fortress(MatchStateSnapshot?, RobotSlotId)`.
 * Evaluates Enemy Fortress 10s capture progress and 3s amber retention countdown on leave.
 */
export function evaluateFortressBanner(
  snapshot: MatchSnapshot | null | undefined,
  focusRobotId: number | null | undefined = null,
  elapsedSeconds = 0,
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

  if (active) {
    const value = Math.min(10, bestCapture + Math.min(FORTRESS_ACTIVE_INTERPOLATION_LIMIT_SECONDS, safeElapsed));
    // Active fortress capture is ALWAYS Theme Blue (NEVER Red, even when Red team is capturing).
    return {
      mode: 'capture',
      text: `堡垒占领中 ${value.toFixed(1)}s / 10s`,
      value,
      maximum: 10,
      captureSeconds: value,
      holdSeconds: rawHold,
      animate: !isPaused && safeElapsed < FORTRESS_ACTIVE_INTERPOLATION_LIMIT_SECONDS,
      attackerRobotId: attacker.robotId,
      accentColor: CAPTURE_BANNER_COLORS.blue,
      barColor: CAPTURE_BANNER_COLORS.blue,
      borderColor: CAPTURE_BANNER_COLORS.blueBorder,
    };
  }

  const clampedHold = clamp(hold, 0, 3);
  return {
    mode: 'hold',
    text: `堡垒进度保留 ${bestCapture.toFixed(1)}s / 10s · ${clampedHold.toFixed(1)}s 后清空`,
    value: clampedHold,
    maximum: 3,
    captureSeconds: bestCapture,
    holdSeconds: clampedHold,
    animate: !isPaused && clampedHold > 0,
    attackerRobotId: attacker.robotId,
    accentColor: CAPTURE_BANNER_COLORS.amberAccent,
    barColor: CAPTURE_BANNER_COLORS.amberBar,
    borderColor: CAPTURE_BANNER_COLORS.amberBorder,
  };
}

const CONTROL_ZONE_ORDER: ReadonlyArray<{ id: number; title: string }> = [
  { id: 0, title: '红方高地' },
  { id: 2, title: '中央控制区' },
  { id: 1, title: '蓝方高地' },
];

function interpolateControlZone(
  zone: MatchControlZoneSnapshot,
  dtSeconds: number,
): { red: number; blue: number; owner: 'red' | 'blue' | null; canAnimate: boolean } {
  let red = clamp(zone.redCaptureProgressSeconds, 0, 5);
  let blue = clamp(zone.blueCaptureProgressSeconds, 0, 5);
  const redActive = Boolean(zone.redActive);
  const blueActive = Boolean(zone.blueActive);
  let owner: 'red' | 'blue' | null =
    zone.owner === 'red' || zone.owner === 'blue' ? zone.owner : null;

  if (redActive && blueActive) {
    return { red, blue, owner, canAnimate: false };
  }

  const dt = clamp(Number.isFinite(dtSeconds) ? dtSeconds : 0, 0, BANNER_INTERPOLATION_LIMIT_SECONDS);
  let canAnimate = false;

  if (redActive && blue === 0) {
    canAnimate = red < 5;
    red = Math.min(5, red + dt);
  } else if (redActive && blue > 0) {
    canAnimate = true;
    blue = Math.max(0, blue - dt);
  } else if (blueActive && red === 0) {
    canAnimate = blue < 5;
    blue = Math.min(5, blue + dt);
  } else if (blueActive && red > 0) {
    canAnimate = true;
    red = Math.max(0, red - dt);
  } else if (red > 0 || blue > 0) {
    canAnimate = true;
    red = Math.max(0, red - dt);
    blue = Math.max(0, blue - dt);
  }

  if (red < 1e-6) red = 0;
  if (blue < 1e-6) blue = 0;
  if (red >= 5 - 1e-8) owner = 'red';
  else if (blue >= 5 - 1e-8) owner = 'blue';
  else if (red === 0 && blue === 0) owner = null;

  return { red, blue, owner, canAnimate };
}

/**
 * 1:1 port of `SimMaster.Shell.Controls.ControlZoneStrip` card evaluation for RMUL 3V3.
 * Enforces canonical [红方高地 (id 0) | 中央控制区 (id 2) | 蓝方高地 (id 1)] ordering.
 */
export function evaluateControlZoneCards(
  snapshot: MatchSnapshot | null | undefined,
  elapsedSeconds = 0,
): ControlZoneCardState[] {
  if (!snapshot || !snapshot.controlZones || snapshot.controlZones.length === 0) {
    return [];
  }

  const isPausedOrFinished =
    snapshot.stage === MatchStage.Paused || snapshot.stage === MatchStage.Settlement;
  const safeElapsed = isPausedOrFinished
    ? 0
    : Math.max(0, Number.isFinite(elapsedSeconds) ? elapsedSeconds : 0);

  const cards: ControlZoneCardState[] = [];
  for (const spec of CONTROL_ZONE_ORDER) {
    const zone = snapshot.controlZones.find((z) => z.id === spec.id);
    if (!zone) continue;

    const contested = Boolean(zone.redActive && zone.blueActive);
    const { red, blue, owner, canAnimate } = interpolateControlZone(zone, safeElapsed);
    const team: 'red' | 'blue' | null =
      owner ?? (red > 0 ? 'red' : blue > 0 ? 'blue' : null);
    const color =
      team === 'red'
        ? CAPTURE_BANNER_COLORS.red
        : team === 'blue'
          ? CAPTURE_BANNER_COLORS.blue
          : CAPTURE_BANNER_COLORS.neutral;
    const teamName = team === 'red' ? '红方' : '蓝方';
    const statusText = owner
      ? `${teamName}已占领`
      : contested
        ? '争夺中'
        : team
          ? `${teamName}占领中`
          : '中立';
    const progressSeconds = clamp(Math.max(red, blue), 0, 5);
    const timeText =
      contested && owner ? '争夺中' : `${progressSeconds.toFixed(1)}/5`;

    cards.push({
      id: spec.id,
      title: spec.title,
      owner,
      team,
      redActive: Boolean(zone.redActive),
      blueActive: Boolean(zone.blueActive),
      contested,
      redProgressSeconds: red,
      blueProgressSeconds: blue,
      progressSeconds,
      maximum: 5,
      statusText,
      timeText,
      color,
      borderColor: contested ? CAPTURE_BANNER_COLORS.contestedBorder : color,
      animate:
        !isPausedOrFinished &&
        canAnimate &&
        safeElapsed < BANNER_INTERPOLATION_LIMIT_SECONDS,
    });
  }
  return cards;
}

function buildSnapshotKey(snapshot: MatchSnapshot, focusRobotId: number | null | undefined): string {
  const territoryKey = snapshot.territories
    .filter((t) => t.kind === OUTPOST_TERRITORY_KIND)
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

interface ChamferProgressBannerProps {
  label: string;
  value: number;
  maximum: number;
  accentColor: string;
  barColor: string;
  borderColor: string;
  mode: string;
  dataAttr: 'territory' | 'fortress';
}

function ChamferProgressBanner({
  label,
  value,
  maximum,
  accentColor,
  barColor,
  borderColor,
  mode,
  dataAttr,
}: ChamferProgressBannerProps) {
  const pct = clamp((value / Math.max(0.01, maximum)) * 100, 0, 100);
  const dataProps =
    dataAttr === 'territory'
      ? { 'data-territory-banner': 'true' }
      : { 'data-fortress-banner': 'true' };

  return (
    <div
      className="pointer-events-none flex min-w-[260px] flex-col gap-[5px] px-4 py-2 shadow-xl"
      style={{
        background: CAPTURE_BANNER_COLORS.surface,
        border: `1px solid ${borderColor}`,
        borderLeft: `3px solid ${accentColor}`,
        clipPath:
          'polygon(8px 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%, 0 8px)',
      }}
      role="status"
      data-banner-mode={mode}
      data-progress-value={value.toFixed(2)}
      data-progress-max={String(maximum)}
      data-accent-color={accentColor}
      data-bar-color={barColor}
      {...dataProps}
    >
      <div
        className="whitespace-nowrap text-center text-[14px] font-semibold leading-tight"
        style={{
          color: CAPTURE_BANNER_COLORS.labelText,
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        {label}
      </div>
      <div
        className="h-[4px] w-full overflow-hidden rounded-full"
        style={{ background: CAPTURE_BANNER_COLORS.track }}
      >
        <div
          className="h-full"
          style={{
            width: `${pct.toFixed(1)}%`,
            background:
              barColor === CAPTURE_BANNER_COLORS.blue
                ? CAPTURE_BANNER_COLORS.blueBarGradient
                : barColor,
          }}
        />
      </div>
    </div>
  );
}

/**
 * Legacy SimMaster Under-Gold Capture Progress Banners (`MatchBanners.cs` + `ControlZoneStrip.cs`).
 * Renders Outpost 5s capture/retreat/contested/recovery, Enemy Fortress 10s capture + 3s amber hold,
 * and RMUL 3V3 ControlZoneStrip 3-card row directly beneath the top Gold/Control bar.
 */
export function UnderGoldCaptureBanners({
  snapshot,
  focusRobotId = null,
  hudScale = 1,
  showControlZones = true,
  topBarCollapsed = false,
  elapsedSecondsOverride,
  embeddedInStack = false,
}: UnderGoldCaptureBannersProps) {
  const snapshotKey = buildSnapshotKey(snapshot, focusRobotId);
  const snapshotRef = useRef<MatchSnapshot>(snapshot);
  snapshotRef.current = snapshot;

  const anchorMsRef = useRef<number>(
    typeof performance !== 'undefined' ? performance.now() : 0,
  );
  const lastKeyRef = useRef<string>(snapshotKey);
  const [liveElapsedSec, setLiveElapsedSec] = useState(0);

  const keyChanged = lastKeyRef.current !== snapshotKey;
  if (keyChanged) {
    lastKeyRef.current = snapshotKey;
    anchorMsRef.current = typeof performance !== 'undefined' ? performance.now() : 0;
  }

  const effectiveElapsed =
    elapsedSecondsOverride !== undefined
      ? elapsedSecondsOverride
      : keyChanged
        ? 0
        : liveElapsedSec;

  const territory = evaluateTerritoryBanner(snapshot, focusRobotId, effectiveElapsed);
  const fortress = evaluateFortressBanner(snapshot, focusRobotId, effectiveElapsed);
  const zoneCards = showControlZones
    ? evaluateControlZoneCards(snapshot, effectiveElapsed)
    : [];

  const needsAnimation =
    elapsedSecondsOverride === undefined &&
    Boolean(
      territory?.animate ||
        fortress?.animate ||
        zoneCards.some((card) => card.animate),
    );

  useEffect(() => {
    setLiveElapsedSec(0);
    if (elapsedSecondsOverride !== undefined || !needsAnimation) return;
    if (typeof requestAnimationFrame !== 'function') return;

    let rafId = 0;
    const tick = () => {
      const now = typeof performance !== 'undefined' ? performance.now() : 0;
      const dt = Math.max(0, (now - anchorMsRef.current) / 1000);
      setLiveElapsedSec(dt);
      const current = snapshotRef.current;
      const nextTerritory = evaluateTerritoryBanner(current, focusRobotId, dt);
      const nextFortress = evaluateFortressBanner(current, focusRobotId, dt);
      const nextZones = showControlZones ? evaluateControlZoneCards(current, dt) : [];
      if (
        nextTerritory?.animate ||
        nextFortress?.animate ||
        nextZones.some((card) => card.animate)
      ) {
        rafId = requestAnimationFrame(tick);
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [snapshotKey, needsAnimation, elapsedSecondsOverride, focusRobotId, showControlZones]);

  if (!territory && !fortress && zoneCards.length === 0) {
    return null;
  }

  // Row 2 Center Well (7V7 Control y=96..130 + Full-Size Gold y=135..181) ends at y=181px;
  // baseTopPx=188 leaves a clean +7px margin below Gold when rendered standalone.
  const baseTopPx = topBarCollapsed ? 52 : 188;

  const content = (
    <>
      {zoneCards.length > 0 && (
        <div
          className="pointer-events-none grid w-[522px] grid-cols-3 gap-1"
          data-under-gold-control-zones
        >
          {zoneCards.map((card) => {
            const pct = clamp((card.progressSeconds / card.maximum) * 100, 0, 100);
            const cardBackground =
              card.team === 'red'
                ? card.owner
                  ? CAPTURE_BANNER_COLORS.redOwnedSurface
                  : CAPTURE_BANNER_COLORS.redCapturingSurface
                : card.team === 'blue'
                  ? card.owner
                    ? CAPTURE_BANNER_COLORS.blueOwnedSurface
                    : CAPTURE_BANNER_COLORS.blueCapturingSurface
                  : CAPTURE_BANNER_COLORS.cardSurface;
            const barBackground =
              card.team === 'red'
                ? CAPTURE_BANNER_COLORS.redBarGradient
                : card.team === 'blue'
                  ? CAPTURE_BANNER_COLORS.blueBarGradient
                  : card.color;
            return (
              <div
                key={card.id}
                className="flex h-[34px] flex-col justify-between rounded-[3px] px-[5px] py-[2px]"
                style={{
                  background: cardBackground,
                  border: `1px solid ${card.borderColor}`,
                }}
                data-control-zone-card={card.id}
                data-zone-contested={card.contested ? 'true' : 'false'}
                data-border-color={card.borderColor}
                data-bar-color={card.color}
                data-progress-value={card.progressSeconds.toFixed(2)}
              >
                <div className="flex items-center justify-between gap-1 text-[11.5px] leading-none">
                  <span className="truncate font-medium text-white">{card.title}</span>
                  <span className="shrink-0 font-bold" style={{ color: card.color }}>
                    {card.statusText}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <div
                    className="h-[4px] flex-1 overflow-hidden rounded-full"
                    style={{ background: CAPTURE_BANNER_COLORS.cardTrack }}
                  >
                    <div
                      className="h-full"
                      style={{
                        width: `${pct.toFixed(1)}%`,
                        background: barBackground,
                      }}
                    />
                  </div>
                  <span
                    className="shrink-0 font-mono text-[10px] leading-none text-white"
                    style={{ fontVariantNumeric: 'tabular-nums' }}
                  >
                    {card.timeText}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {territory && (
        <ChamferProgressBanner
          label={territory.text}
          value={territory.value}
          maximum={territory.maximum}
          accentColor={territory.accentColor}
          barColor={territory.barColor}
          borderColor={territory.borderColor}
          mode={territory.mode}
          dataAttr="territory"
        />
      )}

      {fortress && (
        <ChamferProgressBanner
          label={fortress.text}
          value={fortress.value}
          maximum={fortress.maximum}
          accentColor={fortress.accentColor}
          barColor={fortress.barColor}
          borderColor={fortress.borderColor}
          mode={fortress.mode}
          dataAttr="fortress"
        />
      )}
    </>
  );

  if (embeddedInStack) {
    return (
      <div
        className="pointer-events-none flex flex-col items-center gap-[6px]"
        data-under-gold-capture-banners
      >
        {content}
      </div>
    );
  }

  return (
    <div
      className="pointer-events-none fixed left-1/2 z-[25] flex flex-col items-center gap-[6px]"
      style={{
        top: Math.round(baseTopPx * hudScale),
        transform: `translateX(-50%) scale(${hudScale})`,
        transformOrigin: 'top center',
      }}
      data-under-gold-capture-banners
    >
      {content}
    </div>
  );
}
