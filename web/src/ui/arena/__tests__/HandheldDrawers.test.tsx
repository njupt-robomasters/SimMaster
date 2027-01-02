// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearUserPreferences, displayRenderQuality } from '@/app/UserPreferencesStore';
import * as platform from '@/app/PlatformShellAdapter';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { MatchStage } from '@/contracts';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { useAppStore } from '@/store';
import { click, createUiTestRoot, setRangeValue } from '@/ui/__tests__/uiTestRoot';
import { useEscapeRouting } from '@/ui/useEscapeRouting';
import { ToastStack } from '@/ui/common/ToastStack';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import { SoloSetupPanel } from '@/ui/panels/SoloSetupPanel';
import { LobbyRoomBrowserView } from '@/ui/panels/lobby/LobbyRoomBrowserView';
import { ArenaEscConfirmModal } from '@/ui/settings/ArenaEscConfirmModal';
import { SystemPreferencesPage } from '@/ui/settings/SystemPreferencesPage';
import { GlobalTopChromeView } from '../GlobalTopChromeView';
import { HandheldDrawer, type HandheldDrawerProps } from '../HandheldDrawers';
import { PlayerSettingsPanelView } from '../PlayerSettingsPanelView';
import { QuickSimPopover } from '../QuickSimPopover';
import { changeSelect, enterRoom, makeMembers, SAMPLE_ROOM, setParticipant } from './hudRoomFixture';

const { mount, unmount } = createUiTestRoot();
const store = useAppStore.getState;
const find = (selector: string) => document.querySelector<HTMLElement>(selector);
const close = vi.fn();
const seats = vi.fn();
const copy = vi.fn();
const getTab = (text: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
  .find(button => button.textContent?.trim() === text) ?? null;

function ArenaKeys() {
  useEscapeRouting(vi.fn());
  return null;
}

function drawer(panel: HandheldDrawerProps['panel'], props: Partial<HandheldDrawerProps> = {}) {
  return (
    <HandheldDrawer panel={panel} onClose={close} competitionBlocked={false}
      onOpenPlayerSettings={seats} {...props} />
  );
}

function press(key: string) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  act(() => { window.dispatchEvent(event); });
  return event;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('innerWidth', 844);
  vi.stubGlobal('innerHeight', 390);
  vi.stubGlobal('devicePixelRatio', 3);
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }));
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  vi.stubGlobal('navigator', { language: 'zh-CN', clipboard: { writeText: copy.mockResolvedValue(undefined) } });
  clearUserPreferences();
  store().resetStore();
  store().setScreen('arena');
});

