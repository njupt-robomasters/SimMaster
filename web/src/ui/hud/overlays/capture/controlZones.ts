import { MatchStage, type LanguagePreference, type MatchControlZoneSnapshot, type MatchSnapshot } from '@/contracts';
import { createLanguageTranslator } from '@/i18n';
import { advanceZoneProgress } from '@/sim/referee/fieldProgress';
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

const CONTROL_ZONE_ORDER: ReadonlyArray<{ id: number; titleKey: string }> = [
  { id: 0, titleKey: 'web.zone3v3.redHighland' },
  { id: 2, titleKey: 'web.zone3v3.centerControl' },
  { id: 1, titleKey: 'web.zone3v3.blueHighland' },
];

function interpolateControlZone(
  zone: MatchControlZoneSnapshot,
  dtSeconds: number,
): { red: number; blue: number; owner: 'red' | 'blue' | null; canAnimate: boolean } {
  const projection = {
    redProgress: clamp(zone.redCaptureProgressSeconds, 0, 5),
    blueProgress: clamp(zone.blueCaptureProgressSeconds, 0, 5),
    redActive: zone.redActive,
    blueActive: zone.blueActive,
    owner: zone.owner === 'none' ? null : zone.owner,
  };
  const dt = clamp(dtSeconds, 0, BANNER_INTERPOLATION_LIMIT_SECONDS);
  const canAnimate = advanceZoneProgress(projection, dt);
  return {
    red: projection.redProgress, blue: projection.blueProgress,
    owner: projection.owner, canAnimate,
  };
}

/**
 * 1:1 port of `SimMaster.Shell.Controls.ControlZoneStrip` card evaluation for RMUL 3V3.
 * Enforces canonical [红方高地 (id 0) | 中央控制区 (id 2) | 蓝方高地 (id 1)] ordering.
 */
export function evaluateControlZoneCards(
  snapshot: MatchSnapshot | null | undefined,
  elapsedSeconds = 0,
  language: LanguagePreference = 'zh-CN',
): ControlZoneCardState[] {
  if (!snapshot || !snapshot.controlZones || snapshot.controlZones.length === 0) {
    return [];
  }
  const t = createLanguageTranslator(language);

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
    const teamName = team === 'red' ? t('web.team.red') : t('web.team.blue');
    const statusText = owner
      ? t('web.zone3v3.capturedBy', teamName)
      : contested
        ? t('web.zone3v3.contested')
        : team
          ? t('web.zone3v3.capturingBy', teamName)
          : t('web.zone3v3.neutral');
    const progressSeconds = clamp(Math.max(red, blue), 0, 5);
    const timeText =
      contested && owner ? t('web.zone3v3.contested') : `${progressSeconds.toFixed(1)}/5`;

    cards.push({
      id: spec.id,
      title: t(spec.titleKey),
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
