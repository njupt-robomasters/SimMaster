import type { ProjectileAmmoType } from '@/sim/combat/ballisticKinematics';
import type { HitReportMsg } from '../ProtoCodec';

const WINDOW = 2048;

interface Admission {
  owner: string;
  ammo: ProjectileAmmoType;
  notifiedTarget?: number;
  settled: boolean;
}

interface PendingHit {
  owner: string;
  report: HitReportMsg;
}

function insert<T>(entries: Map<string, T>, key: string, value: T): void {
  if (entries.size >= WINDOW) entries.delete(entries.keys().next().value!);
  entries.set(key, value);
}

/** Unordered Ch2. A denial consumes a shot ID, while a premature report consumes no permission. */
export class CombatLedger {
  private readonly shots = new Map<string, Admission | null>();
  private readonly pending = new Map<string, Partial<Record<ProjectileAmmoType, PendingHit>>>();
  private readonly resting = new Map<string, true>();

  clear(): void {
    this.shots.clear();
    this.pending.clear();
    this.resting.clear();
  }

  hasShot(key: string): boolean { return this.shots.has(key); }
  owner(key: string): string | undefined { return this.shots.get(key)?.owner; }

  deny(key: string): void {
    this.pending.delete(key);
    insert(this.shots, key, null);
  }

  admit(key: string, owner: string, ammo: ProjectileAmmoType): HitReportMsg | undefined {
    const pending = this.pending.get(key)?.[ammo];
    this.pending.delete(key);
    insert(this.shots, key, { owner, ammo, settled: false });
    return pending?.owner === owner ? pending.report : undefined;
  }

  /** A guest mirror may notify its local MCU immediately, without claiming settlement. */
  localDecision(key: string, predicted: boolean): boolean | 'notify' {
    const shot = this.shots.get(key);
    if (!shot || shot.settled || shot.notifiedTarget !== undefined) return false;
    return predicted ? 'notify' : true;
  }

  recordLocal(key: string, targetId: number, predicted: boolean): string | undefined {
    const shot = this.shots.get(key);
    if (!shot || shot.settled || shot.notifiedTarget !== undefined) return;
    shot.notifiedTarget = targetId;
    shot.settled = !predicted;
    return shot.owner;
  }

  receive(key: string, owner: string, ammo: ProjectileAmmoType, report: HitReportMsg) {
    const shot = this.shots.get(key);
    if (shot === undefined) {
      const pair = this.pending.get(key);
      if (pair) pair[ammo] ??= { owner, report };
      else insert(this.pending, key, { [ammo]: { owner, report } });
      return;
    }
    if (!shot || shot.settled || shot.owner !== owner || shot.ammo !== ammo) return;
    shot.settled = true;
    return { alreadyNotified: shot.notifiedTarget !== undefined && shot.notifiedTarget === report.victimId };
  }

  hasRested(key: string): boolean { return this.resting.has(key); }
  rest(key: string): void { insert(this.resting, key, true); }
}