afterEach(async () => {
  await unmount();
  vi.useRealTimers();
  clearUserPreferences();
  store().resetStore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('phone drawer interaction', () => {
  it('keeps focus and Escape inside the active drawer and restores the trigger on return', async () => {
    const trigger = document.body.appendChild(document.createElement('button'));
    trigger.focus();
    await mount(<><ArenaKeys />{drawer('robot')}</>);
    expect(document.activeElement).toBe(find('[data-handheld-drawer="robot"]'));
    expect(press('Tab').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(find('[data-handheld-player]'));
    const editing = find('[data-sim-card="drive"] input[inputmode="decimal"]')!;
    act(() => {
      editing.focus();
      editing.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(close).not.toHaveBeenCalled();
    expect(press('Escape').defaultPrevented).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    expect(store().openOverlays.settings).toBe(false);
    await unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('keeps mobile resolution, quality presets and imaging controls interactive at a high DPR', async () => {
    useAppStore.setState({ renderQuality: displayRenderQuality(true) });
    await mount(drawer('graphics'));
    expect(find('[data-handheld-drawer="graphics"] [data-quick-graphics-popover]')).toBeTruthy();
    expect(getTab('光追渲染器')).toBeNull();
    expect(getTab('硬件光追')).toBeNull();
    await click(find('[data-quality-details-toggle]'));
    expect(getTab('0.5×')?.getAttribute('aria-selected')).toBe('true');
    await click(getTab('0.75×'));
    expect(store().renderQuality.renderScale).toBe(0.75);
    await click(getTab('高'));
    expect(store().renderQuality).toMatchObject({ preset: 'high', renderScale: 1, msaa: true });
    await click(getTab('低'));
    expect(store().renderQuality).toMatchObject({ preset: 'low', renderScale: 0.5, msaa: false });
    await click(find('[data-imaging-details-toggle]'));
    expect(find('[data-imaging-details-toggle]')?.getAttribute('aria-expanded')).toBe('true');
    await click(find('[data-handheld-close]'));
    expect(close).toHaveBeenCalledOnce();
  });

  it('opens a full-size portal from phone menus and returns to normal desktop popovers on resize', async () => {
    store().setScreen('menu');
    useAppStore.setState({ controlSource: 'mcu' });
    const host = await mount(<GlobalTopChromeView showRobotPill={false} />);
    expect(find('[data-handheld-chrome]')).toBeTruthy();
    expect(find('[data-mcu-rtf-badge]')).toBeNull();
    await click(find('[data-top-chrome-fps]'));
    const phone = find('[data-handheld-drawer="graphics"]');
    expect(phone).toBeTruthy();
    expect(host.contains(phone)).toBe(false);
    await click(find('[data-handheld-close]'));
    vi.stubGlobal('innerWidth', 1280);
    vi.stubGlobal('innerHeight', 800);
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(find('[data-handheld-chrome]')).toBeNull();
    await click(find('[data-top-chrome-fps]'));
    expect(find('[data-handheld-drawer]')).toBeNull();
    expect(host.querySelector('[data-quick-graphics-popover]')).toBeTruthy();
    await click(find('[data-quality-details-toggle]'));
    expect(getTab('0.5×')).toBeNull();
    expect(getTab('0.75×')).toBeTruthy();
  });

  it('offers only direct controls even when an old selection requested hardware', async () => {
    const readVoltage = vi.spyOn(simMasterRuntime.engineBridge, 'getMcuSupplyVoltage');
    const switchPlayerRobot = vi.fn();
    const change = vi.fn();
    const [current, next] = store().robotCatalog;
    useAppStore.setState({ selectedTeam: 'red', selectedRobotId: 3, selectedProfileId: current.profileId, controlSource: 'mcu' });
    store().registerCommands({ switchPlayerRobot });
    await mount(<QuickSimPopover onClose={close}
      onDirectParamsChange={change} onOpenPlayerSettings={seats} />);
    const root = find('[data-handheld-drawer="robot"]')!;
    expect(root.textContent).not.toMatch(/MCU|HIL|VT13|串口|示波器|固件|外设/i);
    expect(root.querySelector('[data-keybind-cap], input[type=file], [data-sim-card="mcu-energy"]')).toBeNull();
    expect(readVoltage).not.toHaveBeenCalled();
    changeSelect(root.querySelector('[data-quick-sim-profile]'), next.profileId);
    expect(switchPlayerRobot).toHaveBeenCalledExactlyOnceWith({
      team: 'red', robotId: 3, profileId: next.profileId, controlSource: 'direct',
    });
    setRangeValue(root.querySelector('[data-sim-card="drive"] input[type=range]'), '5.9');
    expect(change).toHaveBeenCalledWith(expect.objectContaining({ directControlMoveSpeedMps: 5.9 }));
    await click(find('[data-handheld-player]'));
    expect(close).toHaveBeenCalledBefore(seats);
  });

  it('withdraws direct controls when room rules change and hides a blocked robot drawer', async () => {
    await mount(drawer('robot'));
    expect(find('[data-direct-parameter-cards]')).toBeTruthy();
    act(() => store().patchLobbyRules({ allowDirectControl: false }));
    expect(find('[data-direct-parameter-cards]')).toBeNull();
    expect(find('[data-quick-sim-profile]')?.hasAttribute('disabled')).toBe(true);
    await mount(drawer('robot', { competitionBlocked: true }));
    expect(find('[data-handheld-drawer]')).toBeNull();
  });

  it('does not switch vehicles while the match is running or paused', async () => {
    const switchPlayerRobot = vi.fn();
    const [current, next] = store().robotCatalog;
    const match = new RefereeEngine2027(store().arenaId).getSnapshot();
    useAppStore.setState({ selectedTeam: 'red', selectedRobotId: 3, selectedProfileId: current.profileId });
    store().registerCommands({ switchPlayerRobot });
    await mount(drawer('robot'));
    for (const stage of [MatchStage.InProgress, MatchStage.Paused]) {
      act(() => useAppStore.setState({ matchSnapshot: { ...match, stage } }));
      const select = document.querySelector<HTMLSelectElement>('[data-quick-sim-profile]')!;
      expect(select.disabled).toBe(true);
      changeSelect(select, next.profileId);
      expect(switchPlayerRobot).not.toHaveBeenCalled();
      expect(store().selectedProfileId).toBe(current.profileId);
    }
  });

  it('preserves desktop-only HUD preferences when resetting the phone seat panel and signs into a seat', async () => {
    const onApply = vi.fn().mockResolvedValue(true);
    const onUiPrefsChange = vi.fn();
    const preserved = { showMinimap: false, showCustomUi: true, keyboardControlSource: 'custom' as const };
    useAppStore.setState({ selectedTeam: 'spectator', selectedRobotId: 0, controlSource: 'direct' });
    await mount(<PlayerSettingsPanelView isOpen onClose={close} onApply={onApply}
      uiPrefs={{ ...preserved, showCrosshair: false, videoOrientation: 'reversed' }}
      onUiPrefsChange={onUiPrefsChange} />);
    const panel = find('[data-handheld-drawer="player"][data-player-settings-panel]')!;
    expect(panel.querySelector('[data-player-settings-close]')).toBeTruthy();
    expect(panel.querySelector('[data-control-command-source-row], [data-video-channel-row]')).toBeNull();
    expect(panel.textContent).not.toMatch(/MCU|HIL|VT13|USB|串口|外设/i);
    await click(find('[data-handheld-player-reset]'));
    expect(onUiPrefsChange).toHaveBeenLastCalledWith(expect.objectContaining(preserved));
    changeSelect(panel.querySelector('[data-login-seat-select]'), '3');
    await click(find('[data-login-logout-btn]'));
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ team: 'red', robotId: 3, controlSource: 'direct' }));
    expect(close).toHaveBeenCalledOnce();
  });

  it('uses the current seat for logout, including when a new player panel is mounted', async () => {
    const onApply = vi.fn().mockResolvedValue(true);
    useAppStore.setState({ selectedTeam: 'blue', selectedRobotId: 103 });
    await mount(<PlayerSettingsPanelView isOpen onClose={close} onApply={onApply} />);
    await click(find('[data-login-logout-btn]'));
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ team: 'spectator', robotId: 0 }));
    expect(close).toHaveBeenCalledOnce();
  });

  it('exposes copy and room management on taps and rechecks permissions on handover', async () => {
    const [host, guest] = makeMembers();
    enterRoom();
    setParticipant(host.uid, host.displayName);
    await mount(drawer('room'));
    expect(find('[data-room-tab="settings"]')?.getAttribute('data-tab-active')).toBe('true');
    await click(find('[data-capsule-room-code]'));
    expect(copy).toHaveBeenCalledWith(SAMPLE_ROOM.roomCode);
    await click(find('[data-room-tab="members"]'));
    expect(document.querySelector('[data-member-uid-popover]')).toBeNull();
    await click(find(`[data-member-name="${guest.uid}"]`));
    await click(document.querySelector(`[data-copy-member-uid="${guest.uid}"]`));
    expect(copy).toHaveBeenCalledWith(guest.uid);
    expect(find(`[data-member-admin-btn="${guest.uid}"]`)).toBeTruthy();
    act(() => useAppStore.setState({ hostUid: guest.uid, ownerUid: guest.uid }));
    expect(find('[data-member-admin-btn]')).toBeNull();
    await click(find('[data-room-tab="formation"]'));
    expect(find('[data-room-tab="formation"]')?.getAttribute('data-tab-active')).toBe('true');
    await mount(drawer('room', { competitionBlocked: true }));
    expect(find('[data-room-tab="members"]')).toBeNull();
    expect(find('[data-room-settings-grid]')).toBeTruthy();
  });

  it('sends rule changes through the authority and waits for a confirmed update in a room', async () => {
    const [host, guest] = makeMembers();
    const updateLobbyRules = vi.fn();
    store().registerCommands({ updateLobbyRules });
    enterRoom();
    setParticipant(host.uid, host.displayName);
    const before = store().lobbyRules.allowRobotUpright;
    await mount(drawer('room'));
    const toggle = find('[data-room-rule="allowRobotUpright"] [role="switch"]')!;
    await click(toggle);
    expect(updateLobbyRules).toHaveBeenCalledWith(expect.objectContaining({ allowRobotUpright: !before }));
    expect(store().lobbyRules.allowRobotUpright).toBe(before);
    act(() => store().patchLobbyRules({ allowRobotUpright: !before }));
    expect(toggle.getAttribute('aria-checked')).toBe(String(!before));
    act(() => setParticipant(guest.uid, guest.displayName));
    expect(toggle.hasAttribute('disabled')).toBe(true);
    await click(toggle);
    expect(updateLobbyRules).toHaveBeenCalledOnce();
  });

  it('opens the touch editor and supports safe self-right inside the Robot drawer', async () => {
    const sendAction = vi.fn();
    const match = new RefereeEngine2027(store().arenaId).getSnapshot();
    useAppStore.setState({
      selectedTeam: 'red',
      selectedRobotId: 3,
      lobbyRules: { ...store().lobbyRules, allowRobotUpright: true },
      matchSnapshot: {
        ...match,
        stage: MatchStage.InProgress,
        robots: match.robots.map((r) => ({ ...r, isOnline: true, isAlive: true, hasParticipated: true })),
      },
    });
    const onClose = vi.fn();
    await mount(drawer('robot', { onClose, onRobotAction: sendAction }), 'en-US');
    expect(find('[data-handheld-drawer="robot"]')).toBeTruthy();
    expect(find('[data-handheld-touch-editor]')?.getAttribute('aria-label')).toBe('Touch layout');

    // Upright requires confirmation and disables immediately when rule is revoked
    await click(find('[data-handheld-upright]'));
    expect(sendAction).not.toHaveBeenCalled();
    act(() => store().patchLobbyRules({ allowRobotUpright: false }));
    expect(find('[data-handheld-confirm="R"]')).toBeNull();
    expect(find('[data-handheld-upright]')?.hasAttribute('disabled')).toBe(true);
    act(() => store().patchLobbyRules({ allowRobotUpright: true }));
    await click(find('[data-handheld-upright]'));
    await click(find('[data-handheld-confirm="R"]'));
    expect(sendAction).toHaveBeenCalledExactlyOnceWith('upright-robot');
    expect(onClose).toHaveBeenCalledTimes(1);

    // Touch editor closes drawer before opening overlay
    const closeForEditor = vi.fn(() => expect(store().openOverlays.touchEditor).toBe(false));
    await mount(drawer('robot', { onClose: closeForEditor }), 'en-US');
    await click(find('[data-handheld-touch-editor]'));
    expect(closeForEditor).toHaveBeenCalledOnce();
    expect(store().openOverlays.touchEditor).toBe(true);
  });

  it('retains host handover and last-member room closure confirmations when returning to the menu', async () => {
    const confirm = vi.fn();
    const cancel = vi.fn();
    await mount(<ArenaEscConfirmModal isHost onConfirm={confirm} onCancel={cancel} />);
    expect(find('[data-arena-esc-message]')?.textContent).toContain('移交');
    await click(find('[data-arena-esc-cancel]'));
    expect(cancel).toHaveBeenCalledOnce();
    expect(confirm).not.toHaveBeenCalled();
    await mount(<ArenaEscConfirmModal isHost hasOtherMembers={false} onConfirm={confirm} onCancel={cancel} />);
    expect(find('[data-arena-esc-message]')?.textContent).toContain('关闭房间');
    await click(find('[data-arena-esc-confirm]'));
    expect(confirm).toHaveBeenCalledOnce();
  });

  it('keeps arena-only system actions out of the main menu and follows a rotation', async () => {
    await mount(<SystemPreferencesPage defaultTab="identity" onClose={close} />);
    vi.stubGlobal('innerWidth', 390);
    vi.stubGlobal('innerHeight', 844);
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(find('[data-handheld-drawer="system"]')).toBeTruthy();
    expect(find('[data-handheld-exit], [data-handheld-touch-editor], [data-handheld-fullscreen]')).toBeNull();
    await click(find('[data-handheld-close]'));
    expect(close).toHaveBeenCalledOnce();
  });
});

describe('phone entry points', () => {
  it('routes fullscreen through the platform adapter when system preferences runs in arena drawer mode', async () => {
    const toggle = vi.spyOn(platform, 'togglePlatformFullscreen').mockImplementation(() => {});
    Object.defineProperty(document, 'fullscreenEnabled', { value: true, configurable: true });
    try {
      await mount(<SystemPreferencesPage arenaDrawer onClose={close} />);
      const button = find('[data-handheld-fullscreen]');
      expect(button?.getAttribute('aria-label')).toBe('进入全屏');
      await click(button);
      expect(toggle).toHaveBeenCalledOnce();
      Object.defineProperty(document, 'fullscreenElement', { value: document.documentElement, configurable: true });
      act(() => { document.dispatchEvent(new Event('fullscreenchange')); });
      expect(button?.getAttribute('aria-label')).toBe('退出全屏');
    } finally {
      Reflect.deleteProperty(document, 'fullscreenElement');
      Reflect.deleteProperty(document, 'fullscreenEnabled');
    }
  });

  it('keeps navigation and starts a spectator match from the selected map on a short phone', async () => {
    vi.stubGlobal('innerWidth', 667);
    vi.stubGlobal('innerHeight', 375);
    const startSoloSession = vi.fn();
    store().registerCommands({ startSoloSession });
    store().setScreen('menu');
    await mount(<MainMenuPanel readSplashText={async () => null} />);
    const menu = find('[data-handheld-menu="home"]')!;
    expect(menu.querySelector('aside [data-open-about-btn]')).toBeTruthy();
    expect(menu.querySelectorAll('nav > button')).toHaveLength(4);
    expect(menu.querySelector('[data-arena-switcher]')).toBeTruthy();
    expect(menu.textContent).not.toMatch(/MCU|HIL|固件|外设/);
    await click(menu.querySelector('nav > button'));
    expect(store().screen).toBe('solo-setup');
    await mount(<SoloSetupPanel />);
    const setup = find('[data-handheld-menu="start"]')!;
    expect(setup.querySelector('[data-solo-spectator-hint]')?.textContent).toContain('点 P');
    const arenas = Array.from(setup.querySelectorAll('[data-menu-grid] > :first-child button'));
    expect(arenas).toHaveLength(4);
    await click(arenas.find(card => card.textContent?.includes('3V3')) ?? null);
    await click(setup.querySelector('[data-start-match-confirm]'));
    expect(startSoloSession).toHaveBeenCalledWith(expect.objectContaining({
      team: 'spectator', robotId: 0, arenaId: 'rmul2027_3v3', controlSource: 'direct',
    }));
  });

  it('creates a match from the open multiplayer option without taking the solo path', async () => {
    const createRoom = vi.fn();
    const startSoloSession = vi.fn();
    const owner = makeMembers()[0];
    store().setScreen('solo-setup');
    setParticipant(owner.uid, owner.displayName);
    store().registerCommands({ createRoom, startSoloSession });
    await mount(<SoloSetupPanel />);
    expect(find('[data-room-name-input]')).toBeNull();
    await click(find('[data-match-network-mode] button:last-child'));
    expect(find('[data-room-name-input]')).toBeTruthy();
    await click(find('[data-start-match-confirm]'));
    expect(createRoom).toHaveBeenCalledWith(expect.objectContaining({
      arenaId: store().arenaId, venueId: store().venueId, rules: store().lobbyRules,
    }));
    expect(startSoloSession).not.toHaveBeenCalled();
  });

  it('retains listed and direct room joins through the same identity gate', async () => {
    store().setScreen('lobby');
    const joinRoomByCode = vi.fn();
    const joinRoom = vi.fn();
    store().registerCommands({ joinRoomByCode, joinRoom });
    useAppStore.setState({ rooms: [SAMPLE_ROOM] });
    const guest = makeMembers()[1];
    setParticipant(guest.uid, guest.displayName);
    await mount(<LobbyRoomBrowserView copiedKey={null} onCopyText={copy} onRequestRoomPassword={vi.fn()} />);
    const lobby = find('[data-handheld-menu="join"]')!;
    await click(lobby.querySelector('[data-lobby-join-room]'));
    expect(joinRoom).toHaveBeenCalledWith(SAMPLE_ROOM);
    const write = (selector: string, value: string) => {
      const input = lobby.querySelector<HTMLInputElement>(selector)!;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      act(() => {
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    write('[data-lobby-room-code-input]', '#123456');
    write('[data-lobby-room-password-input]', 'valid');
    await click(lobby.querySelector('[data-lobby-join-code-btn]'));
    expect(joinRoomByCode).toHaveBeenCalledExactlyOnceWith('123456', 'valid');
    await click(lobby.querySelector('[data-lobby-back-btn]'));
    expect(store().screen).toBe('menu');
  });

  it('uses desktop layout on a short viewport with a fine pointer', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    store().setScreen('solo-setup');
    await mount(<SoloSetupPanel />);
    expect(find('[data-handheld-menu], [data-handheld-chrome]')).toBeNull();
    expect(find('[data-solo-spectator-hint]')?.textContent).toContain('按 P');
    await mount(<PlayerSettingsPanelView isOpen onClose={close} />);
    expect(find('[data-player-settings-panel]')).toBeTruthy();
    expect(find('[data-handheld-drawer]')).toBeNull();
    expect(find('[data-control-command-source-row]')).toBeTruthy();
  });
});

describe('phone feedback', () => {
  it('shows a single current notice, prioritizes network state and still expires hidden notices', async () => {
    vi.useFakeTimers();
    await mount(<ToastStack embeddedInStack />);
    act(() => {
      store().pushToast('info', 'old', 1000, 'match');
      store().pushToast('success', 'other', 1000);
      vi.advanceTimersByTime(100);
      store().pushToast('info', 'updated', 1000, 'match');
    });
    expect(document.querySelectorAll('[data-toast-kind]')).toHaveLength(1);
    expect(find('[data-toast-kind]')?.textContent).toBe('updated');
    act(() => useAppStore.setState({ roomConnectionNotice: { reason: 'handover', blocking: false } }));
    expect(document.querySelectorAll('[data-toast-kind]')).toHaveLength(1);
    expect(find('[data-room-connection-hint]')?.textContent).toContain('交接');
    act(() => { vi.advanceTimersByTime(1000); });
    expect(store().toastNotifications).toEqual([]);
    expect(find('[data-room-connection-hint]')).toBeTruthy();
  });

  it('places only fresh drawer feedback below the title and keeps the exit confirmation unobstructed', async () => {
    vi.useFakeTimers();
    store().pushToast('info', 'previous');
    await mount(drawer('room'));
    expect(find('[data-toast-kind]')).toBeNull();
    act(() => { store().pushToast('success', 'applied'); });
    expect(find('[data-handheld-drawer="room"] header [data-toast-kind]')?.textContent).toBe('applied');
    act(() => store().openArenaEscModal());
    await mount(<><ArenaEscConfirmModal isHost={false} onConfirm={vi.fn()} onCancel={vi.fn()} /><ToastStack /></>);
    expect(find('[data-arena-esc-confirm]')).toBeTruthy();
    expect(find('[data-toast-kind]')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(3600); });
    expect(store().toastNotifications).toEqual([]);
  });

  it('retains the desktop notification stack on a larger touch display', async () => {
    vi.stubGlobal('innerWidth', 1024);
    vi.stubGlobal('innerHeight', 768);
    store().pushToast('info', 'one');
    store().pushToast('success', 'two');
    await mount(<ToastStack embeddedInStack />);
    expect(document.querySelectorAll('[data-toast-kind]')).toHaveLength(2);
  });
});
