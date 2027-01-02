import type { RoomMemberView } from '@/contracts';

export function formatMemberDisplayUid({ uid }: Pick<RoomMemberView, 'uid'>): string {
  const digits = uid.replace(/[\s-]/g, '');
  return /^\d{12}$/.test(digits) ? digits.replace(/(\d{4})(\d{4})(\d{4})/, '$1-$2-$3') : '';
}
