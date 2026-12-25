import type { ArenaId, MatchSnapshot } from '@/contracts';

export interface AnchorPos {
  left: number;
  top: number;
}

export type FortressState = 'occupied' | 'neutral' | 'contested';

export interface ArenaPrimaryMetric {
  value: number;
  max: number;
  text: string;
}

export function getStandbyStandardClockText(arenaId: ArenaId): string {
  switch (arenaId) {
    case 'rmuc2027_7v7':
      return '07:00';
    case 'rmul2027_3v3':
      return '05:00';
    case 'rmul2027_1v1':
      return '03:00';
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

export function computeAnchoredPos(rect: DOMRect, popupWidth: number): AnchorPos {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const cx = rect.left + rect.width * 0.5;
  const left = Math.max(10, Math.min(vw - popupWidth - 10, cx - popupWidth * 0.5));
  const top = Math.max(48, rect.bottom + 6);
  return { left, top };
}
