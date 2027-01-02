// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LOBBY_RULES,
  getDefaultLobbyRulesForMode,
  type ArenaId,
} from '@/contracts';
import { APP_VERSION } from '@/net/ProtoCodec';
import { useAppStore } from '@/store';
import { HudRoomPanel } from '@/ui/arena/HudRoomPanel';
import { RoomFairnessSection } from '@/ui/arena/room/RoomFairnessSection';
import { RoomMembersAndAdminsSection } from '@/ui/arena/room/RoomMembersAndAdminsSection';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import { SoloSetupPanel } from '@/ui/panels/SoloSetupPanel';
import {
  click,
  createUiTestRoot,
  makeRoomEntry,
  makeRoomMember,
  makeTestIdentity,
  mockNavigatorLanguage,
  renderWithI18n,
  resetAppStore,
} from '@/test';

const { mount, unmount } = createUiTestRoot();
let restoreLanguage: (() => void) | null = null;

const SAMPLE_ROOM = makeRoomEntry({
  protocolVersion: APP_VERSION,
  roomCode: '882027',
  roomName: '战术训练房',
  format: '7V7',
  memberCount: 3,
  hasPassword: false,
});

const SAMPLE_MEMBERS = [
  makeRoomMember({
    uid: '1000-0000-0001',
    joinSeq: 1,
    displayName: 'HostAce',
    robotId: 3,
    isAdmin: true,
    connectionPath: 'local-host',
    rttMs: 0,
    hasLocalEngine: true,
  }),
  makeRoomMember({
    uid: '1000-0000-0002',
    joinSeq: 2,
    displayName: 'AdminTwo',
    robotId: 4,
    isAdmin: true,
    connectionPath: 'lan',
    rttMs: 12,
  }),
  makeRoomMember({
    uid: '1000-0000-0003',
    joinSeq: 3,
    displayName: 'GuestThree',
    role: 1,
    robotId: 0,
    isReady: false,
    isAdmin: false,
    connectionPath: 'ipv4',
    rttMs: 24,
  }),
];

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

