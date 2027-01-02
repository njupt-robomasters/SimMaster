// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { preferredRoomName, rememberRoomName, savedRoomName } from '@/app/roomNamePreferences';
import { bindMultiplayerStoreSync } from '@/app/runtime/RuntimeCommandRegistrar';
import {
  clearUserPreferences, patchUserPreferences, readUserPreferences, USER_PREFERENCES_STORAGE_KEY,
} from '@/app/UserPreferencesStore';
import { ROOM_NAME_MAX_LENGTH } from '@/contracts';
import { IdentityService } from '@/identity/IdentityService';
import { LocalEngineClient, UnifiedMultiplayerManager } from '@/net';
import { createRoomBus, flushBus, MemoryStorage } from '@/net/__tests__/roomBus';
import { useAppStore } from '@/store';
import { createIdentityFromName } from '@/ui/common/identityActions';
import { click, createUiTestRoot, setRangeValue as setInputValue } from '@/ui/__tests__/uiTestRoot';
import { enterRoom, makeMembers, SAMPLE_ROOM, setParticipant } from '@/ui/arena/__tests__/hudRoomFixture';
import { HudRoomPanel } from '@/ui/arena/HudRoomPanel';
import { SoloSetupPanel } from '../SoloSetupPanel';

const { mount, unmount } = createUiTestRoot();
const nameField = () => document.querySelector<HTMLInputElement>('[data-room-name-input]')!;
const saveButton = () => document.querySelector<HTMLButtonElement>('[data-room-name-save]')!;
const button = (label: string) =>
  Array.from(document.querySelectorAll('button')).find((item) => item.textContent?.trim() === label) ?? null;

beforeEach(() => {
  clearUserPreferences();
  useAppStore.getState().setLanguage('zh-CN');
});

afterEach(async () => {
  await unmount();
  clearUserPreferences();
});

