import type { RoomMemberView } from '@/contracts';

export interface BatchMemberSelectorOptions {
  selfPeerId?: string | null;
  actingHostPeerId?: string | null;
}

export interface SortRoomMembersOptions {
  actingHostPeerId?: string | null;
}

export interface PartitionedRoomMembers {
  players: RoomMemberView[];
  spectators: RoomMemberView[];
  ordered: RoomMemberView[];
}

/**
 * True when a member is not occupying a combat robot seat (either spectator role or unassigned robotId <= 0).
 * Aligns 1:1 with `formatSeatBadge(robotId, role)` so UI badges, counts, sorting, and batch actions agree.
 */
export function isRoomMemberSpectator(member: Pick<RoomMemberView, 'role' | 'robotId'>): boolean {
  return member.role !== 0 || member.robotId <= 0;
}

/**
 * Formats a room member's player UID as a 12-digit grouped numeric string (`XXXX-XXXX-XXXX`).
 * Accepts already-grouped `1234-5678-9012`, bare 12-digit `123456789012`, or falls back cleanly
 * to `publicPlayerId` / `peerId` when non-numeric.
 */
export function formatMemberDisplayUid(
  member: Pick<RoomMemberView, 'publicPlayerId' | 'peerId'>,
): string {
  const raw = (member.publicPlayerId || '').trim();
  if (/^\d{4}-\d{4}-\d{4}$/.test(raw)) return raw;
  const compactDigits = raw.replace(/[\s-]/g, '');
  if (/^\d{12}$/.test(compactDigits)) {
    return `${compactDigits.slice(0, 4)}-${compactDigits.slice(4, 8)}-${compactDigits.slice(8, 12)}`;
  }
  if (raw.length > 0) return raw;
  return member.peerId;
}

/** RoomMeta also flags an acting host as owner because it carries the room authority. */
export function isTemporaryRoomHost(member: RoomMemberView, actingHostPeerId?: string | null): boolean {
  return Boolean((member.isActingHost || member.peerId === actingHostPeerId) &&
    (member.isOriginalOwner === false || !member.isOwner));
}

export function isProtectedRoomAuthority(
  member: RoomMemberView,
  options?: Pick<BatchMemberSelectorOptions, 'actingHostPeerId'>,
): boolean {
  return Boolean(
    member.isOwner ||
      member.isOriginalOwner ||
      member.isActingHost ||
      (options?.actingHostPeerId && member.peerId === options.actingHostPeerId),
  );
}

function getSeatedTeamRank(robotId: number): number {
  return robotId >= 100 ? 1 : 0; // 0 = Red, 1 = Blue
}

function getSeatedUnitNumber(robotId: number): number {
  return robotId >= 100 ? robotId - 100 : robotId;
}

function getSpectatorAuthorityRank(
  member: RoomMemberView,
  actingHostPeerId?: string | null,
): number {
  if (member.isOwner) return 0;
  if (member.isActingHost || (actingHostPeerId != null && member.peerId === actingHostPeerId)) return 1;
  if (member.isAdmin) return 2;
  return 3;
}

function compareDeterministicMemberTie(a: RoomMemberView, b: RoomMemberView): number {
  return a.displayName.localeCompare(b.displayName) || a.peerId.localeCompare(b.peerId);
}

/**
 * Deterministically sorts all room members:
 * 1. Seated robots first: Red team before Blue team, strictly by Robot ID ascending.
 *    Host & Admin seated in robots stay in their Red/Blue robot slots (never pulled to top).
 * 2. Spectators after seated robots: Host first (if spectator), then Acting Host, then Admin spectators,
 *    then regular spectators (each tier sorted deterministically by displayName, then peerId).
 */
export function sortRoomMembers(
  members: readonly RoomMemberView[],
  options?: SortRoomMembersOptions,
): RoomMemberView[] {
  const actingHostPeerId = options?.actingHostPeerId ?? null;
  return [...members].sort((a, b) => {
    const aSpec = isRoomMemberSpectator(a);
    const bSpec = isRoomMemberSpectator(b);
    if (aSpec !== bSpec) return aSpec ? 1 : -1;

    if (!aSpec) {
      const teamDiff = getSeatedTeamRank(a.robotId) - getSeatedTeamRank(b.robotId);
      if (teamDiff !== 0) return teamDiff;
      const unitDiff = getSeatedUnitNumber(a.robotId) - getSeatedUnitNumber(b.robotId);
      if (unitDiff !== 0) return unitDiff;
      return compareDeterministicMemberTie(a, b);
    }

    const authDiff =
      getSpectatorAuthorityRank(a, actingHostPeerId) -
      getSpectatorAuthorityRank(b, actingHostPeerId);
    if (authDiff !== 0) return authDiff;
    return compareDeterministicMemberTie(a, b);
  });
}

/**
 * Partitions and sorts room members into `players` (参赛) and `spectators` (观众),
 * plus the combined `ordered` array matching `sortRoomMembers`.
 */
export function partitionAndSortRoomMembers(
  members: readonly RoomMemberView[],
  options?: SortRoomMembersOptions,
): PartitionedRoomMembers {
  const ordered = sortRoomMembers(members, options);
  const players: RoomMemberView[] = [];
  const spectators: RoomMemberView[] = [];
  for (const m of ordered) {
    if (isRoomMemberSpectator(m)) spectators.push(m);
    else players.push(m);
  }
  return { players, spectators, ordered };
}

/**
 * Selects peer IDs of all non-host admins eligible for batch admin revocation (`撤销全部管理`).
 * Strictly protects Host, Original Owner, Acting Host, and self.
 */
export function selectRevocableAdminPeerIds(
  members: readonly RoomMemberView[],
  options?: BatchMemberSelectorOptions,
): string[] {
  return members
    .filter(
      (m) =>
        m.isAdmin &&
        !isProtectedRoomAuthority(m, options) &&
        m.peerId !== options?.selfPeerId,
    )
    .map((m) => m.peerId);
}

/**
 * Selects peer IDs of ONLY regular (non-host, non-admin) spectators (`移除普通观众`).
 * Strictly protects Host, Original Owner, Acting Host, Admins (even when spectating), self, and seated players.
 */
export function selectRemovableRegularSpectatorPeerIds(
  members: readonly RoomMemberView[],
  options?: BatchMemberSelectorOptions,
): string[] {
  return members
    .filter(
      (m) =>
        !isProtectedRoomAuthority(m, options) &&
        !m.isAdmin &&
        isRoomMemberSpectator(m) &&
        m.peerId !== options?.selfPeerId,
    )
    .map((m) => m.peerId);
}

/**
 * Selects peer IDs of ALL regular (non-host, non-admin) members (`移除普通成员`), both seated and spectating.
 * Strictly protects Host, Original Owner, Acting Host, Admins (whether seated OR spectating), and self.
 */
export function selectRemovableRegularMemberPeerIds(
  members: readonly RoomMemberView[],
  options?: BatchMemberSelectorOptions,
): string[] {
  return members
    .filter(
      (m) =>
        !isProtectedRoomAuthority(m, options) &&
        !m.isAdmin &&
        m.peerId !== options?.selfPeerId,
    )
    .map((m) => m.peerId);
}
