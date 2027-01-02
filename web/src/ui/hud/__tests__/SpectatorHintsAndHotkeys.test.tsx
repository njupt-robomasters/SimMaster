// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { DEFAULT_KEY_BINDINGS, NATIVE_KEY_BINDINGS } from '@/contracts';
import { InputAdapter } from '@/input';
import { useAppStore } from '@/store';
import { isRobotOnlineForSpectator } from '@/ui/ArenaViewport';
import { ControlHintStrip } from '@/ui/common/ControlHintStrip';
import { F12ShortcutsHelpModal } from '@/ui/hud/overlays/F12ShortcutsHelpModal';
import {
  click,
  createUiTestRoot,
  makeRobot,
  makeSnapshot,
  mockNavigatorLanguage,
  renderWithI18n,
  resetAppStore,
} from '@/test';

const { mount, unmount } = createUiTestRoot();
let restoreLanguage: (() => void) | null = null;

beforeEach(() => {
  restoreLanguage = mockNavigatorLanguage('zh-CN');
  resetAppStore('zh-CN');
});

afterEach(async () => {
  await unmount();
  restoreLanguage?.();
  restoreLanguage = null;
  vi.restoreAllMocks();
  resetAppStore();
});

describe('Spectator camera hint pills and F9 oscilloscope hotkey removal', () => {
  it('detects online spectator follow targets from match snapshots', () => {
    const snap = makeSnapshot({
      robots: [
        makeRobot({ robotId: 3, isOnline: true }),
        makeRobot({ robotId: 1, isOnline: false }),
      ],
    });
    expect(isRobotOnlineForSpectator(snap, 3)).toBe(true);
    expect(isRobotOnlineForSpectator(snap, 1)).toBe(false);
  });

  it('hides FPV/TPV camera pills on ControlHintStrip until spectator attaches to a robot and gates driver extra cameras', async () => {
    const onSelect = vi.fn();
    const unattached = await mount(
      <ControlHintStrip
        context="arena"
        cameraMode={3}
        isSpectator
        hasSpectatorTarget={false}
        allowExtraCameras={false}
        onSelectCameraMode={onSelect}
      />,
    );
    expect(unattached.querySelector('[data-hint-chip="camera-1"]')).toBeNull();
    expect(unattached.querySelector('[data-hint-chip="camera-2"]')).toBeNull();
    expect(unattached.querySelectorAll('button[data-hint-chip^="camera-"]')).toHaveLength(3);
    await unmount();

    const driver = await mount(
      <ControlHintStrip
        context="arena"
        cameraMode={1}
        allowExtraCameras={false}
        onSelectCameraMode={onSelect}
      />,
    );
    expect(driver.querySelectorAll('[data-hint-chip^="camera-"]')).toHaveLength(1);
    expect(driver.querySelector('button[data-hint-chip="camera-1"]')).not.toBeNull();
    await unmount();

    const attached = await mount(
      <ControlHintStrip
        context="arena"
        cameraMode={1}
        isSpectator
        hasSpectatorTarget
        onSelectCameraMode={onSelect}
      />,
    );
    const btn1 = attached.querySelector<HTMLButtonElement>('[data-hint-chip="camera-1"]')!;
    const btn2 = attached.querySelector<HTMLButtonElement>('[data-hint-chip="camera-2"]')!;
    expect(btn1.tagName).toBe('BUTTON');
    expect(btn2.tagName).toBe('BUTTON');
    await click(btn2);
    expect(onSelect).toHaveBeenCalledWith(2);
  });

  it('removes F9 oscilloscope binding from keymaps, help modal, hint strip, and InputAdapter', () => {
    expect('openOscilloscope' in DEFAULT_KEY_BINDINGS).toBe(false);
    expect('openOscilloscope' in NATIVE_KEY_BINDINGS).toBe(false);
    expect(Object.values(DEFAULT_KEY_BINDINGS)).not.toContain('F9');
    expect(Object.values(NATIVE_KEY_BINDINGS)).not.toContain('F9');

    const f12Html = renderWithI18n(<F12ShortcutsHelpModal arenaId="rmuc2027_7v7" />);
    expect(f12Html).not.toContain('data-shortcut-key="F9"');
    expect(f12Html).not.toContain('实时示波器');

    const stripHtml = renderWithI18n(
      <ControlHintStrip context="arena" cameraMode={1} isSpectator={false} isMcuMode />,
    );
    expect(stripHtml).not.toContain('data-hint-chip="oscilloscope"');

    useAppStore.getState().setSelectedTeam('red');
    useAppStore.getState().setSelectedRobotId(3);
    const adapter = new InputAdapter({ isLoggedInPlayer: true });
    onTestFinished(() => adapter.dispose());
    adapter.injectKeyDown('F9', 10);
    adapter.injectKeyUp('F9');
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(false);
  });
});
