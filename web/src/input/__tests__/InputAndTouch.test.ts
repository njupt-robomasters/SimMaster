import { describe, expect, it, vi } from 'vitest';
import type { CameraMode, PlayerActionKind } from '@/contracts';
import {
  DEFAULT_MOUSE_SENSITIVITY,
  DEFAULT_TOUCH_SENSITIVITY,
  InputAdapter,
  type MouseButtonState,
} from '@/input/InputAdapter';
import {
  ALL_TOUCH_CONTROL_IDS,
  BUILTIN_CLAW_PRESET_ID,
  BUILTIN_DEFAULT_PRESET_ID,
  TOUCH_LAYOUT_STORAGE_KEY,
  TouchLayoutStore,
  buildDefaultLandscapeWidgets,
  type StorageLike,
} from '@/ui/mobile/TouchLayoutStore';

function createMemoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
    removeItem(key: string) {
      data.delete(key);
    },
  };
}

describe('InputAdapter', () => {
  it('handles default keyboard movement, spin, jump, fold, and supercap', () => {
    const adapter = new InputAdapter();

    adapter.injectKeyDown('KeyW', 0);
    adapter.injectKeyDown('KeyD', 0);
    adapter.injectKeyDown('KeyQ', 0);
    adapter.injectKeyDown('Space', 0);
    adapter.injectKeyDown('ControlRight', 0);
    adapter.injectKeyDown('ShiftRight', 0);

    const frame = adapter.poll(1 / 60, 16);
    expect(frame.moveForward).toBe(1);
    expect(frame.moveRight).toBe(1);
    expect(frame.spinTop).toBe(true);
    expect(frame.jump).toBe(true);
    expect(frame.crouchOrFold).toBe(true);
    expect(frame.boostCap).toBe(true);
    expect(frame.freeFlyUp).toBe(0);

    adapter.injectKeyUp('KeyW');
    adapter.injectKeyUp('KeyD');
    adapter.injectKeyUp('KeyQ');
    adapter.injectKeyUp('Space');
    adapter.injectKeyUp('ControlRight');
    adapter.injectKeyUp('ShiftRight');

    const idle = adapter.poll(1 / 60, 32);
    expect(idle.moveForward).toBe(0);
    expect(idle.moveRight).toBe(0);
    expect(idle.spinTop).toBe(false);
    expect(idle.jump).toBe(false);
    expect(idle.crouchOrFold).toBe(false);
    expect(idle.boostCap).toBe(false);
  });

  it('respects custom key bindings and camera mode hotkeys 1-5 + free-fly axes', () => {
    const modes: CameraMode[] = [];
    const adapter = new InputAdapter({
      keyBindings: { moveForward: 'ArrowUp', spinTop: 'KeyE' },
      callbacks: { onCameraModeChange: (m) => modes.push(m) },
    });

    adapter.injectKeyDown('ArrowUp', 0);
    adapter.injectKeyDown('KeyE', 0);
    adapter.injectKeyDown('Digit5', 0);
    adapter.injectKeyDown('Space', 0);
    adapter.injectKeyDown('ShiftLeft', 0);

    const frame = adapter.poll(1 / 60, 16);
    expect(modes).toEqual([5]);
    expect(frame.cameraMode).toBe(5);
    expect(frame.moveForward).toBe(1);
    expect(frame.spinTop).toBe(true);
    expect(frame.freeFlyUp).toBe(1);
    expect(frame.freeFlyFast).toBe(true);
    expect(frame.jump).toBe(false);
    expect(frame.boostCap).toBe(false);
  });

  it('triggers power rune only after holding F for 1000ms and fires quick actions on edge', () => {
    const actions: PlayerActionKind[] = [];
    const progressEvents: number[] = [];
    let spectatorCycles = 0;

    const adapter = new InputAdapter({
      callbacks: {
        onAction: (a) => actions.push(a),
        onRuneHoldProgress: (p) => progressEvents.push(p),
        onCycleSpectatorTarget: () => {
          spectatorCycles += 1;
        },
      },
    });

    // Release early -> must NOT trigger rune
    adapter.injectKeyDown('KeyF', 100);
    adapter.poll(1 / 60, 600);
    expect(actions).not.toContain('trigger-power-rune');
    adapter.injectKeyUp('KeyF');
    expect(adapter.getRuneHoldProgress(700)).toBe(0);

    // Hold full 1000ms -> triggers once
    adapter.injectKeyDown('KeyF', 1000);
    adapter.poll(1 / 60, 1500);
    expect(actions).toEqual([]);
    adapter.poll(1 / 60, 2005);
    adapter.poll(1 / 60, 2500);
    expect(actions).toEqual(['trigger-power-rune']);
    expect(progressEvents.some((p) => p >= 1)).toBe(true);
    adapter.injectKeyUp('KeyF');

    // Quick edge actions
    adapter.injectKeyDown('KeyO', 3000);
    adapter.injectKeyDown('KeyH', 3000);
    adapter.injectKeyDown('F1', 3000);
    adapter.injectKeyDown('KeyR', 3000);
    adapter.injectKeyDown('Tab', 3000);
    adapter.injectKeyDown('KeyO', 3010, true); // repeat ignored

    expect(actions).toEqual([
      'trigger-power-rune',
      'buy-ammo',
      'buy-hp',
      'confirm-respawn',
      'upright-robot',
    ]);
    expect(spectatorCycles).toBe(1);
  });

  it('tracks live mouse buttons (L/M/R) and fuses mouse + touch controls cleanly', () => {
    const snapshots: MouseButtonState[] = [];
    const adapter = new InputAdapter({
      callbacks: {
        onMouseButtonsChange: (b) => snapshots.push(b),
      },
    });

    adapter.injectMouseButton(0, true);
    adapter.injectMouseButton(1, true);
    adapter.injectMouseButton(2, true);
    expect(adapter.getMouseButtons()).toEqual({ left: true, middle: true, right: true });
    expect(snapshots).toHaveLength(3);

    adapter.injectKeyDown('KeyW', 0);
    adapter.setTouchState({ moveForward: 0.7, moveRight: -0.6, spinTop: true, jump: true });
    adapter.injectMouseDelta(10, -5);
    adapter.addTouchAimDelta(5, 10);

    const frame = adapter.poll(1 / 60, 16);
    expect(frame.moveForward).toBe(1); // 1.0 + 0.7 clamped to 1.0
    expect(frame.moveRight).toBeCloseTo(-0.6, 5);
    expect(frame.firePrimary).toBe(true);
    expect(frame.fireSecondary).toBe(true);
    expect(frame.spinTop).toBe(true);
    expect(frame.jump).toBe(true);
    expect(frame.gimbalYawDeltaRad).toBeCloseTo(
      10 * DEFAULT_MOUSE_SENSITIVITY + 5 * DEFAULT_TOUCH_SENSITIVITY,
      6,
    );
    expect(frame.gimbalPitchDeltaRad).toBeCloseTo(
      5 * DEFAULT_MOUSE_SENSITIVITY - 10 * DEFAULT_TOUCH_SENSITIVITY,
      6,
    );

    // Subsequent poll consumes deltas
    const next = adapter.poll(1 / 60, 32);
    expect(next.gimbalYawDeltaRad).toBe(0);
    expect(next.gimbalPitchDeltaRad).toBe(0);

    // Suspending clears transient keyboard & mouse state
    adapter.setSuspended(true);
    expect(adapter.getMouseButtons()).toEqual({ left: false, middle: false, right: false });
    const suspendedFrame = adapter.poll(1 / 60, 48);
    expect(suspendedFrame.moveForward).toBe(0);
    expect(suspendedFrame.firePrimary).toBe(false);
  });

  it('maps standard dual-stick gamepad input with deadzone filtering', () => {
    const origNavigator = globalThis.navigator;
    const mockGamepad = {
      connected: true,
      axes: [0.0, -0.8, 0.5, 0.0], // left Y active, right X active, zero pitch
      buttons: Array.from({ length: 16 }, (_, idx) => ({
        pressed: idx === 7 || idx === 2 || idx === 5, // RT fire, X spin, RB supercap
        value: idx === 7 ? 0.9 : idx === 2 || idx === 5 ? 1 : 0,
      })),
    };

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        ...origNavigator,
        getGamepads: vi.fn(() => [mockGamepad]),
      },
    });

    try {
      const adapter = new InputAdapter({ gamepadDeadzone: 0.15, gamepadLookSpeedRadPerSec: 2.0 });
      const frame = adapter.poll(0.05, 100);
      expect(frame.moveForward).toBeGreaterThan(0.7);
      expect(frame.firePrimary).toBe(true);
      expect(frame.spinTop).toBe(true);
      expect(frame.boostCap).toBe(true);
      expect(frame.gimbalYawDeltaRad).toBeGreaterThan(0);
      expect(frame.gimbalPitchDeltaRad).toBeCloseTo(0, 6);
      expect(adapter.getActiveDevice()).toBe('gamepad');

      // Sub-deadzone radial noise must be filtered strictly to zero
      mockGamepad.axes = [0.06, -0.06, 0.08, 0.05];
      const deadFrame = adapter.poll(0.05, 150);
      expect(deadFrame.moveForward).toBe(0);
      expect(deadFrame.moveRight).toBe(0);
      expect(deadFrame.gimbalYawDeltaRad).toBe(0);
      expect(deadFrame.gimbalPitchDeltaRad).toBe(0);
    } finally {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: origNavigator,
      });
    }
  });
});