describe('room name preferences', () => {
  it('uses the same localized suggestion before registration and on empty nickname submission', async () => {
    await mount(<SoloSetupPanel />);
    await click(button('开放联机'));
    const placeholder = nameField().placeholder;
    expect(placeholder).toMatch(/^操作手-[1-9]\d{3}的房间$/);
    expect(nameField().classList.contains('placeholder:text-[#6B829E]')).toBe(true);
    const createIdentity = vi.fn();
    await createIdentityFromName({ createIdentity }, ' ');
    expect(createIdentity).toHaveBeenCalledWith(placeholder.slice(0, -3));
    await unmount();
    useAppStore.getState().setLanguage('en-US');
    await createIdentityFromName({ createIdentity }, '');
    expect(createIdentity).toHaveBeenLastCalledWith(expect.stringMatching(/^Pilot-[1-9]\d{3}$/));
  });

  it('sanitizes stored names and keeps entering the requested room possible without browser storage', () => {
    const storage = new MemoryStorage();
    storage.setItem(USER_PREFERENCES_STORAGE_KEY, JSON.stringify({ version: 1, roomName: ['invalid'] }));
    expect(savedRoomName(storage)).toBe('');
    storage.setItem(USER_PREFERENCES_STORAGE_KEY, JSON.stringify({ version: 1, roomName: '  夜场\n训练  ' }));
    expect(savedRoomName(storage)).toBe('夜场 训练');
    expect(preferredRoomName('小蓝', rememberRoomName('  预选赛 ', null))).toBe('预选赛');
    expect(savedRoomName(null)).toBe('');
  });

  it('remembers a pre-creation draft on blur but keeps unsubmitted in-room edits private', async () => {
    const [host] = makeMembers();
    setParticipant(host.uid, host.displayName);
    await mount(<SoloSetupPanel />);
    await click(button('开放联机'));
    act(() => nameField().focus());
    setInputValue(nameField(), '草稿');
    act(() => nameField().blur());
    await mount(<HudRoomPanel inline defaultExpanded defaultTab="settings" />);
    expect(nameField().value).toBe('草稿');
    act(() => nameField().focus());
    setInputValue(nameField(), '跨面板草稿');
    act(() => nameField().blur());
    expect(savedRoomName()).toBe('跨面板草稿');
    act(() => enterRoom());
    act(() => nameField().focus());
    setInputValue(nameField(), '未提交');
    act(() => nameField().blur());
    expect(savedRoomName()).toBe('跨面板草稿');
  });

  it('fills both creation surfaces from the unified preference, independently of passwords', async () => {
    const createRoom = vi.fn();
    useAppStore.getState().registerCommands({ createRoom });
    setParticipant('1000-0000-0001', '小蓝');
    await mount(<SoloSetupPanel />);
    expect(nameField()).toBeNull();
    await click(button('开放联机'));
    expect(nameField().placeholder).toBe('小蓝的房间');
    setInputValue(nameField(), '  凌晨训练室  ');
    setInputValue(document.querySelector<HTMLInputElement>('input[type="password"]'), 'test-password');
    await click(button('创建房间并加入'));
    expect(createRoom).toHaveBeenCalledWith(expect.objectContaining({
      roomName: '凌晨训练室', password: 'test-password',
    }));
    expect(savedRoomName()).toBe('凌晨训练室');
    expect(localStorage.getItem(USER_PREFERENCES_STORAGE_KEY)).not.toContain('test-password');

    await mount(<HudRoomPanel inline defaultExpanded defaultTab="settings" />);
    expect(nameField().value).toBe('凌晨训练室');
    setInputValue(nameField(), '晚场');
    await click(document.querySelector('[data-enable-multiplayer-row] button[role="switch"]'));
    expect(createRoom).toHaveBeenLastCalledWith(expect.objectContaining({
      roomName: '晚场', preserveArenaSession: true,
    }));
    await mount(<SoloSetupPanel />);
    await click(button('开放联机'));
    expect(nameField().value).toBe('晚场');
    expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe('');
  });

  it('uses a newly created identity for a cleared name without persisting an automatic title', async () => {
    const createRoom = vi.fn();
    rememberRoomName('旧的训练室');
    useAppStore.getState().registerCommands({ createRoom });
    await mount(<SoloSetupPanel />);
    await click(button('开放联机'));
    setInputValue(nameField(), '   ');
    await click(button('创建房间并加入'));
    expect(createRoom).not.toHaveBeenCalled();
    await act(async () => {
      setParticipant('1000-0000-0001', '新昵称');
      const state = useAppStore.getState();
      await state.consumePendingIdentityAction()!(state.identity!);
    });
    expect(createRoom).toHaveBeenCalledWith(expect.objectContaining({ roomName: '新昵称的房间' }));
    expect(readUserPreferences()).not.toHaveProperty('roomName');
    expect(preferredRoomName('另一个昵称')).toBe('另一个昵称的房间');
  });

  it('preserves other settings, trims control characters and keeps complete Unicode code points', async () => {
    patchUserPreferences({ playerPrefs: { uiPrefs: { showMinimap: true } } });
    rememberRoomName('   夜场\u0000训练  ');
    expect(savedRoomName()).toBe('夜场 训练');
    patchUserPreferences({ playerPrefs: { autoAimMode: 'enemy' } });
    expect(savedRoomName()).toBe('夜场 训练');
    await mount(<HudRoomPanel inline defaultExpanded defaultTab="settings" />);
    const longName = '🏎'.repeat(ROOM_NAME_MAX_LENGTH);
    setInputValue(nameField(), longName + 'extra');
    expect(nameField().value).toBe(longName);
    rememberRoomName(' ');
    expect(readUserPreferences().playerPrefs).toMatchObject({ autoAimMode: 'enemy', uiPrefs: { showMinimap: true } });
  });

  it('does not adopt a joined room title or grant rename rights to an admin', async () => {
    const [host, admin, peer] = makeMembers();
    rememberRoomName('我的房间');
    setParticipant(admin.uid, admin.displayName);
    enterRoom([host, { ...admin, isAdmin: true }, peer]);
    await mount(<HudRoomPanel inline defaultExpanded defaultTab="settings" />);
    expect(nameField()).toBeNull();
    expect(saveButton()).toBeNull();
    expect(document.querySelector('[data-room-name-value]')?.textContent).toBe(SAMPLE_ROOM.roomName);
    expect(savedRoomName()).toBe('我的房间');
    act(() => useAppStore.setState({ hostUid: admin.uid }));
    expect(nameField().value).toBe(SAMPLE_ROOM.roomName);
    expect(saveButton().disabled).toBe(true);
    expect(savedRoomName()).toBe('我的房间');
  });

  it('remembers only accepted host edits and propagates a cleared title to a connected guest', async () => {
    const network = createRoomBus();
    const hostIdentity = new IdentityService({ storage: new MemoryStorage() });
    const guestIdentity = new IdentityService({ storage: new MemoryStorage() });
    const identity = await hostIdentity.createIdentity('小蓝');
    await guestIdentity.createIdentity('小红');
    const manager = (identityService: IdentityService) => new UnifiedMultiplayerManager({
      identityService, network, localEngineClient: new LocalEngineClient(),
    });
    const host = manager(hostIdentity);
    const guest = manager(guestIdentity);
    try {
      useAppStore.getState().setIdentity(identity);
      bindMultiplayerStoreSync(host);
      await host.hostRoom({
        roomName: '初始房间', arenaId: 'rmuc2027_7v7', venueId: 'shenzhen_bay_sports_center_gymnasium',
        roomCode: '123456', broadcastInLobby: false,
      });
      await guest.joinRoomByCode('123456');
      await flushBus();
      await mount(<HudRoomPanel inline defaultExpanded defaultTab="settings" multiplayer={host} />);
      const capsule = document.querySelector('[data-room-capsule-trigger]')!;
      expect(nameField().value).toBe('初始房间');
      expect(capsule.getAttribute('aria-label')).toContain('初始房间');
      expect(saveButton().getAttribute('aria-label')).toBe('保存房间名称');
      setInputValue(nameField(), '  训练赛  ');
      const rename = vi.spyOn(host, 'renameRoom').mockReturnValueOnce(false);
      await click(saveButton());
      expect(document.querySelector('[data-room-multiplayer-section] [role="alert"]')).not.toBeNull();
      expect(savedRoomName()).toBe('');
      const pressEnter = (isComposing: boolean) => {
        nameField().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing }));
      };
      act(() => pressEnter(true));
      expect(rename).toHaveBeenCalledTimes(1);
      await act(async () => { pressEnter(false); await flushBus(); });
      expect(savedRoomName()).toBe('训练赛');
      expect(guest.getSnapshot().roomName).toBe('训练赛');
      expect(capsule.getAttribute('aria-label')).toContain('训练赛');
      expect(nameField().value).toBe('训练赛');
      expect(saveButton().disabled).toBe(true);
      setInputValue(nameField(), '');
      await click(saveButton());
      await flushBus();
      expect(guest.getSnapshot().roomName).toBe('小蓝的房间');
      expect(capsule.getAttribute('aria-label')).toContain('小蓝的房间');
      expect(nameField().value).toBe('小蓝的房间');
      expect(readUserPreferences()).not.toHaveProperty('roomName');
      setInputValue(nameField(), ' ');
      await click(saveButton());
      expect(saveButton().disabled).toBe(true);
    } finally {
      await unmount();
      await guest.dispose();
      await host.dispose();
    }
  });
});
