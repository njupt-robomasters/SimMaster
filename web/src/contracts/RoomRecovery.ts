/** A transient disruption keeps the HUD interactive; a confirmed loss blocks play until a verified snapshot arrives. */
export interface RoomConnectionNotice {
  reason: 'signal' | 'host' | 'handover' | 'replaced' | 'kicked' | 'closed';
  blocking: boolean;
}
