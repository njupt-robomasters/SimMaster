import type { ArenaId, MatchSnapshot, MatchTerritorySnapshot } from '@/contracts';

export interface AnchorPos {
  left: number;
  top: number;
  scale?: number;
}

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
  glyph: 'A' | '临';
  contested: boolean;
  ariaStatus: string;
}

const OUTPOST_CAPTURE_SECONDS = 5;

function teamRingColor(team: 'red' | 'blue', vivid = false): string {
  if (team === 'red') return vivid ? '#FF4053' : '#E63946';
  return vivid ? '#38B6FF' : '#18A6E8';
}

function teamLabelZh(team: 'red' | 'blue'): string {
  return team === 'red' ? '红方' : '蓝方';
}

/**
 * Resolves the 2027 Outpost 5-second capture / full-control progress ring state
 * from authoritative `MatchTerritorySnapshot` telemetry.
 */
export function resolveOutpostRingState(
  team: 'red' | 'blue',
  territory?: MatchTerritorySnapshot,
): OutpostRingState {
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
        glyph: '临',
        contested,
        ariaStatus: `${teamLabelZh(temporaryOwner)}临时控制回退 ${Math.round(remainingProgress * 100)}%`,
      };
    }

    return {
      mode: 'temporary',
      progress: 1,
      activeTeam: temporaryOwner,
      trackTeam: fullOwner,
      activeColor: teamRingColor(temporaryOwner, true),
      trackColor: teamRingColor(fullOwner, false),
      glyph: '临',
      contested,
      ariaStatus: `${teamLabelZh(temporaryOwner)}临时控制`,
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
        ? `争夺中 ${Math.round(progress * 100)}%`
        : `${teamLabelZh(capturingTeam)}占领中 ${Math.round(progress * 100)}%`,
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
    ariaStatus: `${teamLabelZh(fullOwner)}完全控制`,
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
  // RefereeTerritoryKind.Base = 1 tracks Base/Fortress sector state (Outpost = 0).
  const territory = snapshot.territories.find((x) => x.team === team && x.kind === 1);
  if (!territory) return 'neutral';
  if (territory.temporaryOwner !== 'none' || territory.captureProgressSeconds > 0.1) {
    return 'contested';
  }
  return territory.fullOwner === team ? 'occupied' : 'neutral';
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

export function placeBesidePlayerMask(pos: AnchorPos, team: 'red' | 'blue', viewportWidth: number): AnchorPos {
  const margin = 10;
  const gap = 12;
  const edge = (viewportWidth - 584 * playerMaskScale(viewportWidth)) / 2 - gap;
  const scale = Math.min(1, Math.max(0.5, (edge - margin) / 276));
  const popupWidth = 276 * scale;
  const left = team === 'red'
    ? Math.max(margin, Math.min(pos.left, edge - popupWidth))
    : Math.min(viewportWidth - popupWidth - margin, Math.max(pos.left, viewportWidth - edge));
  return scale === 1 ? { left, top: pos.top } : { left, top: pos.top, scale };
}
