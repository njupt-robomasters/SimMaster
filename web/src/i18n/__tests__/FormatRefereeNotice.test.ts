// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { MatchStage } from '@/contracts';
import {
  bindMultiplayerStoreSync,
  formatMultiplayerErrorToast,
  registerRuntimeCommands,
} from '@/app/runtime/RuntimeCommandRegistrar';
import { versionMismatch } from '@/net/SimpleRoomCore';
import { BUILTIN_FALLBACK_ZH } from '@/i18n/fallbackDictionary';
import { formatParticipantNotice, formatRefereeNotice, formatRefereeRobotLabel } from '@/i18n/formatRefereeNotice';
import { WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import {
  TOAST_ARENA_TEXT_HEX,
  TOAST_SEMANTIC_HEX,
  ToastStack,
} from '@/ui/common/ToastStack';

const RAW_SLUG_RE =
  /\b(set[_-]|adjust[_-]|edit[_-]|wheel_leg|tunnel_sentry|rmuc2027|rmul2027|outpost|force_login|teleport_spawn|reset_robot|yellow-card|red-card|revive-all|eject-all|yellow-both)\b/i;

describe('formatRefereeNotice — Concrete Referee Under-Gold Notices', () => {
  it('formats all robot adjustment commands with exact target robot name and adjusted value (ZH & EN)', () => {
    const zhCases: Array<{
      args: [string, number | undefined, number | undefined];
      expected: string;
      kind: 'info' | 'success' | 'warning' | 'error';
      dedupeKey: string;
    }> = [
      { args: ['set_hp', 3, 180], expected: '裁判指令：红 3 步兵 血量已调至 180', kind: 'info', dedupeKey: 'referee:hp:3' },
      { args: ['set-robot-hp', 103, 95], expected: '裁判指令：蓝 3 步兵 血量已调至 95', kind: 'info', dedupeKey: 'referee:hp:103' },
      { args: ['set_max_hp', 3, 220], expected: '裁判指令：红 3 步兵 血量上限已调至 220', kind: 'info', dedupeKey: 'referee:max-hp:3' },
      { args: ['set-robot-max-hp', 101, 450], expected: '裁判指令：蓝 1 重装 血量上限已调至 450', kind: 'info', dedupeKey: 'referee:max-hp:101' },
      { args: ['set_power_limit', 3, 65], expected: '裁判指令：红 3 步兵 底盘功率已调至 65 W', kind: 'info', dedupeKey: 'referee:power:3' },
      { args: ['set-robot-power', 107, 100], expected: '裁判指令：蓝 7 哨兵 底盘功率已调至 100 W', kind: 'info', dedupeKey: 'referee:power:107' },
      { args: ['set-heat-limit', 3, 300], expected: '裁判指令：红 3 步兵 热量上限已调至 300', kind: 'info', dedupeKey: 'referee:heat-limit:3' },
      { args: ['set_heat_limit', 103, 420], expected: '裁判指令：蓝 3 步兵 热量上限已调至 420', kind: 'info', dedupeKey: 'referee:heat-limit:103' },
      { args: ['set-cooling-rate', 3, 60], expected: '裁判指令：红 3 步兵 冷却速率已调至 60 /s', kind: 'info', dedupeKey: 'referee:cooling-rate:3' },
      { args: ['set_cooling_rate', 101, 45], expected: '裁判指令：蓝 1 重装 冷却速率已调至 45 /s', kind: 'info', dedupeKey: 'referee:cooling-rate:101' },
      { args: ['set-cooling', 3, 0], expected: '裁判指令：红 3 步兵 冷却速率已调至 0 /s', kind: 'info', dedupeKey: 'referee:cooling-rate:3' },
      { args: ['set-level', 3, 5], expected: '裁判指令：红 3 步兵 等级已调至 Lv.5（血量回满）', kind: 'info', dedupeKey: 'referee:level:3' },
      { args: ['set-robot-level', 1, 10], expected: '裁判指令：红 1 重装 等级已调至 Lv.10（血量回满）', kind: 'info', dedupeKey: 'referee:level:1' },
      { args: ['yellow-card', 3, undefined], expected: '裁判指令：红 3 步兵 已判罚黄牌', kind: 'warning', dedupeKey: 'referee:card:3' },
      { args: ['red-card', 3, undefined], expected: '裁判指令：红 3 步兵 已红牌罚下', kind: 'warning', dedupeKey: 'referee:card:3' },
      { args: ['red-card', 104, undefined], expected: '裁判指令：蓝 4 步兵 已红牌罚下', kind: 'warning', dedupeKey: 'referee:card:104' },
      { args: ['revive', 3, undefined], expected: '裁判指令：已复活 红 3 步兵', kind: 'success', dedupeKey: 'referee:revive:3' },
      { args: ['revive', 103, undefined], expected: '裁判指令：已复活 蓝 3 步兵', kind: 'success', dedupeKey: 'referee:revive:103' },
      { args: ['reset_robot', 3, undefined], expected: '裁判指令：已重置 红 3 步兵', kind: 'info', dedupeKey: 'referee:reset:3' },
      { args: ['force_login_robot', 3, undefined], expected: '裁判指令：已强制上线 红 3 步兵', kind: 'success', dedupeKey: 'referee:login:3' },
      { args: ['teleport_spawn', 3, undefined], expected: '裁判指令：红 3 步兵 已回出生点', kind: 'info', dedupeKey: 'referee:spawn:3' },
      { args: ['teleport-spawn', 103, undefined], expected: '裁判指令：蓝 3 步兵 已回出生点', kind: 'info', dedupeKey: 'referee:spawn:103' },
    ];

    for (const c of zhCases) {
      const res = formatRefereeNotice(c.args[0], c.args[1], c.args[2], { language: 'zh-CN' });
      expect(res).not.toBeNull();
      expect(res!.message).toBe(c.expected);
      expect(res!.kind).toBe(c.kind);
      expect(res!.dedupeKey).toBe(c.dedupeKey);
      expect(res!.message).not.toMatch(RAW_SLUG_RE);
      expect(res!.message).not.toContain('已执行裁判指令');
    }

    // English parity
    expect(formatRefereeNotice('set-robot-hp', 3, 180, { language: 'en-US' })?.message).toBe(
      'Referee: Red 3 Infantry HP set to 180',
    );
    expect(formatRefereeNotice('set-robot-power', 103, 65, { language: 'en-US' })?.message).toBe(
      'Referee: Blue 3 Infantry chassis power set to 65 W',
    );
    expect(formatRefereeNotice('set-heat-limit', 3, 300, { language: 'en-US' })?.message).toBe(
      'Referee: Red 3 Infantry heat limit set to 300',
    );
    expect(formatRefereeNotice('set-cooling-rate', 3, 60, { language: 'en-US' })?.message).toBe(
      'Referee: Red 3 Infantry cooling rate set to 60 /s',
    );
    expect(formatRefereeNotice('set-robot-level', 3, 5, { language: 'en-US' })?.message).toBe(
      'Referee: Red 3 Infantry level set to Lv.5 (HP restored to full)',
    );
    expect(formatRefereeNotice('revive', 3, undefined, { language: 'en-US' })?.message).toBe(
      'Referee: Revived Red 3 Infantry',
    );
    expect(formatRefereeRobotLabel(7, false)).toBe('红 7 哨兵');
    expect(formatRefereeRobotLabel(101, true)).toBe('Blue 1 Hero');
  });

  it('formats all team, field inline edit, and match flow commands without vague copy or raw slugs', () => {
    const cases: Array<[string, number | undefined, number | undefined, string, string]> = [
      ['set-red-base-hp', undefined, 5000, '裁判指令：红方基地血量已调至 5000', 'referee:base-hp:red'],
      ['set-blue-base-hp', undefined, 3200, '裁判指令：蓝方基地血量已调至 3200', 'referee:base-hp:blue'],
      ['set-red-outpost-hp', undefined, 750, '裁判指令：红方前哨站血量已调至 750', 'referee:outpost-hp:red'],
      ['set-blue-outpost-hp', undefined, 500, '裁判指令：蓝方前哨站血量已调至 500', 'referee:outpost-hp:blue'],
      ['set-red-gold', undefined, 600, '裁判指令：红方金币已调至 600', 'referee:gold:red'],
      ['set-blue-gold', undefined, 450, '裁判指令：蓝方金币已调至 450', 'referee:gold:blue'],
      ['set-match-time', undefined, 180, '裁判指令：比赛剩余时间已调至 3:00', 'referee:match-time'],
      ['set-match-time', undefined, 65, '裁判指令：比赛剩余时间已调至 1:05', 'referee:match-time'],
      ['set-red-control', undefined, 50, '裁判指令：红方控制度已调至 50', 'referee:control:red'],
      ['set-blue-control', undefined, 120, '裁判指令：蓝方控制度已调至 120', 'referee:control:blue'],
      ['set-red-score', undefined, 2, '裁判指令：红方胜场已调至 2', 'referee:score:red'],
      ['set-rounds', 2, 3, '裁判指令：比赛局数已调至 第 2/3 局', 'referee:rounds'],
      ['start', undefined, undefined, '裁判指令：已进入准备阶段', 'referee:match-stage'],
      ['self-check', undefined, undefined, '裁判指令：已进入 15 秒自检阶段', 'referee:match-stage'],
      ['countdown-5s', undefined, undefined, '裁判指令：已进入 5 秒倒计时', 'referee:match-stage'],
      ['skip-to-match', undefined, undefined, '裁判指令：已直接开始比赛', 'referee:match-stage'],
      ['pause', undefined, undefined, '裁判指令：已暂停比赛', 'referee:match-stage'],
      ['resume', undefined, undefined, '裁判指令：已恢复比赛', 'referee:match-stage'],
      ['reset', undefined, undefined, '裁判指令：已重置比赛', 'referee:match-stage'],
      ['abort', undefined, 2, '裁判指令：已判定红方负', 'referee:match-stage'],
      ['abort', undefined, 1, '裁判指令：已判定蓝方负', 'referee:match-stage'],
      ['abort', undefined, 0, '裁判指令：已中止比赛', 'referee:match-stage'],
      ['yellow-both', undefined, undefined, '裁判指令：已向双方判罚黄牌', 'referee:batch-penalty'],
      ['revive-all', undefined, undefined, '裁判指令：已复活全部战车', 'referee:batch-penalty'],
      ['eject-all', undefined, undefined, '裁判指令：已罚下全部战车', 'referee:batch-penalty'],
      ['set-base-shield', 1, 1, '裁判指令：红方基地护盾已开启', 'referee:base-shield:red'],
      ['set-base-shield', 2, 0, '裁判指令：蓝方基地护盾已关闭', 'referee:base-shield:blue'],
      ['destroy-outpost', 2, undefined, '裁判指令：已摧毁蓝方前哨站', 'referee:outpost-hp:blue'],
      ['trigger-rune-large', 1, undefined, '裁判指令：已触发红方大能量机关', 'referee:power-rune'],
    ];

    for (const [action, targetId, value, expectedMsg, expectedKey] of cases) {
      const res = formatRefereeNotice(action, targetId, value, { language: 'zh-CN' });
      expect(res, `action=${action}`).not.toBeNull();
      expect(res!.message).toBe(expectedMsg);
      expect(res!.dedupeKey).toBe(expectedKey);
      expect(res!.message).not.toMatch(RAW_SLUG_RE);
      expect(res!.message).not.toMatch(/[A-Za-z]{4,}/);
    }
  });

  it('never announces a referee command that neither the simulator nor the room accepts', () => {
    for (const action of [
      'unknown-bogus-slug', 'eject-robot', 'revive-robot', 'both-yellow', 'return-spawn',
      'start-prep', 'verdict', 'edit-match-time', 'edit-red-base-hp', 'edit-blue-gold',
    ]) {
      expect(formatRefereeNotice(action, 3, 10), action).toBeNull();
    }
  });
});

describe('Strict 4-level semantic color policy across toasts & notices', () => {
  beforeEach(() => {
    useAppStore.getState().resetStore();
    useAppStore.getState().setLanguage('zh-CN');
  });

  it('NEVER uses Red (error) for Red-team operational notices — uses Blue (info) instead', () => {
    const redTeamNotices = [
      formatRefereeNotice('set-robot-hp', 3, 180),
      formatRefereeNotice('set-robot-max-hp', 1, 300),
      formatRefereeNotice('set-robot-power', 3, 65),
      formatRefereeNotice('set-heat-limit', 3, 300),
      formatRefereeNotice('set-cooling-rate', 3, 60),
      formatRefereeNotice('set-robot-level', 3, 4),
      formatRefereeNotice('set-red-base-hp', undefined, 5000),
      formatRefereeNotice('set-red-outpost-hp', undefined, 500),
      formatRefereeNotice('set-red-gold', undefined, 600),
      formatRefereeNotice('set-red-control', undefined, 50),
      formatRefereeNotice('set-red-score', undefined, 1),
      formatRefereeNotice('reset-robot', 3),
      formatRefereeNotice('teleport-spawn', 3),
    ];

    for (const notice of redTeamNotices) {
      expect(notice).not.toBeNull();
      expect(notice!.kind).toBe('info');
    }

    // Verify ToastStack renders Red-team info toast in Blue (#38B6FF / #7CE0FF), NEVER Red (#E95661),
    // and renders all 4 semantic kinds with their exact visual palette.
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useAppStore.getState().setScreen('arena');
    useAppStore.getState().pushToast('info', '红方基地血量已调至 5000', 3000, 'referee:base-hp:red');
    useAppStore.getState().pushToast('success', '红 3 步兵 已复活', 3000, 'referee:revive:3');
    useAppStore.getState().pushToast('warning', '红 3 步兵 已判罚红牌罚下', 3000, 'referee:card:3');
    useAppStore.getState().pushToast('error', '房间连接已断开，请检查网络或重新加入', 4000, 'room:disconnect');

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => {
      root.render(React.createElement(ToastStack));
    });

    const redTeamInfoEl = host.querySelector<HTMLElement>('[data-toast-kind="info"]');
    expect(redTeamInfoEl).not.toBeNull();
    expect(redTeamInfoEl!.textContent).toContain('红方基地血量已调至 5000');
    expect(redTeamInfoEl!.innerHTML).toContain('rgb(124, 224, 255)'); // #7CE0FF Blue text
    expect(redTeamInfoEl!.innerHTML).not.toContain('rgb(255, 162, 170)'); // NEVER Red text
    expect(redTeamInfoEl!.innerHTML).not.toContain(TOAST_SEMANTIC_HEX.error);
    expect(TOAST_SEMANTIC_HEX.info).toBe('#38B6FF');
    expect(TOAST_ARENA_TEXT_HEX.info).toBe('#7CE0FF');

    const successEl = host.querySelector<HTMLElement>('[data-toast-kind="success"]');
    expect(successEl?.textContent).toContain('红 3 步兵 已复活');
    expect(successEl?.innerHTML).toContain('rgb(122, 240, 170)'); // #7AF0AA Green

    const warningEl = host.querySelector<HTMLElement>('[data-toast-kind="warning"]');
    expect(warningEl?.textContent).toContain('红 3 步兵 已判罚红牌罚下');
    expect(warningEl?.innerHTML).toContain('rgb(253, 224, 141)'); // #FDE08D Yellow/Amber

    const errorEl = host.querySelector<HTMLElement>('[data-toast-kind="error"]');
    expect(errorEl?.textContent).toContain('房间连接已断开');
    expect(errorEl?.innerHTML).toContain('rgb(255, 162, 170)'); // #FFA2AA Red

    act(() => {
      root.unmount();
    });
    host.remove();
  });

  it('uses Yellow/Amber (warning) for penalties, negative/cautionary & rejected actions, and reserves Red (error) strictly for disconnects & critical errors', () => {
    // Yellow/Amber (`warning`) for penalties, pauses, verdicts, destructive ops
    const warningNotices = [
      formatRefereeNotice('yellow-card', 3),
      formatRefereeNotice('red-card', 3),
      formatRefereeNotice('yellow-both'),
      formatRefereeNotice('eject-all'),
      formatRefereeNotice('pause'),
      formatRefereeNotice('abort', undefined, 2),
      formatRefereeNotice('abort', undefined, 0),
      formatRefereeNotice('destroy-outpost', 1),
      formatRefereeNotice('overpower', 3),
    ];
    for (const notice of warningNotices) {
      expect(notice).not.toBeNull();
      expect(notice!.kind).toBe('warning');
    }

    // Green (`success`) for restorative/positive outcomes
    const successNotices = [
      formatRefereeNotice('revive', 3),
      formatRefereeNotice('revive-all'),
      formatRefereeNotice('force-login-robot', 3),
      formatRefereeNotice('skip-to-match'),
      formatRefereeNotice('resume'),
    ];
    for (const notice of successNotices) {
      expect(notice).not.toBeNull();
      expect(notice!.kind).toBe('success');
    }

    // Rejected/denied room actions -> Yellow (`warning`)
    for (const message of ['房间密码错误', '房间已关闭加入', versionMismatch('9.9.9')]) {
      expect(formatMultiplayerErrorToast(message)).toEqual({ kind: 'warning', message });
    }
    expect(formatMultiplayerErrorToast('SEAT_REJECTED_OCCUPIED:3').kind).toBe('warning');
    expect(formatMultiplayerErrorToast('SEAT_REJECTED_OCCUPIED:3').message).toBe(
      '红 3 步兵 席位已被其他选手占用',
    );
    expect(formatMultiplayerErrorToast('SEAT_REJECTED_OCCUPIED:#103').kind).toBe('warning');
    expect(formatMultiplayerErrorToast('SEAT_REJECTED_OCCUPIED:#103').message).toBe(
      '蓝 3 步兵 席位已被其他选手占用',
    );
    for (const message of ['暂时无法连接房主', '无法连接信令服务器']) {
      expect(formatMultiplayerErrorToast(message)).toEqual({ kind: 'error', message });
    }
    expect(BUILTIN_FALLBACK_ZH['web.recovery.host']).toBe('暂时无法连接房主');
    expect(BUILTIN_FALLBACK_ZH['web.recovery.signal']).toBe('无法连接信令服务器');
  });
});

