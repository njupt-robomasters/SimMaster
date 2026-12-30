import type { RoomMemberView } from '@/contracts';

type Seat = Pick<RoomMemberView, 'publicPlayerId' | 'displayName' | 'robotId' | 'profileId' | 'joinSeq'>;

export interface ParticipantNotice extends Seat {
  type: 'participant_presence';
  kind: 'lost' | 'restored';
  roomId: string;
  authorityEpoch: number;
  serial: number;
}

interface Interruption {
  seat: Seat;
  time: number;
  reported: boolean;
  restored: boolean;
}

/** Only the confirmed host observes departures. Other peers may have a partial mesh. */
export class ParticipantPresence {
  private readonly interruptions = new Map<string, Interruption>();
  private serial = 0;
  private received = 0;
  private epoch = -1;

  clear(): void {
    this.interruptions.clear();
    this.serial = this.received = 0;
    this.epoch = -1;
  }

  interrupt(member: RoomMemberView, time: number): void {
    const { publicPlayerId, displayName, robotId, profileId, joinSeq } = member;
    if (!publicPlayerId || !member.isVerifiedIdentity || !member.isOnline ||
        member.role !== 0 || robotId <= 0) return;
    const pending = this.interruptions.get(publicPlayerId);
    if (pending) {
      pending.restored = false;
      return;
    }
    this.interruptions.set(publicPlayerId, {
      seat: { publicPlayerId, displayName, robotId, profileId, joinSeq },
      time, reported: false, restored: false,
    });
  }

  cancel(uid: string): void { this.interruptions.delete(uid); }

  verified(member: RoomMemberView): void {
    if (!member.isVerifiedIdentity || !member.isOnline) return;
    const pending = this.interruptions.get(member.publicPlayerId);
    if (!pending) return;
    if (!pending.reported || member.role !== 0 || member.robotId !== pending.seat.robotId) {
      this.cancel(member.publicPlayerId);
      return;
    }
    pending.seat.displayName = member.displayName;
    pending.restored = true;
  }

  flush(time: number, roomId: string, authorityEpoch: number, emit: (event: ParticipantNotice) => void): void {
    for (const [uid, pending] of this.interruptions) {
      const age = time - pending.time;
      if (age > 24 * 3600_000) {
        this.cancel(uid);
        continue;
      }
      if (age < 2000 || (pending.reported && !pending.restored)) continue;
      if (pending.restored) this.cancel(uid);
      else pending.reported = true;
      emit({
        ...pending.seat, type: 'participant_presence', roomId, authorityEpoch,
        kind: pending.restored ? 'restored' : 'lost', serial: ++this.serial,
      });
    }
  }

  /** Ch3 is reliable and ordered. Its serial is scoped to the current room authority. */
  accept(event: ParticipantNotice, roomId: string | null, epoch: number): boolean {
    if (!roomId || event.roomId !== roomId || event.authorityEpoch !== epoch ||
        !Number.isSafeInteger(event.serial) || event.serial <= (epoch === this.epoch ? this.received : 0) ||
        !Number.isSafeInteger(event.robotId) || event.robotId <= 0 ||
        !event.publicPlayerId || typeof event.publicPlayerId !== 'string' ||
        typeof event.displayName !== 'string' || typeof event.profileId !== 'string' ||
        (event.kind !== 'lost' && event.kind !== 'restored')) return false;
    this.epoch = epoch;
    this.received = event.serial;
    return true;
  }
}
