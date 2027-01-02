// @vitest-environment jsdom
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { CameraMode, PlayerActionKind } from '@/contracts';
import { InputAdapter } from '@/input';

describe('InputAdapter fairness, spectator, and modal key gates', () => {
  it('enforces allowExtraCameras and allowRobotUpright rules for logged-in drivers', () => {
    const camEvents: CameraMode[] = [];
    const actions: PlayerActionKind[] = [];
    const adapter = new InputAdapter({
      initialCameraMode: 1,
      isLoggedInPlayer: true,
      allowExtraCameras: false,
      allowRobotUpright: false,
      callbacks: {
        onCameraModeChange: (m) => camEvents.push(m),
        onAction: (a) => actions.push(a),
      },
    });
    onTestFinished(() => adapter.dispose());

    for (const code of ['Digit2', 'Digit3', 'Digit4', 'Digit5'] as const) {
      adapter.injectKeyDown(code, 10);
      adapter.injectKeyUp(code);
    }
    expect(adapter.getCameraMode()).toBe(1);
    expect(camEvents).toEqual([]);

    adapter.injectKeyDown('Digit1', 20);
    adapter.injectKeyUp('Digit1');
    expect(adapter.getCameraMode()).toBe(1);
    expect(camEvents).toEqual([1]);
    expect(adapter.cycleCameraMode()).toBe(1);

    adapter.injectKeyDown('KeyR', 30);
    adapter.injectKeyUp('KeyR');
    adapter.triggerTouchAction('upright-robot');
    expect(actions).toEqual([]);

    adapter.setDriverContext({ allowExtraCameras: true, allowRobotUpright: true });
    adapter.injectKeyDown('Digit3', 40);
    adapter.injectKeyUp('Digit3');
    adapter.injectKeyDown('KeyR', 50);
    adapter.injectKeyUp('KeyR');
    expect(adapter.getCameraMode()).toBe(3);
    expect(camEvents).toEqual([1, 3]);
    expect(actions).toEqual([]);

    adapter.setCameraMode(1);
    adapter.injectKeyDown('KeyR', 60);
    adapter.injectKeyUp('KeyR');
    expect(actions).toEqual(['upright-robot']);
  });

  it('blocks spectator FPV/TPV keys until attached to an online robot and re-locks on 3/4/5', () => {
    const modeEvents: CameraMode[] = [];
    const adapter = new InputAdapter({
      initialCameraMode: 3,
      isLoggedInPlayer: false,
      hasSpectatorFollowTarget: false,
      callbacks: {
        onCameraModeChange: (m) => modeEvents.push(m),
      },
    });
    onTestFinished(() => adapter.dispose());

    adapter.injectKeyDown('Digit1', 10);
    adapter.injectKeyUp('Digit1');
    adapter.injectKeyDown('Digit2', 20);
    adapter.injectKeyUp('Digit2');
    expect(adapter.getCameraMode()).toBe(3);
    expect(modeEvents).toEqual([]);

    adapter.injectKeyDown('Digit4', 30);
    adapter.injectKeyUp('Digit4');
    adapter.injectKeyDown('Digit5', 40);
    adapter.injectKeyUp('Digit5');
    adapter.injectKeyDown('Digit3', 50);
    adapter.injectKeyUp('Digit3');
    expect(modeEvents).toEqual([4, 5, 3]);

    expect(adapter.cycleCameraMode()).toBe(4);
    expect(adapter.cycleCameraMode()).toBe(5);
    expect(adapter.cycleCameraMode()).toBe(3);

    modeEvents.length = 0;
    adapter.setDriverContext({ hasSpectatorFollowTarget: true });
    adapter.setCameraMode(1);

    adapter.injectKeyDown('Digit2', 60);
    adapter.injectKeyUp('Digit2');
    adapter.injectKeyDown('Digit1', 70);
    adapter.injectKeyUp('Digit1');
    expect(modeEvents).toEqual([2, 1]);

    adapter.injectKeyDown('Digit3', 80);
    adapter.injectKeyUp('Digit3');
    adapter.injectKeyDown('Digit1', 90);
    adapter.injectKeyUp('Digit1');
    adapter.injectKeyDown('Digit2', 100);
    adapter.injectKeyUp('Digit2');
    expect(adapter.getCameraMode()).toBe(3);
    expect(modeEvents).toEqual([2, 1, 3]);
  });

  it('ignores player-only hotkeys and touch actions when spectating while keeping P and Tab active', () => {
    const onOpenSupply = vi.fn();
    const onOpenRemoteExchange = vi.fn();
    const onOpenBuyRespawn = vi.fn();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const onAction = vi.fn();
    const onRuneHoldProgress = vi.fn();
    const onOpenPlayerSettings = vi.fn();
    const onCycleSpectatorTarget = vi.fn();

    const adapter = new InputAdapter({
      isLoggedInPlayer: false,
      robotActiveOnline: false,
      initialCameraMode: 3,
      canActivatePowerRune: true,
      callbacks: {
        onOpenSupply,
        onOpenRemoteExchange,
        onOpenBuyRespawn,
        onConfirm,
        onCancel,
        onAction,
        onRuneHoldProgress,
        onOpenPlayerSettings,
        onCycleSpectatorTarget,
      },
    });
    onTestFinished(() => adapter.dispose());

    adapter.injectKeyDown('KeyO', 100);
    adapter.injectKeyDown('KeyH', 120);
    adapter.injectKeyDown('KeyI', 140);
    adapter.injectKeyDown('KeyN', 160);
    adapter.injectKeyDown('KeyY', 180);
    adapter.injectKeyDown('F1', 200);
    adapter.injectKeyDown('KeyR', 220);
    adapter.injectKeyDown('KeyF', 300);
    adapter.poll(1 / 60, 1500);
    adapter.injectKeyUp('KeyF');
    adapter.triggerTouchAction('buy-ammo');
    adapter.triggerTouchAction('buy-hp');
    adapter.triggerTouchAction('trigger-power-rune');

    expect(onOpenSupply).not.toHaveBeenCalled();
    expect(onOpenRemoteExchange).not.toHaveBeenCalled();
    expect(onOpenBuyRespawn).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(onAction).not.toHaveBeenCalled();
    expect(onRuneHoldProgress).not.toHaveBeenCalled();

    adapter.injectKeyDown('KeyP', 1600);
    adapter.injectKeyDown('Tab', 1620);
    expect(onOpenPlayerSettings).toHaveBeenCalledTimes(1);
    expect(onCycleSpectatorTarget).toHaveBeenCalledTimes(1);
  });

  it('switches P, O, and H modals mutually exclusively even while suspended by an open HUD modal', () => {
    let playerSettingsOpen = false;
    let supplyModal: 'none' | 'ammo' | 'hp' | 'respawn' = 'none';

    const syncSuspended = (adapter: InputAdapter) => {
      adapter.setSuspended(playerSettingsOpen || supplyModal !== 'none');
    };

    const adapter = new InputAdapter({
      isLoggedInPlayer: true,
      robotActiveOnline: true,
      callbacks: {
        onOpenPlayerSettings: () => {
          if (playerSettingsOpen) {
            playerSettingsOpen = false;
          } else {
            supplyModal = 'none';
            playerSettingsOpen = true;
          }
          syncSuspended(adapter);
        },
        onOpenSupply: () => {
          if (playerSettingsOpen) {
            playerSettingsOpen = false;
            supplyModal = 'ammo';
          } else {
            supplyModal = supplyModal === 'ammo' ? 'none' : 'ammo';
          }
          syncSuspended(adapter);
        },
        onOpenRemoteExchange: () => {
          if (playerSettingsOpen) {
            playerSettingsOpen = false;
            supplyModal = 'hp';
          } else {
            supplyModal = supplyModal === 'hp' ? 'none' : 'hp';
          }
          syncSuspended(adapter);
        },
      },
    });
    adapter.attach(document.body);
    onTestFinished(() => adapter.dispose());

    const press = (code: string) => {
      window.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true }));
    };

    press('KeyO');
    expect({ playerSettingsOpen, supplyModal }).toEqual({ playerSettingsOpen: false, supplyModal: 'ammo' });
    expect(adapter.isSuspended()).toBe(true);

    press('KeyH');
    expect({ playerSettingsOpen, supplyModal }).toEqual({ playerSettingsOpen: false, supplyModal: 'hp' });

    press('KeyP');
    expect({ playerSettingsOpen, supplyModal }).toEqual({ playerSettingsOpen: true, supplyModal: 'none' });

    press('KeyO');
    expect({ playerSettingsOpen, supplyModal }).toEqual({ playerSettingsOpen: false, supplyModal: 'ammo' });

    press('KeyP');
    expect({ playerSettingsOpen, supplyModal }).toEqual({ playerSettingsOpen: true, supplyModal: 'none' });

    press('KeyH');
    expect({ playerSettingsOpen, supplyModal }).toEqual({ playerSettingsOpen: false, supplyModal: 'hp' });

    press('KeyH');
    expect({ playerSettingsOpen, supplyModal }).toEqual({ playerSettingsOpen: false, supplyModal: 'none' });
    expect(adapter.isSuspended()).toBe(false);
  });
});
