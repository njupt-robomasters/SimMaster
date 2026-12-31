import type { RoomMemberView } from '@/contracts';

interface RoomUids {
  selfUid: string;
  hostUid: string | null;
  ownerUid: string | null;
}

export function isRoomMemberSpectator(member: Pick<RoomMemberView, 'role' | 'robotId'>): boolean {
  return member.role !== 0 || member.robotId <= 0;
}

export function formatMemberDisplayUid({ uid }: Pick<RoomMemberView, 'uid'>): string {
  const digits = uid.replace(/[\s-]/g, '');
  return /^\d{12}$/.test(digits) ? digits.replace(/(\d{4})(\d{4})(\d{4})/, '$1-$2-$3') : '';
}

// Seated drivers stay in robot order. Authority only changes the spectator order.
export function sortRoomMembers(
  members: readonly RoomMemberView[], { hostUid }: Pick<RoomUids, 'hostUid'>,
): RoomMemberView[] {
  const rank = (m: RoomMemberView) => m.uid === hostUid ? 0 : m.isAdmin ? 1 : 2;
  return [...members].sort((a, b) => {
    const spectator = isRoomMemberSpectator(a);
    if (spectator !== isRoomMemberSpectator(b)) return spectator ? 1 : -1;
    const order = spectator ? rank(a) - rank(b) : a.robotId - b.robotId;
    return order || a.displayName.localeCompare(b.displayName) || a.uid.localeCompare(b.uid);
  });
}

export function partitionAndSortRoomMembers(
  members: readonly RoomMemberView[], options: Pick<RoomUids, 'hostUid'>,
) {
  const ordered = sortRoomMembers(members, options);
  const players: RoomMemberView[] = [];
  const spectators: RoomMemberView[] = [];
  for (const m of ordered) (isRoomMemberSpectator(m) ? spectators : players).push(m);
  return { players, spectators, ordered };
}

export function selectRevocableAdminUids(members: readonly RoomMemberView[], { selfUid, hostUid }: RoomUids) {
  return members.filter(m => m.isAdmin && m.uid !== selfUid && m.uid !== hostUid).map(m => m.uid);
}

export function selectRemovableRegularUids(
  members: readonly RoomMemberView[], { selfUid, hostUid, ownerUid }: RoomUids, spectatorsOnly = false,
) {
  return members.filter(m => m.isVerifiedIdentity && !m.isAdmin && m.uid !== selfUid && m.uid !== hostUid && m.uid !== ownerUid &&
    (!spectatorsOnly || isRoomMemberSpectator(m))).map(m => m.uid);
}
