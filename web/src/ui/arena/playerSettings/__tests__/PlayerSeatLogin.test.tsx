// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearUserPreferences, patchUserPreferences } from '@/app/UserPreferencesStore';
import { MatchStage, type RoomMemberView } from '@/contracts';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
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

describe('2027 roster and performance selectors', () => {
  it.each([
    ['rmuc2027_7v7', [1, 3, 4, 6, 7, 101, 103, 104, 106, 107]],
    ['rmul2027_3v3', [1, 3, 7, 101, 103, 107]],
    ['rmul2027_1v1', [3, 103]],
  ] as const)('retains the %s roster while the asset catalog loads', async (arenaId, ids) => {
    const matchSnapshot = new RefereeEngine2027(arenaId).getSnapshot();
    useAppStore.setState({ arenaId, arenaCatalog: [], matchSnapshot });
    store().patchLobbyRules({ allowManualSentryControl: false });
    const host = await mount(<PlayerSettingsPanelView isOpen onClose={vi.fn()} />);
    const seat = host.querySelector<HTMLSelectElement>('[data-login-seat-select]')!;
    expect(Array.from(seat.options, (option) => Number(option.value))).toEqual(ids);
    for (const option of Array.from(seat.options)) {
      const role = Number(option.value) % 100;
      expect(option.disabled).toBe(role === 6 || role === 7);
    }
    const chassis = host.querySelector<HTMLSelectElement>('select[aria-label="底盘类型"]');
    if (arenaId === 'rmul2027_1v1') {
      expect(chassis).toBeNull();
      expect(host.querySelector<HTMLSelectElement>('select[aria-label="底盘功率上限"]')?.disabled).toBe(true);
    } else {
      expect(chassis?.disabled).toBe(false);
      chooseSeat(host, 1);
      expect(host.querySelector<HTMLSelectElement>('select[aria-label="42mm 热量上限"]')?.disabled).toBe(true);
      expect(host.querySelector('[aria-label="42mm发射机构类型"]')).toBeNull();
    }
  });

  it.each([
    [MatchStage.NotStarted, false], [MatchStage.Preparation, false], [MatchStage.SelfCheck, false],
    [MatchStage.Countdown5s, true], [MatchStage.Paused, true], [MatchStage.InProgress, true],
    [MatchStage.Settlement, true],
  ] as const)('enforces phase %i on direct change handlers as well as disabled controls', async (stage, locked) => {
    const snapshot = new RefereeEngine2027('rmuc2027_7v7').getSnapshot();
    useAppStore.setState({
      selectedTeam: 'red', selectedRobotId: 3,
      matchSnapshot: { ...snapshot, stage, pausedFromStage: MatchStage.SelfCheck },
    });
    const onPerformanceChange = vi.fn();
    const host = await mount(<PlayerSettingsPanelView isOpen onClose={vi.fn()} onPerformanceChange={onPerformanceChange} />);
    for (const label of ['底盘类型', '17mm发射机构类型']) {
      const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
      expect(select.disabled).toBe(locked);
      act(() => {
        select.selectedIndex = 1;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }
    expect(onPerformanceChange).toHaveBeenCalledTimes(locked ? 0 : 2);
  });

  it('does not persist or apply a priority while a custom performance override is active', async () => {
    const snapshot = new RefereeEngine2027('rmuc2027_7v7').getSnapshot();
    const robots = snapshot.robots.map((r) => ({ ...r, hasCustomPerformanceOverride: true }));
    useAppStore.setState({ selectedTeam: 'red', selectedRobotId: 3, matchSnapshot: { ...snapshot, robots } });
    const performance = vi.fn();
    const host = await mount(<PlayerSettingsPanelView isOpen onClose={vi.fn()} onPerformanceChange={performance} />);
    expect(host.querySelector('[aria-label="底盘类型"]')).toBeNull();
    expect(host.querySelector('[aria-label="17mm发射机构类型"]')).toBeNull();
    expect(performance).not.toHaveBeenCalled();
  });
});
