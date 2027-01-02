import {
  resolveRobotActionKeyCode,
  type RobotControllerActionSpec,
} from '@/contracts/RobotControllerActions';
import { isMatchingKeyCode } from './KeyboardBindings';

/**
 * Tracks dynamic script-exported robot actions (`momentary` / `trigger` / `toggle` + optional radio `group`)
 * across keyboard and touch inputs with stable snapshot references for React `useSyncExternalStore`.
 */
export class RobotActionState {
  private profileId = '';
  private actions: readonly RobotControllerActionSpec[] = [];
  private keyOverrides: Readonly<Record<string, string>> = {};
  private activeState: Record<string, boolean> = {};
  private activeSnapshot: Readonly<Record<string, boolean>> = Object.freeze({});
  private readonly keyboardHeld = new Set<string>();
  private readonly touchHeld = new Set<string>();
  private readonly pendingTriggers = new Set<string>();
  private readonly actionsListeners = new Set<() => void>();
  private readonly stateListeners = new Set<() => void>();

  public readonly getActions = (): readonly RobotControllerActionSpec[] => this.actions;
  public readonly subscribeActions = (listener: () => void): (() => void) => {
    this.actionsListeners.add(listener);
    return () => this.actionsListeners.delete(listener);
  };

  public readonly getActiveState = (): Readonly<Record<string, boolean>> => this.activeSnapshot;
  public readonly subscribeState = (listener: () => void): (() => void) => {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  };

  public getProfileId(): string {
    return this.profileId;
  }

  public getKeyCode(actionId: string): string | undefined {
    const spec = this.actions.find((a) => a.id === actionId);
    return spec ? resolveRobotActionKeyCode(spec, this.keyOverrides) : undefined;
  }

  public isBoundKeyCode(code: string): boolean {
    for (const action of this.actions) {
      if (isMatchingKeyCode(code, resolveRobotActionKeyCode(action, this.keyOverrides))) {
        return true;
      }
    }
    return false;
  }

  public setActions(
    profileId: string,
    nextActions: readonly RobotControllerActionSpec[],
    overrides?: Readonly<Record<string, string>>,
  ): void {
    const nextOverrides = overrides ? { ...overrides } : {};
    const sameProfile = profileId === this.profileId;
    const sameActionDefs =
      sameProfile &&
      nextActions.length === this.actions.length &&
      nextActions.every((a, i) => {
        const b = this.actions[i];
        return (
          a.id === b.id &&
          a.kind === b.kind &&
          a.defaultKey === b.defaultKey &&
          a.mobileIcon === b.mobileIcon &&
          a.group === b.group &&
          a.initialActive === b.initialActive
        );
      });

    this.keyOverrides = nextOverrides;
    if (sameActionDefs) return;

    this.profileId = profileId;
    this.actions = nextActions.slice();
    this.keyboardHeld.clear();
    this.touchHeld.clear();
    this.pendingTriggers.clear();
    this.seedInitialState();
    this.emitActions();
    this.emitState();
  }

  public resetMotionState(): void {
    this.keyboardHeld.clear();
    this.touchHeld.clear();
    this.pendingTriggers.clear();
    this.seedInitialState();
    this.emitState();
  }

  public clearTransient(): void {
    let changed = false;
    this.keyboardHeld.clear();
    this.touchHeld.clear();
    this.pendingTriggers.clear();
    for (const action of this.actions) {
      if (action.kind === 'momentary' || (action.kind === 'trigger' && !action.group)) {
        if (this.activeState[action.id]) {
          this.activeState[action.id] = false;
          changed = true;
        }
      }
    }
    if (changed) this.emitState();
  }

  public resetTouch(): void {
    if (this.touchHeld.size === 0) return;
    let changed = false;
    for (const actionId of Array.from(this.touchHeld)) {
      this.touchHeld.delete(actionId);
      const action = this.actions.find((a) => a.id === actionId);
      if (action && (action.kind === 'momentary' || (action.kind === 'trigger' && !action.group))) {
        const stillActive = this.keyboardHeld.has(actionId);
        if (this.activeState[actionId] !== stillActive) {
          this.activeState[actionId] = stillActive;
          changed = true;
        }
      }
    }
    if (changed) this.emitState();
  }

