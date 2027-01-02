// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '@/store';
import { PlayerSettingsPanelView } from '@/ui/arena/PlayerSettingsPanelView';
import {
  click,
  createUiTestRoot,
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

describe('PlayerSettingsPanelView seat gating, official controls, and async apply', () => {
  it.each(['rmuc2027_7v7', 'lab_flat'] as const)('keeps aerial seats visible and disabled in %s', async (arenaId) => {
    const store = useAppStore.getState();
    store.setSelectedTeam('spectator');
    store.setArenaId(arenaId);
    const container = await mount(<PlayerSettingsPanelView isOpen onClose={vi.fn()} />);
    const seats = container.querySelector<HTMLSelectElement>('[data-login-seat-select]')!;
    for (const id of ['6', '106']) {
      const option = seats.querySelector<HTMLOptionElement>(`option[value="${id}"]`);
      expect(option?.disabled).toBe(true);
      expect(option?.textContent).toContain('暂未开放');
      expect(seats.value).not.toBe(id);
      act(() => {
        seats.value = id;
        seats.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(container.querySelector<HTMLButtonElement>('[data-login-logout-btn]')?.disabled).toBe(true);
    }
  });

  it('enforces sentry disable rule, renders 不限 for maxFps=0, keeps VSync read-only, and awaits async onApply', async () => {
    useAppStore.getState().patchLobbyRules({ allowManualSentryControl: false });
    useAppStore.getState().patchRenderQuality({ maxFps: 0 });
    useAppStore.getState().setSelectedTeam('spectator');
    useAppStore.getState().setSelectedRobotId(0);

    let rejectNext!: (err: Error) => void;
    const asyncApply = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectNext = reject;
        }),
    );
    const onClose = vi.fn();

    const container = await mount(
      <PlayerSettingsPanelView isOpen onClose={onClose} onApply={asyncApply} />,
    );

    const seatSelect = container.querySelector<HTMLSelectElement>('[data-login-seat-select]')!;
    const opt7 = Array.from(seatSelect.options).find((o) => o.value === '7');
    const opt107 = Array.from(seatSelect.options).find((o) => o.value === '107');
    expect(opt7?.disabled).toBe(true);
    expect(opt107?.disabled).toBe(true);
    expect(container.querySelector('[data-sentry-disabled-hint]')?.textContent).toContain(
      '房间已关闭手动操作哨兵',
    );

    const fpsSelect = container.querySelector<HTMLSelectElement>('select[aria-label="帧率设置"]')!;
    expect(fpsSelect.value).toBe('0');
    expect(fpsSelect.selectedOptions[0]?.textContent).toBe('不限');

    expect(container.querySelector('select[aria-label="垂直同步"]:disabled')).not.toBeNull();
    expect('vsync' in useAppStore.getState().renderQuality).toBe(false);
    expect(container.innerHTML).toContain('图传解码方式');

    await click(container.querySelector('[data-login-logout-btn]'));
    expect(asyncApply).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(useAppStore.getState().toastNotifications.some((t) => t.message.includes('已登录成功'))).toBe(false);

    await act(async () => {
      rejectNext(new Error('Request timed out'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(
      useAppStore.getState().toastNotifications.some((t) => t.kind === 'error' && t.message.includes('超时')),
    ).toBe(true);
    expect(useAppStore.getState().toastNotifications.some((t) => t.message.includes('已登录成功'))).toBe(false);

    const resolveApply = vi.fn().mockResolvedValue(undefined);
    await mount(<PlayerSettingsPanelView isOpen onClose={onClose} onApply={resolveApply} />);
    await act(async () => {
      container.querySelector('[data-login-logout-btn]')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(
      useAppStore.getState().toastNotifications.some((t) => t.kind === 'success' && t.message.includes('已登录成功')),
    ).toBe(true);
  });

  it('renders 2027 Heavy naming, performance dropdowns, official tooltips, and logged-in check icon', () => {
    const html = renderWithI18n(<PlayerSettingsPanelView isOpen onClose={() => {}} />);

    expect(html).toContain('R1 - 红 1 重装');
    expect(html).toContain('B1 - 蓝 1 重装');
    expect(html).not.toContain('英雄');
    expect(html).toContain('底盘类型');
    expect(html).toContain('发射机构类型');
    expect(html).toContain('一键重置所有设置项，请谨慎使用');
    expect(html).toContain('图传方向');
    expect(html).toContain('图传解码方式');
    expect(html).not.toContain('画质预设');
    expect(html).toContain('垂直同步');
    expect(html).toContain(
      '每局比赛需设置机器人性能，准备及自检阶段允许修改性能设置，比赛过程中不允许修改已有性能设置；若比赛前未手动选择，比赛开始后底盘和发射机构类型将被系统设置为指定类型',
    );
    expect(html).toContain('自定义客户端和官方客户端同时仅能通过一个来源生成发送给机器人的键鼠指令。');
    expect(html).toContain('data-login-check-icon');
  });
});
