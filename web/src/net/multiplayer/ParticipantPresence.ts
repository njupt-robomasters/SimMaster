import { SIGNAL_OFFLINE_MS } from '../netConstants';
import type { RoomMemberView } from '@/contracts';
import type { MultiplayerSnapshot } from './roomShareAndDirectory';

type Seat = Pick<RoomMemberView, 'uid' | 'displayName' | 'robotId' | 'profileId' | 'joinSeq'>;
type HostRoster = Pick<MultiplayerSnapshot, 'roomCode' | 'epoch' | 'hostUid' | 'members' | 'connectionNotice'>;

export interface ParticipantNotice extends Seat {
  type: 'participant_presence';
  kind: 'lost' | 'restored';
  roomCode: string;
  authorityEpoch: number;
  serial: number;
}

interface Interruption {
  seat: Seat;
  time: number | null;
  reported: boolean;
  restored: boolean;
}

/** Only the confirmed host observes departures. */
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
    const { uid, displayName, robotId, profileId, joinSeq } = member;
    if (!uid || !member.isVerifiedIdentity || !member.isOnline ||
        member.role !== 0 || robotId <= 0) return;
    const pending = this.interruptions.get(uid);
    if (pending) {
      pending.restored = false;
      return;
    }
    this.interruptions.set(uid, {
      seat: { uid, displayName, robotId, profileId, joinSeq },
      time, reported: false, restored: false,
    });
  }

  cancel(uid: string): void { this.interruptions.delete(uid); }

  verified(member: RoomMemberView): void {
    if (!member.isVerifiedIdentity || !member.isOnline) return;
    const pending = this.interruptions.get(member.uid);
    if (!pending) return;
    if (!pending.reported || member.role !== 0 || member.robotId !== pending.seat.robotId) {
      this.cancel(member.uid);
      return;
    }
    pending.seat.displayName = member.displayName;
    pending.restored = true;
  }

  flush(time: number, room: HostRoster, emit: (event: ParticipantNotice) => void): void {
    if (!this.interruptions.size || !room.roomCode) return;
    // With neither signaling nor a live peer, this host may itself be isolated.
    // A successor clears these pending reports. Otherwise observe a fresh grace period on recovery.
    if (room.connectionNotice?.reason === 'signal' && !room.members.some(m => m.uid !== room.hostUid && m.isOnline)) {
      for (const pending of this.interruptions.values()) if (!pending.reported) pending.time = null;
      return;
    }
    for (const [uid, pending] of this.interruptions) {
      pending.time ??= time;
      const age = time - pending.time;
      if (age < SIGNAL_OFFLINE_MS / 3 || (pending.reported && !pending.restored)) continue;
      if (pending.restored) this.cancel(uid);
      else pending.reported = true;
      emit({
        ...pending.seat, type: 'participant_presence', roomCode: room.roomCode, authorityEpoch: room.epoch,
        kind: pending.restored ? 'restored' : 'lost', serial: ++this.serial,
      });
    }
  }

  /** Ch3 is reliable and ordered. Its serial is scoped to the current room authority. */
  accept(event: ParticipantNotice, roomCode: string | null, epoch: number): boolean {
    if (!roomCode || event.roomCode !== roomCode || event.authorityEpoch !== epoch ||
        !Number.isSafeInteger(event.serial) || event.serial <= (epoch === this.epoch ? this.received : 0) ||
        !Number.isSafeInteger(event.robotId) || event.robotId <= 0 ||
        !event.uid || typeof event.uid !== 'string' ||
        typeof event.displayName !== 'string' || typeof event.profileId !== 'string' ||
        (event.kind !== 'lost' && event.kind !== 'restored')) return false;
    this.epoch = epoch;
    this.received = event.serial;
    return true;
  }
}