describe('Room fairness defaults, rule ordering, and member management controls', () => {
  const allArenas: ArenaId[] = ['rmuc2027_7v7', 'rmul2027_3v3', 'rmul2027_1v1', 'lab_flat'];

  it('provides consistent Solo and Multiplayer default fairness rules across all 4 arenas', () => {
    expect(DEFAULT_LOBBY_RULES).toEqual(getDefaultLobbyRulesForMode('rmuc2027_7v7', false));
    for (const arenaId of allArenas) {
      const solo = getDefaultLobbyRulesForMode(arenaId, false);
      expect(solo).toEqual({
        allowDirectControl: true,
        allowManualSentryControl: true,
        allowRobotUpright: true,
        assistInfoEnhanced: true,
        allowDebugMode: false,
      });
      expect(getDefaultLobbyRulesForMode(arenaId, true)).toEqual(solo);
    }
  });

  it('applies default rules cleanly when toggling Solo/Multiplayer and switching arenas in SoloSetupPanel', async () => {
    const container = await mount(<SoloSetupPanel />);
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmuc2027_7v7', false));

    const openMatchTab =
      Array.from(container.querySelectorAll('button[role="tab"]')).find(
        (b) => b.textContent?.trim() === '开放联机',
      ) ?? null;
    await click(openMatchTab);
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmuc2027_7v7', true));
    expect(useAppStore.getState().lobbyRules.assistInfoEnhanced).toBe(true);

    const clickArena = (label: string) => {
      const btn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(label)) ?? null;
      return click(btn);
    };
    await clickArena('RMUL 2027 3V3 赛场');
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmul2027_3v3', true));

    await clickArena('RMUL 2027 1V1 赛场');
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmul2027_1v1', true));

    await clickArena('实验平地');
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('lab_flat', true));

    const soloTab =
      Array.from(container.querySelectorAll('button[role="tab"]')).find(
        (b) => b.textContent?.trim() === '关闭联机',
      ) ?? null;
    await click(soloTab);
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('lab_flat', false));
    expect(useAppStore.getState().lobbyRules.assistInfoEnhanced).toBe(true);
  });

  it('renders identical control rule order in SoloSetupPanel and RoomFairnessSection', async () => {
    const expectedOrder = ['允许游戏直控', '哨兵手动控制', '允许一键扶正', '辅助信息增强'];

    const soloEl = await mount(<SoloSetupPanel />);
    const soloText = soloEl.querySelector('[data-fairness-container]')!.textContent ?? '';
    expect(soloText).toContain('控制规则');
    const soloIndices = expectedOrder.map((label) => soloText.indexOf(label));
    expect(soloIndices.every((i) => i >= 0)).toBe(true);
    for (let i = 1; i < soloIndices.length; i += 1) {
      expect(soloIndices[i]).toBeGreaterThan(soloIndices[i - 1]);
    }
    await unmount();

    const roomEl = await mount(
      <RoomFairnessSection
        arenaId="rmuc2027_7v7"
        rules={getDefaultLobbyRulesForMode('rmuc2027_7v7', true)}
        canManageRoom
        onArenaChange={() => {}}
        onRulePatch={() => {}}
      />,
    );
    const roomText = roomEl.textContent ?? '';
    expect(roomText).toContain('控制规则');
    const roomIndices = expectedOrder.map((label) => roomText.indexOf(label));
    expect(roomIndices.every((i) => i >= 0)).toBe(true);
    for (let i = 1; i < roomIndices.length; i += 1) {
      expect(roomIndices[i]).toBeGreaterThan(roomIndices[i - 1]);
    }
  });

  it('uses 创建房间 terminology in MainMenuPanel and SoloSetupPanel and concise removal tooltips in RoomMembersAndAdminsSection', async () => {
    const menuEl = await mount(<MainMenuPanel readSplashText={async () => '赛场见'} />);
    expect(menuEl.textContent).toContain('选择赛场 · 单机或创建房间');
    await unmount();

    const soloEl = await mount(<SoloSetupPanel />);
    const openMatchTab =
      Array.from(soloEl.querySelectorAll('button[role="tab"]')).find(
        (b) => b.textContent?.trim() === '开放联机',
      ) ?? null;
    await click(openMatchTab);
    expect(soloEl.textContent).toContain('创建房间并加入');

    const roomHtml = renderWithI18n(
      <RoomMembersAndAdminsSection
        members={[SAMPLE_MEMBERS[0]]}
        selfUid={SAMPLE_MEMBERS[0].uid}
        hostUid={SAMPLE_MEMBERS[0].uid}
        ownerUid={SAMPLE_MEMBERS[0].uid}
        isLocalHost
        isLocalAdmin
        remarkDraft=""
        onRemarkDraftChange={() => {}}
        onSaveRemark={() => {}}
        onToggleAdmin={() => {}}
        onTransferHost={() => {}}
        onKickMember={() => {}}
      />,
    );
    expect(roomHtml).toContain('title="仅移除普通观众"');
    expect(roomHtml).toContain('title="仅移除普通成员"');
  });

  it('pins the room code, matches host badge colors, guards self/host actions, and restores solo rules on disable', async () => {
    const kickSpy = vi.fn();
    const setAdminSpy = vi.fn();
    const toggleAdminPropSpy = vi.fn();

    const store = useAppStore.getState();
    store.setIdentity(makeTestIdentity({ publicPlayerId: '1000-0000-0001', displayName: 'HostAce' }));
    store.setCurrentRoom(SAMPLE_ROOM);
    useAppStore.setState({ hostUid: SAMPLE_MEMBERS[0].uid, ownerUid: SAMPLE_MEMBERS[0].uid });
    store.setRoomMembers(SAMPLE_MEMBERS);
    store.registerCommands({ kickMember: kickSpy, setMemberAdmin: setAdminSpy });

    await mount(<HudRoomPanel inline defaultExpanded defaultTab="members" onToggleAdmin={toggleAdminPropSpy} />);

    const capsuleCode = document.body.querySelector<HTMLButtonElement>('[data-capsule-room-code]');
    expect(capsuleCode?.textContent?.trim()).toBe('#882027');
    const popover = document.body.querySelector('[data-room-popover]')!;
    expect(popover.querySelector('[data-room-code-bar]')).toBeNull();
    expect(popover.textContent).not.toContain('882027');

    const capsuleRoleBadge = document.body.querySelector<HTMLElement>('[data-capsule-role-badge]')!;
    expect(capsuleRoleBadge.textContent?.trim()).toBe('房主');
    expect(capsuleRoleBadge.style.color).toBe('rgb(224, 159, 90)');

    const ownerBadge = popover.querySelector<HTMLElement>('[data-member-owner-badge="1000-0000-0001"]')!;
    expect(ownerBadge.textContent).toContain('房主');
    expect(ownerBadge.style.color).toBe(capsuleRoleBadge.style.color);

    const selfRow = popover.querySelector<HTMLElement>('[data-member-row="1000-0000-0001"]')!;
    expect(selfRow.querySelector('button')).toBeNull();
    for (const { uid } of SAMPLE_MEMBERS) {
      expect(popover.querySelector(`[data-member-link-badge="${uid}"]`)).not.toBeNull();
    }
    expect(popover.querySelector('[data-member-nat]')).toBeNull();
    await click(selfRow);
    expect(kickSpy).not.toHaveBeenCalled();
    expect(setAdminSpy).not.toHaveBeenCalled();
    expect(toggleAdminPropSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().roomMembers).toHaveLength(3);

    const guestAdminBtn = popover.querySelector<HTMLButtonElement>('[data-member-admin-btn="1000-0000-0003"]')!;
    const guestKickBtn = popover.querySelector<HTMLButtonElement>('[data-member-kick-btn="1000-0000-0003"]')!;
    expect(guestAdminBtn.disabled).toBe(false);
    expect(guestKickBtn.disabled).toBe(false);

    await click(popover.querySelector('[data-room-tab="settings"]'));
    act(() => useAppStore.getState().setLobbyRules(getDefaultLobbyRulesForMode('rmuc2027_7v7', true)));
    const mpSwitch = popover.querySelector<HTMLButtonElement>('[data-enable-multiplayer-row] button[role="switch"]');
    await click(mpSwitch);
    await click(popover.querySelector('[data-confirm-solo-btn]'));
    expect(useAppStore.getState().currentRoom).toBeNull();
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmuc2027_7v7', false));
  });
});
