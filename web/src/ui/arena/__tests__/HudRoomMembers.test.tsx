// @vitest-environment jsdom
import { act } from 'react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { RoomMemberView } from '@/contracts';
import { createLanguageTranslator } from '@/i18n';
import { useAppStore } from '@/store';
import { HudRoomPanel } from '../HudRoomPanel';
import { copyRoomText } from '../room/roomClipboard';
import { buildHudMembersByRobotId } from '../room/roomMemberLinks';
import {
  formatMemberDisplayUid, partitionAndSortRoomMembers, sortRoomMembers,
  selectRemovableRegularUids, selectRevocableAdminUids,
} from '../room/roomMemberHelpers';
import { clickEl, enterRoom, makeMembers, mountElement, SAMPLE_ROOM, setParticipant } from './hudRoomFixture';

beforeEach(() => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  return () => language.mockRestore();
});

describe('Room membership, link badges and UID copy', () => {
  it('uses the same localized acting-host actions in the roster and the scoreboard', () => {
    const locale = vi.spyOn(navigator, 'language', 'get').mockReturnValue('en-US');
    onTestFinished(() => locale.mockRestore());
    const [owner, acting, other] = makeMembers();
    setParticipant(acting.uid, acting.displayName);
    enterRoom([owner, acting, other]);
    useAppStore.setState({ hostUid: acting.uid });
    mountElement(<HudRoomPanel inline defaultExpanded />);
    const members = buildHudMembersByRobotId({
      members: [owner, acting, other], selfUid: acting.uid, hostUid: acting.uid, ownerUid: owner.uid,
      t: createLanguageTranslator('en-US'),
    });
    for (const [target, label] of [[owner, 'Return hosting to owner'], [other, 'Transfer temporary host role']] as const) {
      const button = document.querySelector(`[data-member-transfer-btn="${target.uid}"]`);
      expect(button?.getAttribute('title')).toBe(label);
      expect(members.get(target.robotId)?.transferHostLabel).toBe(label);
    }
    expect(members.get(acting.robotId)?.canTransferHost).toBe(false);
  });

  it('deduplicates cyan Room Code, removes 分享码/已通过身份验证/房主与管理员 chrome, uses 参赛/观众 sections, and executes member actions', () => {
    const locale = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
    onTestFinished(() => locale.mockRestore());
    const toggleAdminSpy = vi.fn();
    const transferHostSpy = vi.fn();
    const transferCommand = vi.fn(() => true);
    const kickSpy = vi.fn();
    const setAdminCmdSpy = vi.fn();

    setParticipant('1000-0000-0001', 'HostRed3');
    enterRoom();
    useAppStore.getState().registerCommands({ kickMember: kickSpy, setMemberAdmin: setAdminCmdSpy, transferHost: transferCommand });

    mountElement(
      <HudRoomPanel inline defaultExpanded defaultTab="members"
        onToggleAdmin={toggleAdminSpy} onTransferHost={transferHostSpy} />
    );

    const popover = document.body.querySelector('[data-room-popover]')!;
    const countCodeOccurrences = (text: string, code: string) => text.split(code).length - 1;

    // 1. Room code is permanently pinned & copyable on the top-left capsule even while expanded,
    // with ZERO duplicate code bar inside the popover (zero 分享码 & zero 已通过身份验证).
    expect(countCodeOccurrences(popover.textContent ?? '', '654321')).toBe(0);
    expect(popover.querySelector('[data-room-code-bar]')).toBeNull();
    const capsuleCodeBtn = document.body.querySelector('[data-capsule-room-code]')!;
    expect(capsuleCodeBtn).not.toBeNull();
    expect(capsuleCodeBtn.textContent?.trim()).toBe('#654321');
    expect(capsuleCodeBtn.className).toContain('#7CE6FC');
    expect(popover.textContent).not.toContain('分享码');
    expect(popover.textContent).not.toContain('已通过身份验证');
    expect(popover.querySelector('[title="已通过身份验证"]')).toBeNull();

    // Switching to 房间设置 keeps room code strictly on the top-left capsule (zero popover duplication)
    clickEl(popover.querySelector('[data-room-tab="settings"]'));
    expect(countCodeOccurrences(popover.textContent ?? '', '654321')).toBe(0);
    expect(document.body.querySelector('[data-capsule-room-code]')?.textContent?.trim()).toBe('#654321');
    expect(popover.textContent).not.toContain('分享码');
    clickEl(popover.querySelector('[data-room-tab="members"]'));

    // 2. Redundant 房主与管理员 / 房主与普通成员 headers are removed; clean 参赛 section is rendered
    expect(popover.querySelector('[data-admin-association-list]')).toBeNull();
    expect(popover.textContent).not.toContain('房主与管理员');
    expect(popover.textContent).not.toContain('房主与普通成员');
    expect(popover.querySelector('[data-member-group-header="players"]')?.textContent).toContain('参赛');

    expect(popover.textContent).not.toContain('拓扑图');
    const link = () => popover.querySelector('[data-member-link-badge="1000-0000-0002"]')?.textContent;
    expect(link()).toContain('LAN');
    expect(link()).toContain('12 ms');
    act(() => {
      const [host, pilot, other] = makeMembers();
      useAppStore.getState().setRoomMembers([host, { ...pilot, connectionPath: 'relay', rttMs: 132.6 }, other]);
    });
    expect(link()).toContain('中继');
    expect(link()).toContain('133 ms');

    // Promote BridgeRed4 directly from unified member row -> receives 管理员 badge
    const relayRow = popover.querySelector('[data-member-row="1000-0000-0002"]')!;
    const promoteBtn = Array.from(relayRow.querySelectorAll('button')).find((b) => b.textContent?.trim() === '设为管理员')!;
    clickEl(promoteBtn);
    expect(toggleAdminSpy).toHaveBeenCalledWith('1000-0000-0002', true);
    expect(setAdminCmdSpy).toHaveBeenCalledWith('1000-0000-0002', true);
    expect(popover.querySelector('[data-member-admin-badge]')).toBeNull();
    act(() => {
      const [host, pilot, other] = makeMembers();
      useAppStore.getState().setRoomMembers([host, { ...pilot, isAdmin: true }, other]);
    });
    expect(popover.querySelector('[data-member-admin-badge]')?.textContent).toContain('管理员');

    // Revoke BridgeRed4 directly from unified member row
    const revokeBtn = Array.from(popover.querySelector('[data-member-row="1000-0000-0002"]')!.querySelectorAll('button')).find((b) => b.textContent?.trim() === '撤销管理员')!;
    clickEl(revokeBtn);
    expect(toggleAdminSpy).toHaveBeenCalledWith('1000-0000-0002', false);
    expect(setAdminCmdSpy).toHaveBeenCalledWith('1000-0000-0002', false);

    // Kick RemoteBlue7
    clickEl(popover.querySelector('[data-member-row="1000-0000-0003"] button[title="移出房间"]'));
    expect(kickSpy).toHaveBeenCalledWith('1000-0000-0003');
    expect(popover.querySelector('[data-member-row="1000-0000-0003"]')).not.toBeNull();
    act(() => useAppStore.getState().setRoomMembers(makeMembers().slice(0, 2)));
    expect(popover.querySelector('[data-member-row="1000-0000-0003"]')).toBeNull();

    // Only the confirmed authority snapshot may change the owner and emit success.
    const beforeTransfer = useAppStore.getState();
    clickEl(popover.querySelector('[data-member-row="1000-0000-0002"] button[title="移交房主"]'));
    expect(transferHostSpy).toHaveBeenCalledWith('1000-0000-0002');
    expect(transferCommand).toHaveBeenCalledWith('1000-0000-0002');
    expect(useAppStore.getState().currentRoom).toBe(beforeTransfer.currentRoom);
    expect(useAppStore.getState().roomMembers).toBe(beforeTransfer.roomMembers);
    expect(useAppStore.getState().toastNotifications).toBe(beforeTransfer.toastNotifications);
  });

  it('sorts members strictly Red->Blue by robotId (Host/Admin stay in robot slots) then Spectators (Host -> Admin -> Regular)', () => {
    const mk = (overrides: Partial<RoomMemberView> & Pick<RoomMemberView, 'uid' | 'displayName'>): RoomMemberView => ({
      role: 0,
      robotId: 0,
      profileId: 'wheel_leg',
      isReady: true,
      joinSeq: 1,
      isAdmin: false,
      isOnline: true,
      isVerifiedIdentity: true,
      connectionPath: 'lan',
      rttMs: 10,
      hasLocalEngine: false,
      ...overrides,
    });

    // Case 1: Host seated in Blue 7 & Admin seated in Red 4 -> MUST stay in their Red/Blue robot slots!
    const rosterSeatedHost: RoomMemberView[] = [
      mk({ uid: 'spec-reg-b', displayName: 'SpecZeta', role: 1, robotId: 0 }),
      mk({ uid: 'b-7-host', displayName: 'HostBlue7', role: 0, robotId: 107, isAdmin: true }),
      mk({ uid: 'b-1', displayName: 'BlueOne', role: 0, robotId: 101 }),
      mk({ uid: 'spec-admin-b', displayName: 'AdminSpecB', role: 1, robotId: 0, isAdmin: true }),
      mk({ uid: 'r-4-admin', displayName: 'AdminRed4', role: 0, robotId: 4, isAdmin: true }),
      mk({ uid: 'spec-unassigned', displayName: 'SpecAlpha', role: 0, robotId: 0 }),
      mk({ uid: 'r-1', displayName: 'RedOne', role: 0, robotId: 1 }),
      mk({ uid: 'b-3', displayName: 'BlueThree', role: 0, robotId: 103 }),
      mk({ uid: 'spec-admin-a', displayName: 'AdminSpecA', role: 1, robotId: 0, isAdmin: true }),
      mk({ uid: 'r-7', displayName: 'RedSeven', role: 0, robotId: 7 }),
      mk({ uid: 'r-3', displayName: 'RedThree', role: 0, robotId: 3 }),
      mk({ uid: 'b-4', displayName: 'BlueFour', role: 0, robotId: 104 }),
    ];

    const sorted1 = sortRoomMembers(rosterSeatedHost, { hostUid: 'b-7-host' });
    expect(sorted1.map((m) => m.uid)).toEqual([
      'r-1', 'r-3', 'r-4-admin', 'r-7',
      'b-1', 'b-3', 'b-4', 'b-7-host',
      'spec-admin-a', 'spec-admin-b', 'spec-unassigned', 'spec-reg-b',
    ]);

    // Case 2: Host is a Spectator -> Host appears FIRST in the 观众 section (after all seated robots)
    const rosterHostSpectator: RoomMemberView[] = [
      mk({ uid: 'spec-reg-1', displayName: 'ViewerA', role: 1, robotId: 0 }),
      mk({ uid: 'b-3', displayName: 'BlueThree', role: 0, robotId: 103 }),
      mk({ uid: 'spec-admin-1', displayName: 'AdminSpec', role: 1, robotId: 0, isAdmin: true }),
      mk({ uid: 'r-3', displayName: 'RedThree', role: 0, robotId: 3 }),
      mk({ uid: 'spec-host', displayName: 'HostViewer', role: 1, robotId: 0, isAdmin: true }),
    ];
    const part = partitionAndSortRoomMembers(rosterHostSpectator, { hostUid: 'spec-host' });
    expect(part.players.map((m) => m.uid)).toEqual(['r-3', 'b-3']);
    expect(part.spectators.map((m) => m.uid)).toEqual(['spec-host', 'spec-admin-1', 'spec-reg-1']);

    // Verify rendered DOM sections (参赛 followed by 观众) match exact sorted order
    setParticipant(part.spectators[0].uid, 'HostViewer');
    useAppStore.setState({ currentRoom: SAMPLE_ROOM, hostUid: 'spec-host', ownerUid: 'spec-host', roomMembers: rosterHostSpectator });

    mountElement(<HudRoomPanel inline defaultExpanded defaultTab="members" />);
    const popover = document.body.querySelector('[data-room-popover]')!;
    const playerRows = Array.from(popover.querySelectorAll('[data-member-group="players"] [data-member-row]')).map((el) =>
      el.getAttribute('data-member-row'),
    );
    const specRows = Array.from(popover.querySelectorAll('[data-member-group="spectators"] [data-member-row]')).map((el) =>
      el.getAttribute('data-member-row'),
    );
    expect(playerRows).toEqual(['r-3', 'b-3']);
    expect(specRows).toEqual(['spec-host', 'spec-admin-1', 'spec-reg-1']);
    expect(popover.querySelector('[data-member-group-header="players"]')?.textContent).toContain('参赛');
    expect(popover.querySelector('[data-member-group-header="spectators"]')?.textContent).toContain('观众');
  });

  it('enforces Host/Admin protection invariants in batch selectors and bottom batch toolbar (撤销全部管理 | 移除普通观众 | 移除普通成员)', () => {
    const mk = (overrides: Partial<RoomMemberView> & Pick<RoomMemberView, 'uid' | 'displayName'>): RoomMemberView => ({
      role: 0,
      robotId: 0,
      profileId: 'wheel_leg',
      isReady: true,
      joinSeq: 1,
      isAdmin: false,
      isOnline: true,
      isVerifiedIdentity: true,
      connectionPath: 'lan',
      rttMs: 12,
      hasLocalEngine: false,
      ...overrides,
    });

    const mixedRoster: RoomMemberView[] = [
      mk({ uid: '1000-0000-0001', joinSeq: 1, displayName: 'HostSpec', role: 1, robotId: 0, isAdmin: true }),
      mk({ uid: '1000-0000-0002', joinSeq: 2, displayName: 'AdminRed3', role: 0, robotId: 3, isAdmin: true }),
      mk({ uid: '1000-0000-0003', joinSeq: 3, displayName: 'AdminSpec', role: 1, robotId: 0, isAdmin: true }),
      mk({ uid: '1000-0000-0004', joinSeq: 4, displayName: 'RegRed4', role: 0, robotId: 4 }),
      mk({ uid: '1000-0000-0005', joinSeq: 5, displayName: 'RegBlue7', role: 0, robotId: 107 }),
      mk({ uid: '1000-0000-0006', joinSeq: 6, displayName: 'RegSpecOne', role: 1, robotId: 0 }),
      mk({ uid: '1000-0000-0007', joinSeq: 7, displayName: 'RegSpecZeroSeat', role: 0, robotId: 0 }),
    ];

    // 1. Pure selector invariants: Host spectator & Admin spectators are NEVER selected for removal!
    expect(selectRevocableAdminUids(mixedRoster, { selfUid: '1000-0000-0001', hostUid: '1000-0000-0001', ownerUid: '1000-0000-0001' })).toEqual([
      '1000-0000-0002', '1000-0000-0003',
    ]);
    expect(selectRemovableRegularUids(mixedRoster, { selfUid: '1000-0000-0001', hostUid: '1000-0000-0001', ownerUid: '1000-0000-0001' }, true)).toEqual([
      '1000-0000-0006', '1000-0000-0007',
    ]);
    expect(selectRemovableRegularUids(mixedRoster, { selfUid: '1000-0000-0001', hostUid: '1000-0000-0001', ownerUid: '1000-0000-0001' })).toEqual([
      '1000-0000-0004', '1000-0000-0005', '1000-0000-0006', '1000-0000-0007',
    ]);

    // 2. Host toolbar: left-to-right severity order & native tech colors (#F4A261, #F07148, #E63946)
    const kickSpy = vi.fn();
    const revokeSpy = vi.fn(() => true);
    setParticipant('1000-0000-0001', 'HostSpec');
    enterRoom(mixedRoster);
    useAppStore.getState().registerCommands({ kickMember: kickSpy, revokeAllAdmins: revokeSpy });

    mountElement(<HudRoomPanel inline defaultExpanded defaultTab="members" />);
    const popover = document.body.querySelector('[data-room-popover]')!;
    const toolbar = popover.querySelector('[data-member-batch-toolbar]')!;
    expect(toolbar).not.toBeNull();
    const buttons = Array.from(toolbar.querySelectorAll('button'));
    expect(buttons.map((b) => b.getAttribute('data-batch-action'))).toEqual([
      'revoke-all-admins',
      'kick-regular-spectators',
      'kick-regular-members',
    ]);
    expect(buttons[0].textContent).toContain('撤销全部管理');
    expect(buttons[0].textContent).toContain('(2)');
    expect(buttons[0].className).toContain('#F4A261');
    expect(buttons[1].textContent).toContain('移除普通观众');
    expect(buttons[1].textContent).toContain('(2)');
    expect(buttons[1].className).toContain('#F07148');
    expect(buttons[2].textContent).toContain('移除普通成员');
    expect(buttons[2].textContent).toContain('(4)');
    expect(buttons[2].className).toContain('#E63946');

    // Click 移除普通观众 -> kicks ONLY 1000-0000-0006 & 1000-0000-0007; HostSpec & AdminSpec SURVIVE!
    clickEl(buttons[1]);
    expect(kickSpy.mock.calls.map((c) => c[0])).toEqual(['1000-0000-0006', '1000-0000-0007']);
    act(() => useAppStore.getState().setRoomMembers(mixedRoster.slice(0, 5)));
    expect(useAppStore.getState().roomMembers.some((m) => m.uid === '1000-0000-0001')).toBe(true);
    expect(useAppStore.getState().roomMembers.some((m) => m.uid === '1000-0000-0003')).toBe(true);
    expect((popover.querySelector('[data-batch-action="kick-regular-spectators"]') as HTMLButtonElement).disabled).toBe(true);
    expect(popover.querySelector('[data-batch-action="kick-regular-spectators"]')?.textContent).toContain('(0)');

    // Click 移除普通成员 -> kicks remaining regular seated players; HostSpec, AdminRed3 & AdminSpec ALL SURVIVE!
    kickSpy.mockClear();
    clickEl(popover.querySelector('[data-batch-action="kick-regular-members"]'));
    expect(kickSpy.mock.calls.map((c) => c[0])).toEqual(['1000-0000-0004', '1000-0000-0005']);
    act(() => useAppStore.getState().setRoomMembers(mixedRoster.slice(0, 3)));
    expect(useAppStore.getState().roomMembers.map((m) => m.uid)).toEqual([
      '1000-0000-0001', '1000-0000-0002', '1000-0000-0003',
    ]);

    // Click 撤销全部管理 -> revokes AdminRed3 & AdminSpec, NEVER HostSpec; button becomes disabled (0)
    clickEl(popover.querySelector('[data-batch-action="revoke-all-admins"]'));
    expect(revokeSpy).toHaveBeenCalledOnce();
    act(() => useAppStore.getState().setRoomMembers(mixedRoster.slice(0, 3).map(m => ({ ...m, isAdmin: false }))));
    expect(useAppStore.getState().hostUid).toBe('1000-0000-0001');
    expect(useAppStore.getState().roomMembers.find((m) => m.uid === '1000-0000-0002')?.isAdmin).toBe(false);
    expect(useAppStore.getState().roomMembers.find((m) => m.uid === '1000-0000-0003')?.isAdmin).toBe(false);
    const revokeAllAfter = popover.querySelector('[data-batch-action="revoke-all-admins"]') as HTMLButtonElement;
    expect(revokeAllAfter.disabled).toBe(true);
    expect(revokeAllAfter.textContent).toContain('(0)');

    // 3. Non-host Admin sees ONLY 移除普通观众 & 移除普通成员 (no 撤销全部管理); Regular member sees NO toolbar
    act(() => {
      useAppStore.getState().setRoomMembers(mixedRoster);
      setParticipant('1000-0000-0002', 'AdminRed3');
    });
    const adminBtns = Array.from(popover.querySelectorAll('[data-member-batch-toolbar] button')).map((b) =>
      b.getAttribute('data-batch-action'),
    );
    expect(adminBtns).toEqual(['kick-regular-spectators', 'kick-regular-members']);
    expect(popover.querySelector('[data-member-row="1000-0000-0001"] button')).toBeNull();
    expect(popover.querySelector('[data-member-row="1000-0000-0002"] button')).toBeNull();
    expect(popover.querySelector('[data-member-row="1000-0000-0003"] button')).toBeNull();
    expect(popover.querySelector('button[title="移交房主"]')).toBeNull();
    expect(popover.querySelector('[data-member-row="1000-0000-0005"] button[title="移出房间"]')).not.toBeNull();


    act(() => {
      setParticipant('1000-0000-0004', 'RegRed4');
    });
    expect(popover.querySelector('[data-member-batch-toolbar]')).toBeNull();
  });

  it('uses online state for a spectator badge even while the selected path is unknown', () => {
    const [host, guest] = makeMembers();
    const locale = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
    onTestFinished(() => locale.mockRestore());
    const spectator: RoomMemberView = { ...guest, role: 1, robotId: 0, connectionPath: 'connecting', rttMs: -1 };
    setParticipant(host.uid, host.displayName);
    enterRoom([host, spectator]);
    mountElement(<HudRoomPanel inline defaultExpanded />);
    const link = () => document.querySelector('[data-member-group="spectators"] [data-member-link-badge]')?.textContent;
    expect(link()).toContain('连接中');
    expect(link()).not.toContain('重连中');
    act(() => enterRoom([host, { ...spectator, connectionPath: 'ipv4', rttMs: 41 }]));
    expect(link()).toContain('IPv4');
    expect(link()).toContain('41 ms');
    act(() => enterRoom([host, { ...spectator, isOnline: false, connectionPath: 'ipv4', rttMs: 41 }]));
    expect(link()).toBe('重连中');
    expect(document.querySelector('button[title="移交房主"]')).toBeNull();
  });

  it('copies the public UID on HTTP LAN origins and restores focus even if copy fails', async () => {
    const field = document.createElement('input');
    document.body.appendChild(field);
    field.focus();
    const uid = '1234-5678-9012';
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const execCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    const copy = vi.fn((command: string) => {
      expect(command).toBe('copy');
      expect(document.querySelector('textarea')?.value).toBe(uid);
      return true;
    });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    Object.defineProperty(document, 'execCommand', { configurable: true, value: copy });
    try {
      await copyRoomText(uid);
      expect(copy).toHaveBeenCalledOnce();
      expect(document.querySelector('textarea')).toBeNull();
      expect(document.activeElement).toBe(field);
      copy.mockReturnValueOnce(false);
      await expect(copyRoomText(uid)).rejects.toThrow('Clipboard unavailable');
      expect(document.querySelector('textarea')).toBeNull();
      expect(document.activeElement).toBe(field);
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
      if (execCommand) Object.defineProperty(document, 'execCommand', execCommand);
      else Reflect.deleteProperty(document, 'execCommand');
    }
  });

  it('reveals formatted 12-digit player UID on hover and copies UID on click with toast feedback', async () => {
    expect(formatMemberDisplayUid({ uid: '123456789012' })).toBe('1234-5678-9012');
    expect(formatMemberDisplayUid({ uid: '4829-1034-7261' })).toBe('4829-1034-7261');
    expect(formatMemberDisplayUid({ uid: '' })).toBe('');

    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    onTestFinished(() => {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    });
    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextSpy },
      configurable: true,
    });

    setParticipant('1000-0000-0001', 'HostRed3');
    enterRoom();

    mountElement(<HudRoomPanel inline defaultExpanded defaultTab="members" />);
    const popover = document.body.querySelector('[data-room-popover]')!;

    // Default unhovered state keeps member row ultra-clean with NO floating UID popover mounted
    expect(document.body.querySelector('[data-member-uid-popover="1000-0000-0002"]')).toBeNull();

    // Hovering the member row OUTSIDE the username MUST NOT open the UID popover or add a bottom row
    const relayRow = popover.querySelector('[data-member-row="1000-0000-0002"]')!;
    expect(relayRow.className).toContain('rounded-[5px]');
    act(() => {
      relayRow.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector('[data-member-uid-popover="1000-0000-0002"]')).toBeNull();
    expect(relayRow.className).toContain('rounded-[5px]');

    // Hovering ONLY the username (`data-member-name`) reveals the portaled floating UID pill ABOVE the username
    const relayName = popover.querySelector('[data-member-name="1000-0000-0002"]')!;
    act(() => {
      relayName.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
    });
    const uidBar = document.body.querySelector<HTMLElement>('[data-member-uid-popover="1000-0000-0002"]')!;
    expect(uidBar).not.toBeNull();
    expect(uidBar.parentElement).toBe(document.body);
    expect(uidBar.getAttribute('data-uid-popover-floating')).toBe('true');
    expect(uidBar.style.position).toBe('fixed');
    expect(uidBar.style.transform).toBe('translateY(-100%)');
    expect(relayRow.contains(uidBar)).toBe(false);
    expect(relayRow.className).toContain('rounded-[5px]');
    const uidValEl = uidBar.querySelector<HTMLElement>('[data-member-uid-value="1000-0000-0002"]');
    expect(uidValEl?.textContent?.trim()).toBe('1000-0000-0002');
    expect(uidValEl?.className).toContain('text-[#7CE6FC]');
    expect(uidValEl?.className).toContain('leading-none');

    act(() => {
      relayName.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: uidBar }));
    });
    expect(uidBar.isConnected).toBe(true);

    // Clicking 复制 UID inside the floating pill copies to clipboard, emits toast, and keeps room popover open
    await act(async () => {
      const copyBtn = uidBar.querySelector('[data-copy-member-uid="1000-0000-0002"]')!;
      copyBtn.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
      copyBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(document.body.querySelector('[data-room-popover]')).not.toBeNull();
    expect(writeTextSpy).toHaveBeenCalledWith('1000-0000-0002');
    expect(
      useAppStore.getState().toastNotifications.some((t) => !t.message.includes('1000-0000-0002') && t.message.includes('已复制')),
    ).toBe(true);
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const leave = () => uidBar.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: relayRow }));
    act(() => { leave(); vi.advanceTimersByTime(150); });
    expect(uidBar.isConnected).toBe(true);
    act(() => {
      uidBar.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    expect(uidBar.isConnected).toBe(true);
    act(() => { leave(); vi.advanceTimersByTime(250); });
    expect(uidBar.isConnected).toBe(false);
  });
});
