// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearUserPreferences, patchUserPreferences } from '@/app/UserPreferencesStore';
import type { RoomMemberView } from '@/contracts';
import { useAppStore } from '@/store';
import { click, createUiTestRoot, setRangeValue } from '@/ui/__tests__/uiTestRoot';
import { PlayerSettingsPanelView, type PlayerVehicleConfig } from '../../PlayerSettingsPanelView';

const { mount, unmount } = createUiTestRoot();
const store = useAppStore.getState;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  clearUserPreferences();
  store().resetStore();
  useAppStore.setState({
    screen: 'arena', arenaId: 'rmuc2027_7v7', selectedTeam: 'spectator', selectedRobotId: 0,
  });
});

afterEach(async () => {
  await unmount();
  clearUserPreferences();
  store().resetStore();
  vi.unstubAllGlobals();
});

function chooseSeat(host: HTMLElement, robotId: number) {
  const seat = host.querySelector<HTMLSelectElement>('[data-login-seat-select]')!;
  act(() => {
    seat.value = String(robotId);
    seat.dispatchEvent(new Event('change', { bubbles: true }));
  });
  return seat;
}

describe('P-panel seat changes', () => {
  it('checks live occupancy without resetting the selected seat or player controls', async () => {
    const onApply = vi.fn();
    const host = await mount(<PlayerSettingsPanelView isOpen onApply={onApply} onClose={vi.fn()} />);
    const seat = chooseSeat(host, 103);
    const login = host.querySelector<HTMLButtonElement>('[data-login-logout-btn]')!;
    setRangeValue(host.querySelector('input[aria-label="控制灵敏度"]'), '81');

    const member: RoomMemberView = {
      uid: 'occupant', displayName: '蓝方选手', robotId: 103, role: 0, isOnline: true,
      profileId: store().selectedProfileId, isVerifiedIdentity: true, isReady: true, isAdmin: false,
      joinSeq: 2, connectionPath: 'direct', rttMs: 15, hasLocalEngine: false,
    };
    act(() => store().setRoomMembers([member]));
    expect(seat.value).toBe('103');
    expect(seat.selectedOptions[0].textContent).toContain(member.displayName);
    expect(login.disabled).toBe(true);
    act(() => store().setRoomMembers([{ ...member, role: 1 }]));
    expect(login.disabled).toBe(false);
    patchUserPreferences({ playerPrefs: { autoAimMode: 'both' } });
    await click(login);
    expect(onApply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      robotId: 103, team: 'blue', autoAimMode: 'both', sensitivity: 81,
    }));
  });

  it('prevents a second submission while pending and keeps the panel open after a declined result', async () => {
    let finish!: (ok: boolean) => void;
    const apply = vi.fn<(config: PlayerVehicleConfig) => Promise<boolean>>()
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(true);
    const onClose = vi.fn();
    const host = await mount(<PlayerSettingsPanelView isOpen onApply={apply} onClose={onClose} />);
    const login = host.querySelector<HTMLButtonElement>('[data-login-logout-btn]')!;
    chooseSeat(host, 4);
    await click(login);
    expect(login.disabled).toBe(true);
    await click(login);
    await click(host.querySelector('[data-player-settings-panel]'));
    expect(onClose).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledTimes(1);
    await act(async () => { finish(false); });
    expect(login.disabled).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(host.querySelector('[data-login-conflict-banner]')).toBeNull();
    await click(login);
    expect(apply).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('allows an existing sentry driver to log out after manual control is disabled', async () => {
    const selectSeat = vi.fn().mockResolvedValue(undefined);
    store().registerCommands({ selectSeat });
    store().patchLobbyRules({ allowManualSentryControl: false });
    useAppStore.setState({ selectedTeam: 'red', selectedRobotId: 7 });
    const onClose = vi.fn();
    const host = await mount(<PlayerSettingsPanelView isOpen onClose={onClose} />);
    chooseSeat(host, 7);
    const login = host.querySelector<HTMLButtonElement>('[data-login-logout-btn]')!;
    expect(login.textContent).toBe('登出');
    expect(login.disabled).toBe(false);
    await click(login);
    expect(selectSeat).toHaveBeenCalledExactlyOnceWith(0, 1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
