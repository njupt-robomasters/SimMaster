import type { ArenaId, MatchSnapshot, MatchTerritorySnapshot } from '@/contracts';
import { createLanguageTranslator, resolveLanguagePreference, type LanguagePreference } from '@/i18n';
import { fortressStatus } from '../utils/minimapMath';

export interface AnchorPos {
  left: number;
  top: number;
}

export const ROBOT_MENU_WIDTH = 276;

export type FortressState = 'occupied' | 'neutral' | 'contested';

export interface ArenaPrimaryMetric {
  value: number;
  max: number;
  text: string;
}

export type OutpostRingMode =
  | 'full'
  | 'capturing'
  | 'contested'
  | 'temporary'
  | 'consolidating';

export interface OutpostRingState {
  mode: OutpostRingMode;
  progress: number;
  activeTeam: 'red' | 'blue';
  trackTeam: 'red' | 'blue';
  activeColor: string;
  trackColor: string;
  glyph: 'A' | '临' | 'T';
  contested: boolean;
  ariaStatus: string;
}

const OUTPOST_CAPTURE_SECONDS = 5;

function teamRingColor(team: 'red' | 'blue', vivid = false): string {
  if (team === 'red') return vivid ? '#FF4053' : '#E63946';
  return vivid ? '#38B6FF' : '#18A6E8';
}

/**
 * Resolves the 2027 Outpost 5-second capture / full-control progress ring state
 * from authoritative `MatchTerritorySnapshot` telemetry.
 */
export function resolveOutpostRingState(
  team: 'red' | 'blue',
  territory?: MatchTerritorySnapshot,
  language: LanguagePreference = 'zh-CN',
): OutpostRingState {
  const t = createLanguageTranslator(language);
  const isEn = resolveLanguagePreference(language) === 'en-US';
  const teamLabel = (side: 'red' | 'blue') => (side === 'red' ? t('web.team.red') : t('web.team.blue'));
  const tempGlyph: '临' | 'T' = isEn ? 'T' : '临';
  const fullOwner: 'red' | 'blue' = territory?.fullOwner ?? team;
  const temporaryOwner: 'red' | 'blue' | null =
    territory && territory.temporaryOwner !== 'none' ? territory.temporaryOwner : null;
  const contested = Boolean(territory?.redActive && territory?.blueActive);
  const captureSec = Math.max(
    0,
    Math.min(OUTPOST_CAPTURE_SECONDS, territory?.captureProgressSeconds ?? 0),
  );
  const fullControlSec = Math.max(
    0,
    Math.min(OUTPOST_CAPTURE_SECONDS, territory?.fullControlProgressSeconds ?? 0),
  );

  if (temporaryOwner !== null) {
    if (fullControlSec > 0) {
      const recoveringTeam: 'red' | 'blue' = temporaryOwner === 'red' ? 'blue' : 'red';
      // Drain temporary control bar from 1 -> 0 in the temporary owner's ORIGINAL color
      // rather than swapping to the opponent's color mid-retreat.
      const remainingProgress = Math.max(0, 1 - fullControlSec / OUTPOST_CAPTURE_SECONDS);
      return {
        mode: 'consolidating',
        progress: remainingProgress,
        activeTeam: temporaryOwner,
        trackTeam: recoveringTeam,
        activeColor: teamRingColor(temporaryOwner, true),
        trackColor: teamRingColor(recoveringTeam, false),
        glyph: tempGlyph,
        contested,
        ariaStatus: t('web.outpostRing.tempRetreating', teamLabel(temporaryOwner), Math.round(remainingProgress * 100)),
      };
    }

    return {
      mode: 'temporary',
      progress: 1,
      activeTeam: temporaryOwner,
      trackTeam: fullOwner,
      activeColor: teamRingColor(temporaryOwner, true),
      trackColor: teamRingColor(fullOwner, false),
      glyph: tempGlyph,
      contested,
      ariaStatus: t('web.outpostRing.tempControl', teamLabel(temporaryOwner)),
    };
  }

  if (captureSec > 0) {
    const capturingTeam: 'red' | 'blue' = fullOwner === 'red' ? 'blue' : 'red';
    const progress = captureSec / OUTPOST_CAPTURE_SECONDS;
    return {
      mode: contested ? 'contested' : 'capturing',
      progress,
      activeTeam: capturingTeam,
      trackTeam: fullOwner,
      activeColor: teamRingColor(capturingTeam, true),
      trackColor: teamRingColor(fullOwner, false),
      glyph: 'A',
      contested,
      ariaStatus: contested
        ? t('web.outpostRing.contestedPct', Math.round(progress * 100))
        : t('web.outpostRing.capturingPct', teamLabel(capturingTeam), Math.round(progress * 100)),
    };
  }

  return {
    mode: 'full',
    progress: 1,
    activeTeam: fullOwner,
    trackTeam: fullOwner,
    activeColor: teamRingColor(fullOwner, false),
    trackColor: teamRingColor(fullOwner, false),
    glyph: 'A',
    contested: false,
    ariaStatus: t('web.outpostRing.fullControl', teamLabel(fullOwner)),
  };
}

export function getStandbyStandardClockText(arenaId: ArenaId): string {
  switch (arenaId) {
    case 'rmuc2027_7v7':
      return '07:00';
    case 'rmul2027_3v3':
      return '05:00';
    case 'rmul2027_1v1':
      return '02:00';
    case 'lab_flat':
      return 'FREE';
  }
}

export function formatArenaPrimaryMetric(
  snapshot: MatchSnapshot,
  team: 'red' | 'blue',
): ArenaPrimaryMetric {
  const arenaId: ArenaId = snapshot.arenaId;
  if (arenaId === 'rmul2027_1v1') {
    const unit = snapshot.robots.find((r) => r.team === team && r.robotId % 100 === 3);
    const max = Math.max(1, unit?.maxHp ?? 200);
    const value = Math.max(0, Math.min(max, unit?.hp ?? 0));
    return { value, max, text: unit ? String(value) : '—' };
  }
  if (arenaId === 'rmul2027_3v3') {
    const val = team === 'red' ? snapshot.redControl : snapshot.blueControl;
    return { value: Math.max(0, Math.min(600, val)), max: 600, text: String(val) };
  }
  const rawVal = team === 'red' ? snapshot.redBaseHp : snapshot.blueBaseHp;
  const val = arenaId === 'lab_flat' && rawVal <= 0 ? 10000 : rawVal;
  return { value: Math.max(0, Math.min(10000, val)), max: 10000, text: String(val) };
}

export function resolveFortressState(
  snapshot: MatchSnapshot,
  team: 'red' | 'blue',
): FortressState {
  const fortress = fortressStatus(snapshot, team);
  if (fortress.progress > 0) return 'contested';
  return fortress.defended ? 'occupied' : 'neutral';
}

export function computeAnchoredPos(
  rect: DOMRect,
  popupWidth: number,
  popupHeight = 140,
): AnchorPos {
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 720;
  const cx = rect.left + rect.width * 0.5;
  const left = Math.max(10, Math.min(vw - popupWidth - 10, cx - popupWidth * 0.5));
  const effectiveHeight = Math.min(popupHeight, Math.max(120, vh - 120));
  const maxTop = Math.max(48, vh - effectiveHeight - 44);
  const top = Math.max(48, Math.min(maxTop, rect.bottom + 6));
  return { left, top };
}

/** At 800px the 209px right dock needs ~12px clearance from the wider (584px) plaque. */
export function playerMaskScale(viewportWidth: number): number {
  return Math.min(1, Math.max(0.5, viewportWidth / 1280));
}
