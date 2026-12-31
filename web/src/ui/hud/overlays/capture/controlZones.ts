import { MatchStage, type MatchControlZoneSnapshot, type MatchSnapshot } from '@/contracts';
import { BANNER_INTERPOLATION_LIMIT_SECONDS, CAPTURE_BANNER_COLORS, clamp } from './captureProgress';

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
