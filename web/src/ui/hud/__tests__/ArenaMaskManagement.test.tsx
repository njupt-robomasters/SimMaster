// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena/GlobalTopChromeView';
import { HudRoomPanel } from '@/ui/arena/HudRoomPanel';
import {
  clickEl, enterRoom, makeMembers, mountElement, rerender, setParticipant,
} from '@/ui/arena/__tests__/hudRoomFixture';
import { slowdownLabel } from '../scoreboard/SlowdownStatus';

const find = (selector: string) => document.querySelector<HTMLElement>(selector);
const roomTabs = () => [...document.querySelectorAll('[data-room-tab]')].map(el => el.getAttribute('data-room-tab'));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Room management while the competition feed is blocked', () => {
  it.each(['host', 'acting host', 'admin'] as const)('keeps settings and the permitted tabs available to a verified %s', role => {
    const [owner, guest, remote] = makeMembers();
    const self = role === 'host' ? owner : guest;
    setParticipant(self.uid, self.displayName);
    enterRoom([owner, { ...guest, isAdmin: role === 'admin' }, remote]);
    if (role === 'acting host') useAppStore.setState({ hostUid: guest.uid });
    const host = mountElement(<HudRoomPanel inline competitionBlocked />);
    const trigger = host.querySelector('[data-room-capsule-trigger]');
    expect(trigger?.textContent).not.toContain('HostRed3');
    clickEl(trigger);
    expect(roomTabs()).toEqual(['members', 'settings', 'formation']);
    expect(find('[data-room-tab="settings"]')?.dataset.tabActive).toBe('true');
    expect(find('[data-fairness-readonly-banner]')).toBeNull();
    expect(Boolean(find('[data-room-name-save]'))).toBe(role !== 'admin');
    expect(find('[data-room-fairness-section] button[role="tab"]:enabled')).not.toBeNull();
    clickEl(find('[data-room-tab="members"]'));
    expect(find('[data-member-batch-toolbar]')).not.toBeNull();
    expect(Boolean(find('[data-member-transfer-btn]'))).toBe(role !== 'admin');
    clickEl(find('[data-room-tab="formation"]'));
    expect(find('[data-room-formation-section]')).not.toBeNull();
    clickEl(trigger);
    clickEl(trigger);
    expect(find('[data-room-tab="settings"]')?.dataset.tabActive).toBe('true');
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(find('[data-room-popover]')).toBeNull();
  });

  it.each(['revoked', 'offline', 'unverified', 'absent'] as const)('removes management immediately when the admin becomes %s', reason => {
    const [owner, guest, remote] = makeMembers();
    setParticipant(guest.uid, guest.displayName);
    enterRoom([owner, { ...guest, isAdmin: true }, remote]);
    mountElement(<HudRoomPanel inline defaultExpanded competitionBlocked />);
    clickEl(find('[data-room-tab="members"]'));
    expect(find('[data-member-row]')).not.toBeNull();
    const changed = { ...guest, isAdmin: reason !== 'revoked', isOnline: reason !== 'offline', isVerifiedIdentity: reason !== 'unverified' };
    act(() => useAppStore.getState().setRoomMembers(reason === 'absent' ? [owner, remote] : [owner, changed, remote]));
    expect(roomTabs()).toEqual(['settings']);
    expect(find('[data-member-row]')).toBeNull();
    expect(find('[data-room-name-save]')).toBeNull();
    expect(find('[data-fairness-readonly-banner]')).not.toBeNull();
    expect(find('[data-room-fairness-section] button:enabled')).toBeNull();
  });

  it('reflows settings to fit the current CSS viewport below a transformed trigger', () => {
    const host = mountElement(<HudRoomPanel inline competitionBlocked />);
    const panel = host.querySelector<HTMLElement>('[data-hud-room-panel]')!;
    const rect = vi.spyOn(panel, 'getBoundingClientRect');
    rect.mockReturnValue(new DOMRect(8, 8, 112, 36));
    clickEl(host.querySelector('[data-room-capsule-trigger]'));
    const popover = find('[data-room-popover]')!;
    expect(popover.parentElement).toBe(document.body);
    expect(popover.classList.contains('z-[45]')).toBe(true);
    const scroll = find('[data-room-panel-scroll]')!;
    expect(scroll.contains(find('[data-room-header-row]'))).toBe(false);
    expect(scroll.classList.contains('overflow-auto')).toBe(true);
    for (const [width, height, dpr, split] of [
      [320, 480, 3, false], [800, 540, 2, false], [1280, 720, 1, true],
      [1366, 768, 2, true], [1920, 1080, 2, false], [3840, 2160, 1, false],
    ] as const) {
      vi.stubGlobal('innerWidth', width);
      vi.stubGlobal('innerHeight', height);
      vi.stubGlobal('devicePixelRatio', dpr);
      const left = width > 1600 ? 12 : 8;
      const triggerHeight = width > 1920 ? 52 : 36;
      rect.mockReturnValue(new DOMRect(left, 8, 112, triggerHeight));
      act(() => { window.dispatchEvent(new Event('resize')); });
      expect(popover.style.left).toBe(`${left}px`);
      expect(popover.style.top).toBe(`${14 + triggerHeight}px`);
      expect(popover.style.maxWidth).toBe(`calc(100vw - ${left + 12}px)`);
      expect(popover.style.maxHeight).toBe(`calc(100dvh - ${26 + triggerHeight}px)`);
      expect(popover.style.width).toBe(split ? '800px' : '460px');
      expect(scroll.contains(find('[data-room-multiplayer-section]'))).toBe(true);
      expect(scroll.contains(find('[data-room-fairness-section]'))).toBe(true);
    }
  });
});

it('lays out slowdown in the same column below the capsule and above open settings', () => {
  useAppStore.getState().setScreen('arena');
  const perf = { ...useAppStore.getState().perfStats, localRobotTimeScale: 0.72, worldTimeScale: 1 };
  const label = slowdownLabel({ ...perf, isLocalSlowdownActive: true });
  const host = mountElement(<GlobalTopChromeView slowdown={label} activePopover="graphics" />);
  const toolbar = find('[data-global-top-chrome]')!;
  const status = find('[data-slowdown-status]')!;
  expect(host.querySelectorAll('[data-slowdown-status]')).toHaveLength(1);
  expect(toolbar.classList.contains('flex-col')).toBe(true);
  expect(status.parentElement).toBe(toolbar);
  expect(status.previousElementSibling).toBe(find('[data-top-chrome-capsule]'));
  expect(status.nextElementSibling?.contains(find('[data-quick-graphics-popover]'))).toBe(true);
  expect(status.textContent).toBe('本机降速 0.72× · 世界时钟 1.00×');
  rerender(<GlobalTopChromeView slowdown={slowdownLabel({ ...perf, isLocalSlowdownActive: false })} />);
  expect(find('[data-slowdown-status]')).toBeNull();
});
