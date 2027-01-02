import type { ArenaId } from '@/contracts';
import type { MatchTickMsg } from '@/net/ProtoCodec';
import {
  CUSTOM_OVERRIDE_ALL,
  getCustomOverrideMask,
  type RefereeEngine2027,
} from '../referee/RefereeEngine2027';

/** Keep reset generations monotonic across room handovers and arena replacement. */
export function arenaResetSequence(
  previous: number, hasStarted: boolean, previousArenaId: ArenaId, nextArenaId: ArenaId, minimum?: number,
): number {
  if (minimum !== undefined && Number.isSafeInteger(minimum)) return Math.max(previous, minimum);
  return hasStarted && (previousArenaId !== nextArenaId || previous > 0) ? previous + 1 : previous;
}

/** In practice, chassis and weapon priorities affect limits that must be set before exact tick hydration. */
function applyPriorities(referee: RefereeEngine2027, tick: MatchTickMsg): void {
  if (!Array.isArray(tick.robots) || !referee.isPractice) return;
  for (const tr of tick.robots) {
    const id = tr?.robotId ?? 0;
    const tickFullOverride =
      tr?.customOverrideMask !== undefined
        ? (tr.customOverrideMask & CUSTOM_OVERRIDE_ALL) === CUSTOM_OVERRIDE_ALL
        : Boolean(tr?.customOverride);
    if (id <= 0 || tickFullOverride || (tr.chassis === undefined && tr.weapon === undefined)) continue;
    const current = referee.getRobotInternal(id);
    if (!current || getCustomOverrideMask(current) === CUSTOM_OVERRIDE_ALL) continue;
    const chassis = tr.chassis === undefined ? current.chassisPriority : tr.chassis === 1 ? 'power' : 'health';
    const weapon = tr.weapon === undefined ? current.weaponPriority : tr.weapon === 1 ? 'burst' : 'cooling';
    if (chassis !== current.chassisPriority || weapon !== current.weaponPriority) {
      referee.setPerformance(id, chassis, weapon);
    }
  }
}

/** State received from the host. The guard is evaluated at each use, even after a suspended tab wakes. */
export class SessionAuthority {
  private tick: MatchTickMsg | null = null;
  private suspended = false;
  private guard?: () => boolean;
  private sequence = 0;

  get currentTick() { return this.tick; }
  get blocked(): boolean { return this.suspended || this.guard?.() === true; }

  setGuard(blocked?: () => boolean): void { this.guard = blocked; }

  setSuspended(value: boolean): boolean {
    if (value === this.suspended) return false;
    this.suspended = value;
    return true;
  }

  resetSequence(referee: RefereeEngine2027): number {
    return Math.max(this.sequence, referee.getSnapshot().resetSequence);
  }

  syncSequence(referee: RefereeEngine2027, minimum: number): void {
    if (!Number.isSafeInteger(minimum) || minimum < 0) return;
    this.acceptReset(referee, minimum);
  }

  acceptReset(referee: RefereeEngine2027, minimum: number): void {
    if (Number.isSafeInteger(minimum)) this.sequence = Math.max(this.sequence, minimum);
    referee.setResetSequence(this.sequence);
  }

  enterArena(sequence: number): void {
    this.sequence = sequence;
    this.tick = null;
  }

  clearTick(): void {
    this.tick = null;
  }

  hydrate(referee: RefereeEngine2027, tick: MatchTickMsg | null, localOnlineId: number): void {
    const previous = this.tick;
    this.tick = tick;
    if (!tick) {
      referee.clearRuneCorrection();
      return;
    }
    applyPriorities(referee, tick);
    referee.hydrateFromMatchTick(tick, {
      preserveOnlineRobotId: localOnlineId || undefined,
      smoothRune: Boolean(previous?.rune && previous.resetSequence === tick.resetSequence),
    });
    if (typeof tick.resetSequence === 'number' && Number.isSafeInteger(tick.resetSequence)) {
      this.sequence = Math.max(this.sequence, tick.resetSequence);
    }
  }

  robot(id: number) {
    return this.tick?.robots?.find(entry => entry.robotId === id);
  }

  /** Update the cached overlay as well as the referee when a newer room roster changes presence. */
  updatePresence(id: number, online: boolean, participated: boolean): void {
    const entry = this.robot(id);
    if (!entry) return;
    entry.online = online;
    entry.hasEverJoined = participated;
    entry.disabled = !online || (entry.hp ?? 0) <= 0 || !!entry.redCardEjected;
  }
}