  public handleKeyDown(code: string): boolean {
    let matched = false;
    for (const action of this.actions) {
      if (!isMatchingKeyCode(code, resolveRobotActionKeyCode(action, this.keyOverrides))) continue;
      matched = true;
      this.pressAction(action, 'keyboard');
    }
    return matched;
  }

  public handleKeyUp(code: string): boolean {
    let matched = false;
    for (const action of this.actions) {
      if (!isMatchingKeyCode(code, resolveRobotActionKeyCode(action, this.keyOverrides))) continue;
      matched = true;
      this.releaseAction(action, 'keyboard');
    }
    return matched;
  }

  public setTouchPressed(actionId: string, pressed: boolean, edge?: 'press' | 'cancel'): boolean {
    const action = this.actions.find((a) => a.id === actionId);
    if (!action) return false;
    if (pressed) {
      this.pressAction(action, 'touch');
      return true;
    }
    if (edge === 'cancel') {
      this.pendingTriggers.delete(actionId);
    }
    this.releaseAction(action, 'touch');
    return false;
  }

  public consumeFrame(): {
    active: Record<string, boolean>;
    triggered: string[];
  } {
    const triggered = this.pendingTriggers.size > 0 ? Array.from(this.pendingTriggers) : [];
    this.pendingTriggers.clear();
    return {
      active: { ...this.activeState },
      triggered,
    };
  }

  private pressAction(action: RobotControllerActionSpec, source: 'keyboard' | 'touch'): void {
    const heldSet = source === 'keyboard' ? this.keyboardHeld : this.touchHeld;
    const alreadyHeld = heldSet.has(action.id);
    heldSet.add(action.id);
    if (!alreadyHeld) {
      this.pendingTriggers.add(action.id);
    }

    let changed = false;
    if (action.kind === 'toggle') {
      if (!alreadyHeld) {
        this.activeState[action.id] = !this.activeState[action.id];
        if (action.group && this.activeState[action.id]) {
          this.deactivateGroupSiblings(action);
        }
        changed = true;
      }
    } else if (action.kind === 'trigger' && action.group) {
      if (!this.activeState[action.id]) {
        this.activeState[action.id] = true;
        changed = true;
      }
      if (this.deactivateGroupSiblings(action)) changed = true;
    } else {
      if (!this.activeState[action.id]) {
        this.activeState[action.id] = true;
        changed = true;
      }
    }
    if (changed) this.emitState();
  }

  private releaseAction(action: RobotControllerActionSpec, source: 'keyboard' | 'touch'): void {
    const heldSet = source === 'keyboard' ? this.keyboardHeld : this.touchHeld;
    heldSet.delete(action.id);
    if (action.kind === 'toggle' || (action.kind === 'trigger' && action.group)) return;
    const stillHeld = this.keyboardHeld.has(action.id) || this.touchHeld.has(action.id);
    if (this.activeState[action.id] !== stillHeld) {
      this.activeState[action.id] = stillHeld;
      this.emitState();
    }
  }

  private deactivateGroupSiblings(activeAction: RobotControllerActionSpec): boolean {
    if (!activeAction.group) return false;
    let changed = false;
    for (const sibling of this.actions) {
      if (sibling.id !== activeAction.id && sibling.group === activeAction.group) {
        if (this.activeState[sibling.id]) {
          this.activeState[sibling.id] = false;
          changed = true;
        }
      }
    }
    return changed;
  }

  private seedInitialState(): void {
    const next: Record<string, boolean> = {};
    for (const action of this.actions) {
      next[action.id] = Boolean(action.initialActive);
    }
    this.activeState = next;
  }

  private emitActions(): void {
    for (const listener of this.actionsListeners) listener();
  }

  private emitState(): void {
    this.activeSnapshot = Object.freeze({ ...this.activeState });
    for (const listener of this.stateListeners) listener();
  }
}
