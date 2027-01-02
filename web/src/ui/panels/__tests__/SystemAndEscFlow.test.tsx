// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { click, mount, pressEscape, startLobbyDiscovery } from './systemFlow/panelHarness';
import { SAMPLE_ROOM, SAMPLE_MEMBERS, matchSnapshot } from './systemFlow/scenarioData';
import { InputAdapter } from '@/input';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena/GlobalTopChromeView';
import { HudRoomPanel } from '@/ui/arena/HudRoomPanel';
import { TopScoreboardBar } from '@/ui/hud/TopScoreboardBar';
import { OfficialAuxPanelsHost } from '@/ui/hud/overlays/OfficialAuxPanelsHost';
import { App } from '@/App';

describe('Menu and arena navigation', () => {
  it('routes Escape from each screen and confirms solo, last-host and occupied-room exits', async () => {
    const leaveSpy = vi.fn();
    useAppStore.getState().registerCommands({ leaveToMenu: leaveSpy });

    const container = await mount(<App />);

    // The menu has no Escape destination.
    expect(useAppStore.getState().screen).toBe('menu');
    expect(container.querySelector('footer')?.textContent).not.toContain('ESC');
    await pressEscape();
    expect(useAppStore.getState().screen).toBe('menu');
    expect(useAppStore.getState().openOverlays.settings).toBe(false);
    expect(container.querySelector('[data-arena-esc-modal]')).toBeNull();

    await act(async () => {
      useAppStore.getState().openOverlay('settings');
      await vi.dynamicImportSettled();
    });
    expect(container.querySelector('[data-system-preferences-page]')).not.toBeNull();
    await pressEscape();
    expect(useAppStore.getState().openOverlays.settings).toBe(false);
    expect(useAppStore.getState().screen).toBe('menu');

    await act(async () => {
      useAppStore.getState().setScreen('solo-setup');
      await vi.dynamicImportSettled();
    });
    await pressEscape();
    expect(useAppStore.getState().screen).toBe('menu');
    expect(useAppStore.getState().openOverlays.settings).toBe(false);

    await act(async () => {
      useAppStore.getState().setScreen('lobby');
      await vi.dynamicImportSettled();
    });
    await pressEscape();
    expect(useAppStore.getState().screen).toBe('menu');
    expect(useAppStore.getState().openOverlays.settings).toBe(false);

    // The oscilloscope consumes Escape before the exit dialog.
    await act(async () => {
      useAppStore.getState().setScreen('arena');
      useAppStore.getState().openOverlay('oscilloscope');
      await vi.dynamicImportSettled();
    });
    await pressEscape();
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(false);
    expect(useAppStore.getState().openOverlays.settings).toBe(false);

    await pressEscape();
    expect(useAppStore.getState().openOverlays.settings).toBe(true);
    const soloModal = container.querySelector('[data-arena-esc-modal]');
    expect(soloModal).not.toBeNull();
    expect(soloModal!.textContent).toContain('返回主菜单');
    expect(soloModal!.textContent).toContain('确认离开当前赛场并返回主菜单？');
    expect(soloModal!.textContent).toContain('确认返回');
    expect(soloModal!.textContent).toContain('取消');
    expect(soloModal!.textContent).not.toContain('系统设置');
    expect(soloModal!.textContent).not.toContain('示波器');
    expect(soloModal!.textContent).not.toContain('VT13');
    expect(soloModal!.innerHTML).toContain('#00B4D8');
    expect(soloModal!.innerHTML).not.toContain('#E63946');
    const soloConfirmBtn = soloModal!.querySelector<HTMLButtonElement>('[data-arena-esc-confirm]');
    expect(soloConfirmBtn?.style.backgroundColor).toBe('rgb(0, 158, 192)');

    await pressEscape();
    expect(useAppStore.getState().openOverlays.settings).toBe(false);
    expect(container.querySelector('[data-arena-esc-modal]')).toBeNull();
    expect(useAppStore.getState().screen).toBe('arena');

    // A host with no remaining members closes the room.
    act(() => {
      useAppStore.getState().setIdentity({
        version: 1,
        displayName: 'HostCaptain',
        publicPlayerId: '1111-2222-3333',
        publicKeyB64: 'pub-test',
        privateKeyB64: 'priv-test',
        identityCode: 'SMID-TEST',
        algorithm: 'Ed25519',
        createdAtIso: '2026-01-01T00:00:00.000Z',
      });
      useAppStore.getState().setCurrentRoom({ ...SAMPLE_ROOM, memberCount: 1 });
      useAppStore.setState({ hostUid: SAMPLE_MEMBERS[0].uid, ownerUid: SAMPLE_MEMBERS[0].uid });
      useAppStore.getState().setRoomMembers([SAMPLE_MEMBERS[0]]);
    });
    await pressEscape();
    const soloHostModal = container.querySelector('[data-arena-esc-modal]');
    expect(soloHostModal).not.toBeNull();
    expect(soloHostModal!.textContent).toContain('当前房间仅您一人，退出后将关闭房间');
    expect(soloHostModal!.textContent).not.toContain('移交其他成员');
    await pressEscape();

    // An occupied room transfers ownership on departure.
    act(() => {
      useAppStore.getState().setCurrentRoom(SAMPLE_ROOM);
      useAppStore.getState().setRoomMembers(SAMPLE_MEMBERS);
    });
    await pressEscape();
    const hostModal = container.querySelector('[data-arena-esc-modal]');
    expect(hostModal).not.toBeNull();
    expect(hostModal!.textContent).toContain('确认返回主菜单？退出后房主权限将移交其他成员。');
    const hostConfirmBtn = hostModal!.querySelector<HTMLButtonElement>('[data-arena-esc-confirm]');
    expect(hostConfirmBtn?.style.backgroundColor).toBe('rgb(238, 155, 82)');

    await click(hostModal!.querySelector('[data-arena-esc-confirm]'));
    expect(leaveSpy).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().openOverlays.settings).toBe(false);
  });

  it('cancels pending lobby discovery on leaving the menu and starts it once on idle return', async () => {
    vi.useFakeTimers();
    await mount(<App />);
    act(() => useAppStore.getState().setScreen('arena'));
    await act(async () => { await vi.advanceTimersByTimeAsync(80); });
    expect(startLobbyDiscovery).not.toHaveBeenCalled();

    act(() => useAppStore.getState().setScreen('menu'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
      await vi.dynamicImportSettled();
    });
    expect(startLobbyDiscovery).toHaveBeenCalledTimes(1);
  });

  it('hides the main menu behind the system preferences page without unmounting brand SVGs', async () => {
    const container = await mount(<App />);
    const scrimBefore = container.querySelector('[data-main-menu-scrim]');
    const brandImgBefore = container.querySelector<HTMLImageElement>('img[alt="SimMaster"]');
    expect(scrimBefore).not.toBeNull();
    expect(brandImgBefore).not.toBeNull();

    await act(async () => {
      useAppStore.getState().openSystemPreferences();
      await vi.dynamicImportSettled();
    });
    const sysPage = container.querySelector('[data-system-preferences-page]');
    expect(sysPage).not.toBeNull();
    expect(sysPage!.className).toContain('backdrop-blur-md');

    const preArenaLayer = container.querySelector<HTMLElement>('[data-pre-arena-layer]');
    expect(preArenaLayer).not.toBeNull();
    expect(preArenaLayer!.getAttribute('data-pre-arena-hidden')).toBe('true');
    expect(preArenaLayer!.getAttribute('aria-hidden')).toBe('true');
    expect(preArenaLayer!.className).toContain('invisible');
    expect(preArenaLayer!.className).toContain('pointer-events-none');
    // MainMenuPanel stays mounted so closing Settings never triggers a 1-frame blank SVG flash
    expect(container.querySelector('[data-main-menu-scrim]')).toBe(scrimBefore);
    expect(container.querySelector<HTMLImageElement>('img[alt="SimMaster"]')).toBe(brandImgBefore);

    await act(async () => {
      useAppStore.getState().closeOverlay('settings');
    });
    expect(container.querySelector('[data-system-preferences-page]')).toBeNull();
    expect(preArenaLayer!.getAttribute('data-pre-arena-hidden')).toBeNull();
    expect(preArenaLayer!.className).not.toContain('invisible');
    expect(container.querySelector<HTMLImageElement>('img[alt="SimMaster"]')).toBe(brandImgBefore);
  });
});

