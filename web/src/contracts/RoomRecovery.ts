/** A transient disruption keeps the HUD interactive; a confirmed loss blocks play until a verified snapshot arrives. */
export interface RoomConnectionNotice {
  reason: 'signal' | 'link' | 'host' | 'conflict' | 'replaced' | 'kicked' | 'closed';
  blocking: boolean;
}
