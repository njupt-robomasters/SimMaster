import type { RenderPropState } from '@/contracts';
import type { PropPoseStateMsg } from '@/net/ProtoCodec';
import { ArenaPropController, type ArenaPropCommand, type ArenaPropUiSnapshot } from '../ArenaPropController';
import { decodePropCommands } from '../props/propProtocol';
import type { SessionFrames } from './SessionFrames';
import type { SessionRoster } from './SessionRoster';

type PropEffect = ReturnType<ArenaPropController['applyCommand']>;
const ANIMATION_NOTIFY_PERIOD_SEC = 1 / 20;

/** Coordinates manual overrides with referee changes and throttles animation-only UI updates. */
export class SessionProps {
  readonly controller: ArenaPropController;
  private readonly listeners = new Set<(snapshot: ArenaPropUiSnapshot) => void>();
  private wasAnimating = false;
  private lastNotifySec = -1;

  constructor(
    rng: () => number,
    private readonly roster: Pick<SessionRoster, 'referee'>,
    private readonly frames: SessionFrames,
    private readonly snapshot: () => ArenaPropUiSnapshot,
  ) {
    this.controller = new ArenaPropController(rng);
  }

  resetMatch(): void {
    this.controller.matchReset();
    this.wasAnimating = false;
    this.lastNotifySec = -1;
  }

  subscribe(listener: (snapshot: ArenaPropUiSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  notify(): void {
    if (!this.listeners.size) return;
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  afterFrame(worldSec: number): void {
    const animating = this.controller.isAnimating();
    const due = this.lastNotifySec < 0 || worldSec - this.lastNotifySec >= ANIMATION_NOTIFY_PERIOD_SEC;
    if (animating ? due : this.wasAnimating) {
      this.lastNotifySec = worldSec;
      this.notify();
    }
    this.wasAnimating = animating;
  }

  private commit(effects: readonly PropEffect[]): boolean {
    let changed = false;
    for (const effect of effects) {
      const list = effect.refereeCommits?.length
        ? effect.refereeCommits
        : effect.refereeAction !== undefined && effect.refereeValue !== undefined
          ? [{ refereeAction: effect.refereeAction, refereeValue: effect.refereeValue }]
          : [];
      for (const { refereeAction, refereeValue } of list) {
        this.roster.referee.applyCommand(refereeAction, undefined, refereeValue);
        changed = true;
      }
    }
    return changed;
  }

  private applyRuneSideEffects(cmd: ArenaPropCommand): boolean {
    if (cmd.type === 'setEnergySpec') {
      this.roster.referee.setRuneDevice(cmd.team === 'blue' ? 1 : 0, cmd.isLarge ? 1 : 0, null, false, false);
      return true;
    }
    if (cmd.type === 'resetDevice' && cmd.device === 'energy') {
      this.roster.referee.setRuneDevice(cmd.team === 'blue' ? 1 : 0, null, null, false, true);
      return true;
    }
    if (cmd.type === 'resetAll') {
      this.roster.referee.setRuneDevice(0, null, null, false, true);
      this.roster.referee.setRuneDevice(1, null, null, false, true);
      return true;
    }
    return false;
  }

  private publish(changed: boolean): void {
    if (changed) this.frames.refreshMatch();
    this.frames.refreshRender();
  }

  private respond(changed: boolean): ArenaPropUiSnapshot {
    this.publish(changed);
    const current = this.snapshot();
    this.notify();
    return current;
  }

  applyPose(state: PropPoseStateMsg): ArenaPropUiSnapshot {
    const effect = this.controller.applyPropPoseState(state);
    let runeChanged = false;
    for (const cmd of decodePropCommands(state)) {
      if (this.applyRuneSideEffects(cmd)) runeChanged = true;
    }
    return this.respond(this.commit([effect]) || runeChanged);
  }

  hydrate(states: readonly PropPoseStateMsg[]): ArenaPropUiSnapshot {
    return this.respond(this.commit(this.controller.hydrateFromPropStates(states)));
  }

  override(patch: Partial<RenderPropState>): void {
    this.publish(this.commit(this.controller.applyRenderPropPatch(patch)));
    this.notify();
  }

  clearOverrides(): void {
    this.controller.resetAll();
    this.frames.refreshRender();
    this.notify();
  }

  command(cmd: ArenaPropCommand): ArenaPropUiSnapshot {
    const effect = this.controller.applyCommand(cmd);
    const runeChanged = this.applyRuneSideEffects(cmd);
    return this.respond(this.commit([effect]) || runeChanged);
  }

  launchDart(team: 'red' | 'blue', target: 'outpost' | 'base-fixed' | 'base-random'): void {
    const opponent = team === 'red' ? 'blue' : 'red';
    const { referee } = this.roster;
    this.controller.applyCommand({ type: 'setStationDoorSmooth', team, open: true });
    if (target === 'outpost') referee.applyOutpostDamage(opponent, 250);
    else referee.applyBaseDamage(opponent, 250);
    const snap = referee.getSnapshot();
    if (target === 'outpost' && this.controller.hasManualOverride(opponent, 'outpost')) {
      this.controller.applyCommand({
        type: 'setOutpostHp', team: opponent, hp: opponent === 'red' ? snap.redOutpostHp : snap.blueOutpostHp,
      });
    } else if (target !== 'outpost' && this.controller.hasManualOverride(opponent, 'base')) {
      this.controller.applyCommand({
        type: 'setBaseHp', team: opponent, hp: opponent === 'red' ? snap.redBaseHp : snap.blueBaseHp,
      });
    }
    this.frames.publish();
    this.notify();
  }
}
