import type { ProjectileInstance } from '@/sim/combat/BallisticsEngine';
import { encodeEnvelope, type RestingShotsMsg } from '../ProtoCodec';

export const MAX_RESTING_CONTACTS = 64;
export const MAX_RESTING_WIRE_BYTES = 1100;

/** Count is an inbound abuse limit. The sender must also fit the entire Proto3 envelope. */
export function* encodeRestingShotBatches(batch: RestingShotsMsg): Generator<Uint8Array> {
  const contacts = batch.contacts ?? [];
  let start = 0;
  let limit = MAX_RESTING_CONTACTS;
  while (start < contacts.length) {
    const count = Math.min(limit, contacts.length - start);
    const bytes = encodeEnvelope({ restingShots: { ...batch, contacts: contacts.slice(start, start + count) } });
    if (bytes.byteLength > MAX_RESTING_WIRE_BYTES) {
      if (count === 1) throw new RangeError('Single RestingShot exceeds envelope limit');
      // Learn a chunk size from this actual batch. Recheck each chunk as varint widths can change.
      limit = Math.max(1, Math.floor(count * MAX_RESTING_WIRE_BYTES / bytes.byteLength));
      continue;
    }
    yield bytes;
    start += count;
  }
}

interface TrackedShot {
  wireId: number;
  local: boolean;
  shot: ProjectileInstance;
}

/** Keep live shot identities until simulation expiry, even across seat handovers or dedup window wrap. */
export class RoomProjectiles {
  private readonly byId = new Map<number, TrackedShot>();
  private readonly byWire = new Map<string, ProjectileInstance>();
  private readonly unsent = new Set<TrackedShot>();

  track(shot: ProjectileInstance, wireId: number, local: boolean): void {
    const entry = { shot, wireId, local };
    this.byId.set(shot.id, entry);
    this.byWire.set(`${shot.shooterId}:${wireId}`, shot);
    if (local) this.unsent.add(entry);
  }

  get(id: number): TrackedShot | undefined {
    return this.byId.get(id);
  }

  findByWire(key: string): ProjectileInstance | undefined {
    const shot = this.byWire.get(key);
    return shot?.isExpired ? undefined : shot;
  }

  pendingResting(): TrackedShot[] {
    // Prune on the low-rate floor sync, not on each contact or 1 ms step.
    for (const [id, entry] of this.byId) {
      const { shot, wireId } = entry;
      if (!shot.isExpired) continue;
      this.byId.delete(id);
      this.unsent.delete(entry);
      const key = `${shot.shooterId}:${wireId}`;
      if (this.byWire.get(key) === shot) this.byWire.delete(key);
    }
    const pending: TrackedShot[] = [];
    for (const entry of this.unsent) if (entry.shot.isResting) pending.push(entry);
    return pending;
  }

  markSent(entry: TrackedShot): void {
    this.unsent.delete(entry);
  }

  clear(): void {
    this.byId.clear();
    this.byWire.clear();
    this.unsent.clear();
  }
}