describe('pushToast dedupeKey coalescing & RuntimeCommandRegistrar referee integration', () => {
  beforeEach(() => {
    useAppStore.getState().resetStore();
    useAppStore.getState().setLanguage('zh-CN');
  });

  it('coalesces 10 rapid HP adjustments with identical dedupeKey into 1 updated toast in place', () => {
    const store = useAppStore.getState();
    let firstId = '';

    for (let i = 1; i <= 10; i++) {
      const nextHp = 200 - i * 15;
      const id = store.pushToast('info', `红 3 步兵 血量已调至 ${nextHp}`, 3000, 'referee:hp:3');
      if (i === 1) firstId = id;
      expect(id).toBe(firstId);
    }

    const toasts = useAppStore.getState().toastNotifications;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].id).toBe(firstId);
    expect(toasts[0].message).toBe('红 3 步兵 血量已调至 50');
    expect(toasts[0].dedupeKey).toBe('referee:hp:3');

    // Different dedupeKey stays separate without clobbering HP toast
    store.pushToast('info', '红 3 步兵 底盘功率已调至 65 W', 3000, 'referee:power:3');
    expect(useAppStore.getState().toastNotifications).toHaveLength(2);
  });

  it('emits exact clamped values & coalesces rapid commands via RuntimeCommandRegistrar (Solo/Host & Guest Admin)', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 3,
    });
    onTestFinished(() => session.dispose());
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3, 1);

    let mpSnap = {
      roomCode: null as string | null,
      status: 'idle' as 'idle' | 'connected',
      isHost: false,
      rules: useAppStore.getState().lobbyRules,
    };
    const sendRefereeCommandIntent = vi.fn(() => true);

    registerRuntimeCommands({
      session,
      assets: {} as never,
      multiplayer: {
        getSnapshot: () => mpSnap,
        sendRefereeCommandIntent,
        getAuthorityFence: () => ({ metaRevision: 1, arenaEpoch: 1 }),
        publishAuthoritativeMatchTick: vi.fn(),
        bumpArenaEpoch: vi.fn(),
      } as never,
      engineBridge: {} as never,
      registerCustomPackage: () => {},
      switchArenaPreview: async () => {},
      startSoloSession: async () => {},
      joinRoomByCode: async () => {},
    });

    const cmds = useAppStore.getState().commands;

    // 1. Solo rapid 5x HP stepper (-20 each from 200 -> 100) coalesces to 1 exact Blue info toast
    for (let i = 0; i < 5; i++) {
      cmds.applyRefereeCommand?.('adjust_hp', 3, -20);
    }
    let toasts = useAppStore.getState().toastNotifications;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].kind).toBe('info');
    expect(toasts[0].message).toBe('裁判指令：红 3 步兵 血量已调至 100');

    // 2. Clamped value reflects real post-execution maxHp/powerLimit
    cmds.applyRefereeCommand?.('set_hp', 3, 9999);
    toasts = useAppStore.getState().toastNotifications;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].message).toBe('裁判指令：红 3 步兵 血量已调至 200');

    // 3. Scoreboard inline edit emits single exact Blue info toast (zero duplicate, never Red for Red team)
    useAppStore.getState().clearToasts();
    cmds.editScoreboardField?.('red-gold', 600);
    toasts = useAppStore.getState().toastNotifications;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].kind).toBe('info');
    expect(toasts[0].message).toBe('裁判指令：红方金币已调至 600');

    // 4. Match time & pause-toggle exact feedback
    useAppStore.getState().clearToasts();
    cmds.applyRefereeCommand?.('skip-to-match');
    cmds.applyRefereeCommand?.('set-match-time', undefined, 180);
    toasts = useAppStore.getState().toastNotifications;
    expect(toasts.map((t) => t.message)).toEqual([
      '裁判指令：已直接开始比赛',
      '裁判指令：比赛剩余时间已调至 3:00',
    ]);
    expect(toasts.map((t) => t.kind)).toEqual(['success', 'info']);
    expect(session.getLatestMatchSnapshot().stage).toBe(MatchStage.InProgress);

    // Pause during Settlement is a no-op and must not emit a misleading "Match paused" toast.
    expect(
      formatRefereeNotice('pause', undefined, undefined, {
        snapshot: { ...session.getLatestMatchSnapshot(), stage: MatchStage.Settlement },
        language: 'zh-CN',
      }),
    ).toBeNull();
    expect(
      formatRefereeNotice('resume', undefined, undefined, {
        snapshot: { ...session.getLatestMatchSnapshot(), stage: MatchStage.InProgress },
        preSnapshot: { ...session.getLatestMatchSnapshot(), stage: MatchStage.InProgress },
        language: 'zh-CN',
      }),
    ).toBeNull();

    // 5. Multiplayer Guest Admin routes command intent & displays exact predicted notice
    // (`skip-to-match` resets 7V7 starting gold to official 800, so +150 -> 950)
    useAppStore.getState().clearToasts();
    mpSnap = { ...mpSnap, roomCode: '123456', status: 'connected', isHost: false };
    sendRefereeCommandIntent.mockReturnValueOnce(false);
    cmds.applyRefereeCommand?.('red-card', 103);
    expect(sendRefereeCommandIntent).toHaveBeenCalledWith('red-card', 103, undefined);
    expect(useAppStore.getState().toastNotifications).toHaveLength(0);
    cmds.applyRefereeCommand?.('set_power_limit', 103, 65);
    cmds.applyRefereeCommand?.('add-gold', 1, 150);
    expect(sendRefereeCommandIntent).toHaveBeenCalledWith('set_power_limit', 103, 65);
    expect(sendRefereeCommandIntent).toHaveBeenCalledWith('add-gold', 1, 150);
    toasts = useAppStore.getState().toastNotifications;
    expect(toasts.map((t) => t.message)).toEqual([
      '裁判指令：蓝 3 步兵 底盘功率已调至 65 W',
      '裁判指令：红方金币已调至 950',
    ]);
    expect(toasts.every((t) => t.kind === 'info')).toBe(true);

    // 6. Language switch to en-US emits crisp English concrete notices
    useAppStore.getState().setLanguage('en-US');
    useAppStore.getState().clearToasts();
    cmds.applyRefereeCommand?.('set_hp', 3, 180);
    expect(useAppStore.getState().toastNotifications[0]?.message).toBe(
      'Referee: Red 3 Infantry HP set to 180',
    );
    expect(useAppStore.getState().toastNotifications[0]?.kind).toBe('info');
  });

  it('notifies remaining members when an online participant voluntarily leaves, without duplicating offline eviction', () => {
    expect(formatParticipantNotice({ robotId: 3, displayName: 'Alice', kind: 'left' }, 'zh-CN')).toBe(
      '红 3 步兵 · Alice 已离开房间',
    );
    expect(formatParticipantNotice({ robotId: 0, displayName: 'Bob', kind: 'left' }, 'zh-CN')).toBe(
      'Bob 已离开房间',
    );
    expect(formatParticipantNotice({ robotId: 103, displayName: 'Alice', kind: 'left' }, 'en-US')).toBe(
      'Blue 3 Infantry · Alice left the room',
    );

    const listeners: Array<(snap: unknown) => void> = [];
    const baseMember = (uid: string, name: string, robotId: number, isOnline = true) => ({
      uid, displayName: name, role: robotId > 0 ? 0 : 1, robotId, isOnline,
      isAdmin: false, isReady: false, isVerifiedIdentity: true, joinSeq: 1,
      hasLocalEngine: false, connectionPath: 'ipv4', rttMs: 30,
    });
    const makeSnap = (members: ReturnType<typeof baseMember>[]) => ({
      roomCode: '123456', shareCode: '123456', roomName: 'Test', status: 'hosting',
      arenaId: 'rmuc2027_7v7', venueId: 'shenzhen_bay_sports_center_gymnasium', format: '7v7',
      isHost: true, hostUid: 'self', ownerUid: 'self', epoch: 1, metaRevision: 1, arenaEpoch: 1,
      hasPassword: false, allowJoin: true, publicVisible: true,
      rules: useAppStore.getState().lobbyRules, directory: [], members,
      localConnectionPath: 'local-host', connectionNotice: null, lastError: null,
      seatEligibility: { canJoinCombatSeat: true },
    });

    let snap = makeSnap([
      baseMember('self', 'Host', 3, true),
      baseMember('alice', 'Alice', 103, true),
      baseMember('bob', 'Bob', 0, false),
    ]);
    bindMultiplayerStoreSync({
      getSelfPeerId: () => 'self',
      getSnapshot: () => snap,
      subscribe: (fn: (s: unknown) => void) => { listeners.push(fn); return () => {}; },
    } as never);

    // Voluntary leave of online Alice + 10s auto-eviction of already-offline Bob
    snap = makeSnap([baseMember('self', 'Host', 3, true)]);
    listeners.forEach(fn => fn(snap));

    const toasts = useAppStore.getState().toastNotifications;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].kind).toBe('info');
    expect(toasts[0].message).toBe('蓝 3 步兵 · Alice 已离开房间');
    expect(toasts[0].dedupeKey).toBe('room:leave:alice');
  });
});