describe('Escape priority', () => {
  it('respects Escape events already consumed before the input adapter', () => {
    const openSettingsSpy = vi.fn();
    const adapter = new InputAdapter({ callbacks: { onOpenSettings: openSettingsSpy } });
    adapter.attach(null, window, document);
    try {
      const preventedEsc = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true });
      preventedEsc.preventDefault();
      window.dispatchEvent(preventedEsc);
      expect(openSettingsSpy).not.toHaveBeenCalled();
    } finally {
      adapter.detach();
    }
  });

  it('cancels key capture before the popover and dismisses popovers for a blocking modal', async () => {
    const mockSession = {
      getStartingFormations: () => ({
        red: { left: 1, center: 3, right: 4, reserve: 7 },
        blue: { left: 101, center: 103, right: 104, reserve: 107 },
      }),
      subscribeFormations: () => () => {},
    };
    useAppStore.getState().setCurrentRoom(SAMPLE_ROOM);
    useAppStore.getState().setRoomMembers(SAMPLE_MEMBERS);
    const container = await mount(
      <>
        <App />
        <GlobalTopChromeView showRobotPill inline />
        <HudRoomPanel inline defaultExpanded session={mockSession as never} />
      </>,
    );
    act(() => {
      useAppStore.getState().setScreen('arena');
    });

    const simBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('战车'),
    ) ?? null;
    await click(simBtn);
    const simPopover = container.querySelector('[data-quick-sim-popover]');
    expect(simPopover).not.toBeNull();

    const wBtn = Array.from(simPopover!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'W',
    ) ?? null;
    await click(wBtn);
    expect(simPopover!.getAttribute('data-keybind-capturing')).toBe('true');

    // While rebinding, Escape cancels capture and leaves the popover open.
    await pressEscape();
    expect(container.querySelector('[data-quick-sim-popover]')).not.toBeNull();
    expect(container.querySelector('[data-keybind-capturing="true"]')).toBeNull();

    expect(container.querySelector('[data-open-full-settings-btn]')).toBeNull();
    expect(simPopover!.textContent).not.toContain('完整设置');
    expect(simPopover!.textContent).not.toContain('席位与切车');

    // A blocking modal closes both popovers.
    await act(async () => {
      useAppStore.getState().openSystemPreferences();
      await vi.dynamicImportSettled();
    });
    expect(container.querySelector('[data-quick-sim-popover]')).toBeNull();
    expect(container.querySelector('[data-system-preferences-page]')).not.toBeNull();
    expect(container.querySelector('[data-arena-esc-modal]')).toBeNull();
    expect(document.body.querySelector('[data-room-popover]')).toBeNull();

    // Escape closes settings without reopening arena controls.
    await pressEscape();
    expect(container.querySelector('[data-system-preferences-page]')).toBeNull();
    expect(container.querySelector('[data-arena-esc-modal]')).toBeNull();

    // The next Escape goes straight to the arena confirmation.
    await pressEscape();
    expect(container.querySelector('[data-arena-esc-modal]')).not.toBeNull();
  });

  it('routes Escape and outside clicks to the scoreboard menu and large map before leaving the arena', async () => {
    const snap = matchSnapshot();
    const bigMapSpy = vi.fn();
    useAppStore.getState().setScreen('arena');
    const container = await mount(
      <>
        <App />
        <TopScoreboardBar
          snapshot={snap}
          viewerTeam="spectator"
          renderStats={useAppStore.getState().renderStats}
          perf={useAppStore.getState().perfStats}
          collapsed={false}
          onToggleCollapse={() => {}}
          canManageRoom
        />
        <OfficialAuxPanelsHost
          snapshot={snap}
          localRobot={undefined}
          isSpectator
          onBigMapOpenChange={bigMapSpy}
        />
      </>,
    );
    const r3Card = container.querySelector('[data-roster-card="3"]');
    expect(r3Card).not.toBeNull();
    act(() => {
      r3Card!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-robot-context-menu]')).not.toBeNull();

    await pressEscape();
    expect(container.querySelector('[data-robot-context-menu]')).toBeNull();
    expect(useAppStore.getState().openOverlays.settings).toBe(false);

    act(() => {
      r3Card!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-robot-context-menu]')).not.toBeNull();
    act(() => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-robot-context-menu]')).toBeNull();

    // The map must consume the next Escape before the arena handler.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', code: 'KeyM', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-official-aux-panel="map"]')).not.toBeNull();
    expect(bigMapSpy).toHaveBeenLastCalledWith(true);

    await pressEscape();
    expect(container.querySelector('[data-official-aux-panel="map"]')).toBeNull();
    expect(bigMapSpy).toHaveBeenLastCalledWith(false);
    expect(useAppStore.getState().openOverlays.settings).toBe(false);
  });
});