describe('TouchLayoutStore', () => {
  it('initializes with ergonomic landscape and claw presets containing all 11 widgets', () => {
    const storage = createMemoryStorage();
    const store = new TouchLayoutStore(storage);

    expect(store.getPresets().map((p) => p.id)).toEqual([
      BUILTIN_DEFAULT_PRESET_ID,
      BUILTIN_CLAW_PRESET_ID,
    ]);
    const active = store.getActivePreset();
    for (const id of ALL_TOUCH_CONTROL_IDS) {
      const w = active.widgets[id];
      expect(w).toBeDefined();
      expect(w.xPct).toBeGreaterThanOrEqual(0.04);
      expect(w.xPct).toBeLessThanOrEqual(0.96);
      expect(w.yPct).toBeGreaterThanOrEqual(0.06);
      expect(w.yPct).toBeLessThanOrEqual(0.94);
      expect(w.scale).toBeGreaterThanOrEqual(0.5);
      expect(w.scale).toBeLessThanOrEqual(2.0);
      expect(w.opacity).toBeGreaterThanOrEqual(0.15);
      expect(w.opacity).toBeLessThanOrEqual(1.0);
    }
  });

  it('persists drag, scale clamping, opacity clamping, visibility, and presets in localStorage key', () => {
    const storage = createMemoryStorage();
    const store1 = new TouchLayoutStore(storage);

    // Drag & tweak with out-of-range values to confirm clamping
    store1.updateWidget('btn-fire', {
      xPct: 1.5, // clamped to 0.96
      yPct: -0.2, // clamped to 0.06
      scale: 3.5, // clamped to 2.0
      opacity: 0.02, // clamped to 0.15
      visible: false,
    });

    const custom = store1.createPreset('竞技三指', true);
    store1.updateWidget('move-stick', { xPct: 0.22, yPct: 0.68, scale: 1.25, opacity: 0.72 });

    expect(storage.data.has(TOUCH_LAYOUT_STORAGE_KEY)).toBe(true);

    // Reload into a brand-new store instance
    const store2 = new TouchLayoutStore(storage);
    expect(store2.getActivePreset().id).toBe(custom.id);
    expect(store2.getActivePreset().name).toBe('竞技三指');

    const fire = store2.getActivePreset().widgets['btn-fire'];
    expect(fire.xPct).toBe(0.96);
    expect(fire.yPct).toBe(0.06);
    expect(fire.scale).toBe(2.0);
    expect(fire.opacity).toBe(0.15);
    expect(fire.visible).toBe(false);

    const stick = store2.getActivePreset().widgets['move-stick'];
    expect(stick.xPct).toBe(0.22);
    expect(stick.yPct).toBe(0.68);
    expect(stick.scale).toBe(1.25);
    expect(stick.opacity).toBe(0.72);

    // Rename & delete custom preset; built-in default cannot be deleted
    expect(store2.renamePreset(custom.id, '大赛专用')).toBe(true);
    expect(store2.getActivePreset().name).toBe('大赛专用');
    expect(store2.deletePreset(BUILTIN_DEFAULT_PRESET_ID)).toBe(false);
    expect(store2.deletePreset(custom.id)).toBe(true);
    expect(store2.getActivePreset().id).toBe(BUILTIN_DEFAULT_PRESET_ID);
  });

  it('resets active preset back to factory defaults cleanly', () => {
    const storage = createMemoryStorage();
    const store = new TouchLayoutStore(storage);
    const factory = buildDefaultLandscapeWidgets();

    store.updateWidget('aim-pad', { xPct: 0.5, yPct: 0.3, scale: 1.8, opacity: 0.2, visible: false });
    store.resetActivePresetToDefault();

    expect(store.getActivePreset().widgets['aim-pad']).toEqual(factory['aim-pad']);
  });
});
