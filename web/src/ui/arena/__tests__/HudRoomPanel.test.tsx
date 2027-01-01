// @vitest-environment jsdom
import { act } from 'react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { DEFAULT_BLUE_FORMATION, DEFAULT_RED_FORMATION, type LobbyRules, type RoomMemberView } from '@/contracts';
import type { UnifiedMultiplayerManager } from '@/net';
import { WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import { HudRoomPanel } from '../HudRoomPanel';
import { changeSelect, clickEl, enterRoom, makeMembers, mountElement, rerender, SAMPLE_ROOM, setParticipant } from './hudRoomFixture';

beforeEach(() => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  return () => language.mockRestore();
});

describe('Room panel, roles and formations', () => {
  it.each([
    ['zh-CN', '单机 · 观赛', '参赛 0 / 观赛 1', '共 1 人（参赛 0 / 观赛 1）', '参赛 2 / 观赛 1'],
    ['en-US', 'Solo · Watching', 'Playing 0 / Watching 1', '1 total · Playing 0 / Watching 1', 'Playing 2 / Watching 1'],
  ] as const)('keeps %s capsule counts and the accessible name in sync outside the popover', (language, title, solo, total, room) => {
    const st = useAppStore.getState();
    st.setSelectedTeam('spectator');
    vi.spyOn(navigator, 'language', 'get').mockReturnValue(language);
    const host = mountElement(<HudRoomPanel inline />);
    const capsule = host.querySelector<HTMLElement>('[data-room-capsule-trigger]')!;
    expect(capsule.textContent).toContain(title);
    expect(capsule.textContent).toContain(solo);
    expect(capsule.getAttribute('aria-label')).toBe(`${title} · ${total}`);
    const [owner, player, spectator] = makeMembers();
    act(() => {
      enterRoom([owner, player, { ...spectator, role: 1, robotId: 0 }]);
    });
    clickEl(capsule);
    expect(capsule.getAttribute('aria-expanded')).toBe('true');
    expect(capsule.textContent).toContain(room);
    expect(capsule.getAttribute('aria-label')).toContain(room);
    expect(capsule.getAttribute('aria-label')).toContain('#654321');
    expect(document.querySelector('[data-room-popover]')?.textContent).toContain('观众');
  });

  it('anchors an open member popover below the trigger after the new HUD scale is applied', () => {
    vi.stubGlobal('innerWidth', 960);
    vi.stubGlobal('innerHeight', 1080);
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const host = mountElement(<HudRoomPanel />);
    const panel = host.querySelector<HTMLElement>('[data-hud-room-panel]')!;
    // jsdom has no CSS layout. Report the bounds for the transform React has committed.
    vi.spyOn(panel, 'getBoundingClientRect').mockImplementation(() => {
      const scale = Number(panel.style.transform.slice(6, -1));
      return new DOMRect(12, 8, 172 * scale, 40 * scale);
    });
    clickEl(host.querySelector('[data-room-capsule-trigger]'));
    const popover = document.querySelector<HTMLElement>('[data-room-popover]')!;
    expect(popover.style.top).toBe('34px');
    vi.stubGlobal('innerWidth', 1440);
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(popover.style.top).toBe('44px');
    vi.stubGlobal('innerWidth', 960);
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(popover.style.top).toBe('34px');
  });

  it('keeps the connected capsule blue and green through a temporary host election', () => {
    const st = useAppStore.getState();
    const [owner, self, remote] = makeMembers();
    setParticipant(self.uid, self.displayName);
    enterRoom([owner, self, remote]);
    const host = mountElement(<HudRoomPanel inline defaultExpanded />);
    const capsule = host.querySelector<HTMLElement>('[data-room-capsule-trigger]')!;
    const role = () => capsule.querySelector<HTMLElement>('[data-capsule-role-badge]')!;
    expect(role().style.color).toBe('rgb(158, 181, 206)');
    act(() => st.setRoomMembers([owner, { ...self, isAdmin: true }, remote]));
    expect(role().textContent).toBe('管理员');
    expect(role().style.color).toBe('rgb(224, 159, 90)');
    act(() => useAppStore.setState({
      hostUid: self.uid, ownerUid: owner.uid,
      roomMembers: [{ ...owner, isOnline: false }, { ...self, isAdmin: true }, remote],
    }));
    expect(role().textContent).toBe('代理房主');
    expect(role().style.borderColor).toContain('224, 159, 90');
    expect(role().style.backgroundColor).toContain('224, 159, 90');
    expect(role().style.color).toBe('rgb(224, 159, 90)');
    expect(capsule.style.borderColor).toBe('rgb(0, 212, 255)');
    expect(capsule.querySelector('span')?.style.backgroundColor).toBe('rgb(54, 217, 124)');
    expect(document.querySelector('[data-member-row="1000-0000-0002"]')?.textContent).toContain('代理房主');
    expect(document.querySelector('[data-member-row="1000-0000-0002"] button')).toBeNull();
    expect(document.querySelector('[data-reclaim-host]')).toBeNull();
    expect(document.querySelector('[data-member-link-badge="1000-0000-0001"]')?.textContent).toBe('重连中');
    const kickMember = vi.fn();
    act(() => {
      st.registerCommands({ kickMember });
      st.setRoomMembers([{ ...owner, role: 1, robotId: 0 }, self, remote]);
    });
    const ownerRow = document.querySelector('[data-member-row="1000-0000-0001"]')!;
    expect(ownerRow.querySelector('[data-member-kick-btn]')).toBeNull();
    expect(ownerRow.querySelector('button[title="归还房主"]')).not.toBeNull();
    expect(document.querySelector('[data-member-transfer-btn="1000-0000-0003"]')?.getAttribute('title')).toBe('转交代理房主');
    expect(document.querySelector('button[title="移交房主"]')).toBeNull();
    clickEl(document.querySelector('[data-batch-action="kick-regular-members"]'));
    expect(kickMember.mock.calls).toEqual([[remote.uid]]);
  });

  it('restores management only when the returning owner becomes host again', () => {
    const [owner, acting, remote] = makeMembers();
    setParticipant(owner.uid, owner.displayName);
    useAppStore.setState({ currentRoom: SAMPLE_ROOM, hostUid: acting.uid, ownerUid: owner.uid,
      roomMembers: [owner, acting, remote] });
    mountElement(<HudRoomPanel inline defaultExpanded />);
    expect(document.querySelector('[data-reclaim-host]')).toBeNull();
    expect(document.querySelector('[data-room-popover]')?.textContent).not.toContain('收回房主');
    expect(document.querySelector('[data-member-batch-toolbar]')).toBeNull();
    expect(document.querySelector('[data-member-acting-badge]')?.textContent).toBe('代理房主');
    expect(useAppStore.getState().hostUid).toBe(acting.uid);
    expect(document.querySelector('[data-member-admin-btn]')).toBeNull();
    act(() => useAppStore.setState({ hostUid: owner.uid }));
    expect(document.querySelector('[data-reclaim-host]')).toBeNull();
    expect(document.querySelector('[data-member-acting-badge]')).toBeNull();
    expect(document.querySelector('[data-member-admin-btn]')).not.toBeNull();
    expect(document.querySelector('[data-member-batch-toolbar]')).not.toBeNull();
  });

  it('portals dropdown to document.body at z-[45] above HUD and below blocking modals, removing legacy solo toy / LAN split copy', () => {
    const host = mountElement(<HudRoomPanel inline />);
    clickEl(host.querySelector('[data-room-capsule-trigger]'));

    const popover = document.body.querySelector('[data-room-popover]') as HTMLElement | null;
    expect(popover).not.toBeNull();
    expect(popover!.parentElement).toBe(document.body);
    expect(popover!.className).toContain('z-[45]');
    expect(popover!.style.maxHeight).toBe('calc(100dvh - 64px)');

    const text = popover!.textContent ?? '';
    expect(text).toContain('我的昵称');
    expect(text).not.toContain('显示名称');
    expect(text).not.toContain('(我)');
    expect(text).not.toContain('切换战车与席位');
    expect(text).not.toContain('局域网扫码加入');
    expect(text).not.toContain('Three.js');
    expect(text).not.toContain('IndexedDB');
    expect(text).not.toContain('simmaster://');

    // Member row is single-row with green 本机 pill and NO redundant (我) suffix
    const localRow = popover!.querySelector('[data-member-row="local-self"]')!;
    expect(localRow.className).toContain('flex-nowrap');
    expect(localRow.querySelector('[data-member-name="local-self"]')?.textContent).toMatch(/^操作手-[1-9]\d{3}$/);
    const localBadge = localRow.querySelector('[data-member-local-badge="local-self"]')!;
    expect(localBadge.textContent?.trim()).toBe('本机');
    expect(localBadge.className).toContain('#2ECC71');
  });

  it('keeps only settings accessible for a regular member behind the competition screen', () => {
    const members = makeMembers();
    setParticipant(members[1].uid, members[1].displayName);
    enterRoom(members);
    const host = mountElement(<HudRoomPanel inline defaultExpanded />);
    expect(document.querySelector('[data-member-row]')).not.toBeNull();
    rerender(<HudRoomPanel inline competitionBlocked />);
    expect(document.querySelector('[data-room-tab="members"], [data-room-tab="formation"], [data-member-row]')).toBeNull();
    const trigger = host.querySelector('[data-room-capsule-trigger]')!;
    expect(trigger.textContent).not.toMatch(/参赛|观赛|Playing|Watching/);
    expect(document.querySelector('[data-room-popover]')!.textContent).toContain('小地图可见性');
    clickEl(trigger);
    expect(document.querySelector('[data-room-popover]')).toBeNull();
    clickEl(trigger);
    expect(document.querySelector('[data-room-tab="settings"]')).not.toBeNull();
    rerender(<HudRoomPanel inline />);
    expect(document.querySelector('[data-room-tab="members"]')).not.toBeNull();
    expect(document.querySelector('[data-room-tab="settings"]')!.getAttribute('data-tab-active')).toBe('true');
  });

  it('syncs all native fairness controls live for solo owner and enforces strict read-only gating for regular multiplayer peers', () => {
    const ruleSpy = vi.fn<(rules: LobbyRules) => void>();
    useAppStore.getState().registerCommands({ updateLobbyRules: ruleSpy });

    mountElement(<HudRoomPanel inline defaultExpanded defaultTab="settings" />);
    const popover = document.body.querySelector('[data-room-popover]')!;
    const text = popover.textContent ?? '';

    for (const label of [
      '控制规则', '允许游戏直控', '哨兵手动控制', '允许一键扶正',
      '小地图可见性', '关闭', '仅己方',
      '全部可见', '头顶血条', '显示敌方信息', '允许额外视角',
    ]) {
      expect(text).toContain(label);
    }
    expect(text).not.toContain('允许调试模式');
    expect(text).not.toContain('关闭后仅连接本地单片机引擎可参战');
    expect(text).not.toContain('同步底盘功率、弹速与散热参数');

    const fairnessSection = popover.querySelector('[data-room-fairness-section]')!;
    const switches = Array.from(fairnessSection.querySelectorAll('button[role="switch"]'));
    expect(switches).toHaveLength(6);
    const enemyInfoSwitch = switches[4];
    const prevEnemyInfo = useAppStore.getState().lobbyRules.showEnemyInfo;
    clickEl(enemyInfoSwitch);
    expect(useAppStore.getState().lobbyRules.showEnemyInfo).toBe(!prevEnemyInfo);
    expect(ruleSpy).toHaveBeenCalledWith(expect.objectContaining({ showEnemyInfo: !prevEnemyInfo }));

    const allMapTab = Array.from(popover.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '全部可见'
    )!;
    clickEl(allMapTab);
    expect(useAppStore.getState().lobbyRules.minimapVisibility).toBe(2);
    expect(ruleSpy).toHaveBeenLastCalledWith(expect.objectContaining({ minimapVisibility: 2 }));

    // Switch store into multiplayer as non-host regular peer -> read-only banner + disabled switches
    ruleSpy.mockClear();
    act(() => {
      setParticipant('1000-0000-0003', 'RemoteBlue7');
      enterRoom();
    });

    expect(document.body.querySelector('[data-fairness-readonly-banner]')).not.toBeNull();
    const guestSwitches = Array.from(popover.querySelectorAll('button[role="switch"]')) as HTMLButtonElement[];
    expect(guestSwitches.every((sw) => sw.disabled)).toBe(true);
    clickEl(guestSwitches[0]);
    expect(ruleSpy).not.toHaveBeenCalled();
  });

  it('separates 出生排布 into a dedicated 3rd sub-tab, keeping 房间设置 compact and preserving team permission boundaries', () => {
    const formationSpy = vi.fn();
    const update = vi.fn();
    const mp = {
      getSnapshot: () => ({ status: 'connected' }), subscribe: () => () => {},
      updateStartingFormations: update,
    } as unknown as UnifiedMultiplayerManager;

    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    try {
      mountElement(
        <HudRoomPanel
          inline
          defaultExpanded
          defaultTab="settings"
          session={session}
          onFormationChange={formationSpy} multiplayer={mp}
        />,
      );

      const popover = document.body.querySelector('[data-room-popover]')!;
      const tabs = Array.from(popover.querySelectorAll('[data-room-tab]'));
      expect(tabs.map((t) => t.getAttribute('data-room-tab'))).toEqual(['members', 'settings', 'formation']);
      expect(tabs.map((t) => t.textContent?.trim())).toEqual(['房间成员', '房间设置', '出生排布']);
      expect(tabs.every((t) => t.className.includes('whitespace-nowrap'))).toBe(true);

      // 房间设置 renders fairness controls ONLY — spawn formation editor is moved out
      expect(popover.querySelector('[data-room-fairness-section]')).not.toBeNull();
      expect(popover.querySelector('[data-room-formation-section]')).toBeNull();

      // Segmented controls in 房间设置 use full-enclosed bordered pills (全包裹, zero thin bottom underline hairlines)
      const enclosedGroups = Array.from(popover.querySelectorAll('[data-enclosed-segmented="true"]'));
      expect(enclosedGroups).toHaveLength(2);
      const activePills = Array.from(popover.querySelectorAll('[data-segmented-active="true"]'));
      expect(activePills).toHaveLength(2);
      for (const pill of activePills) {
        expect(pill.className).toContain('border-[#38BDF8]');
        expect(pill.querySelector('.h-\\[2px\\]')).toBeNull();
      }

      // Switch to dedicated 出生排布 tab
      clickEl(popover.querySelector('[data-room-tab="formation"]'));
      expect(popover.querySelector('[data-room-fairness-section]')).toBeNull();
      expect(popover.querySelector('[data-room-formation-section]')).not.toBeNull();

      // Solo / Host can edit both Red & Blue slots (auto-swapping duplicates) and reset defaults
      const redFrontLeft = popover.querySelector('[data-formation-select="red-frontLeft"]') as HTMLSelectElement;
      const blueRearRight = popover.querySelector('[data-formation-select="blue-rearRight"]') as HTMLSelectElement;
      expect(redFrontLeft.disabled).toBe(false);
      expect(blueRearRight.disabled).toBe(false);

      changeSelect(redFrontLeft, '4');
      expect(session.getStartingFormations().red.frontLeft).toBe(4);
      expect(formationSpy).toHaveBeenCalledWith('red', expect.objectContaining({ frontLeft: 4 }));

      changeSelect(blueRearRight, '103');
      expect(session.getStartingFormations().blue.rearRight).toBe(103);
      expect(formationSpy).toHaveBeenCalledWith('blue', expect.objectContaining({ rearRight: 103 }));

      const resetBtn = popover.querySelector('[data-formation-reset-btn]') as HTMLButtonElement;
      expect(resetBtn.disabled).toBe(false);
      clickEl(resetBtn);
      expect(session.getStartingFormations().red).toEqual(DEFAULT_RED_FORMATION);
      expect(session.getStartingFormations().blue).toEqual(DEFAULT_BLUE_FORMATION);

      // Multiplayer Red regular member: can edit Red only, Blue strictly read-only, edits go to the host for confirmation
      const membersWithSpectator: RoomMemberView[] = [
        ...makeMembers(),
        {
          uid: '1000-0000-0004', joinSeq: 4, displayName: 'SpecViewer',
          role: 1, robotId: 0, profileId: 'wheel_leg', isReady: false,
          isAdmin: false, isOnline: true, isVerifiedIdentity: true,
          connectionPath: 'lan', rttMs: 18, hasLocalEngine: false,
        },
      ];
      act(() => {
        setParticipant('1000-0000-0002', 'BridgeRed4');
        enterRoom(membersWithSpectator);
      });

      expect(popover.querySelector('[data-formation-team="red"]')?.getAttribute('data-formation-editable')).toBe('true');
      expect(popover.querySelector('[data-formation-team="blue"]')?.getAttribute('data-formation-editable')).toBe('false');
      expect((popover.querySelector('[data-formation-select="red-frontLeft"]') as HTMLSelectElement).disabled).toBe(false);
      expect((popover.querySelector('[data-formation-select="blue-frontLeft"]') as HTMLSelectElement).disabled).toBe(true);

      changeSelect(popover.querySelector('[data-formation-select="red-frontLeft"]') as HTMLSelectElement, '3');
      expect(session.getStartingFormations().red).toEqual(DEFAULT_RED_FORMATION);
      expect(update).toHaveBeenCalledWith(expect.objectContaining({
        red: expect.objectContaining({ frontLeft: 3 }),
      }), 'red');

      // Multiplayer Blue regular member: can edit Blue only, Red strictly read-only
      act(() => {
        setParticipant('1000-0000-0003', 'RemoteBlue7');
      });
      expect(popover.querySelector('[data-formation-team="red"]')?.getAttribute('data-formation-editable')).toBe('false');
      expect(popover.querySelector('[data-formation-team="blue"]')?.getAttribute('data-formation-editable')).toBe('true');
      expect((popover.querySelector('[data-formation-select="red-frontLeft"]') as HTMLSelectElement).disabled).toBe(true);
      expect((popover.querySelector('[data-formation-select="blue-frontLeft"]') as HTMLSelectElement).disabled).toBe(false);

      // Multiplayer Spectator (non-admin): read-only banner, both teams & reset disabled
      act(() => {
        setParticipant('1000-0000-0004', 'SpecViewer');
      });
      expect(popover.querySelector('[data-formation-readonly-banner]')).not.toBeNull();
      expect((popover.querySelector('[data-formation-select="red-frontLeft"]') as HTMLSelectElement).disabled).toBe(true);
      expect((popover.querySelector('[data-formation-select="blue-frontLeft"]') as HTMLSelectElement).disabled).toBe(true);
      expect((popover.querySelector('[data-formation-reset-btn]') as HTMLButtonElement).disabled).toBe(true);
    } finally {
      session.dispose();
    }
  });

  it('allows enabling multiplayer from solo 房间设置 with preserveArenaSession=true, deferring through requestIdentityThen when unauthenticated', async () => {
    const createRoomSpy = vi.fn();
    useAppStore.getState().registerCommands({ createRoom: createRoomSpy });

    mountElement(<HudRoomPanel inline defaultExpanded defaultTab="settings" />);
    const popover = document.body.querySelector('[data-room-popover]')!;
    const mpSection = popover.querySelector('[data-room-multiplayer-section]')!;
    expect(mpSection).not.toBeNull();
    expect(mpSection.textContent).toContain('开启联机');
    expect(mpSection.textContent).toContain('单机模式');

    // 1. Without identity: toggling 开启联机 ON invokes requestIdentityThen (opens identityModal + queues action)
    const enableSwitch = mpSection.querySelector('[data-enable-multiplayer-row] button[role="switch"]') as HTMLButtonElement;
    expect(enableSwitch.getAttribute('aria-checked')).toBe('false');
    clickEl(enableSwitch);
    expect(createRoomSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().openOverlays.identityModal).toBe(true);
    expect(useAppStore.getState().pendingIdentityAction).not.toBeNull();

    // Completing deferred identity action invokes createRoom with preserveArenaSession: true
    const createdIdentity = {
      version: 1 as const, algorithm: 'Ed25519' as const, publicPlayerId: '1000-0000-0099', displayName: 'SoloAce',
      publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
    };
    await act(async () => {
      useAppStore.getState().setIdentity(createdIdentity);
      const pending = useAppStore.getState().consumePendingIdentityAction();
      await pending?.(createdIdentity);
    });
    expect(createRoomSpy).toHaveBeenCalledTimes(1);
    expect(createRoomSpy).toHaveBeenCalledWith(expect.objectContaining({
      roomName: 'SoloAce的房间',
      preserveArenaSession: true,
    }));

    // 2. With existing identity: toggling 开启联机 ON directly invokes createRoom({ preserveArenaSession: true })
    createRoomSpy.mockClear();
    clickEl(document.body.querySelector('[data-room-capsule-trigger]'));
    const popover2 = document.body.querySelector('[data-room-popover]')!;
    const enableSwitch2 = popover2.querySelector('[data-enable-multiplayer-row] button[role="switch"]') as HTMLButtonElement;
    await act(async () => {
      enableSwitch2.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(createRoomSpy).toHaveBeenCalledTimes(1);
    expect(createRoomSpy).toHaveBeenCalledWith(expect.objectContaining({
      roomName: 'SoloAce的房间',
      arenaId: useAppStore.getState().arenaId,
      venueId: useAppStore.getState().venueId,
      preserveArenaSession: true,
    }));

    // 3. In multiplayer with other online members: shows access switches and asks confirmation before returning to solo
    act(() => {
      setParticipant('1000-0000-0001', 'HostRed3');
      enterRoom();
    });
    const mpSection2 = popover2.querySelector('[data-room-multiplayer-section]')!;
    expect(mpSection2.textContent).toMatch(/允许新成员加入|Allow new members/);
    expect(mpSection2.textContent).toMatch(/在大厅公开可见|List in lobby/);
    const mpToggle = mpSection2.querySelector('[data-enable-multiplayer-row] button[role="switch"]') as HTMLButtonElement;
    clickEl(mpToggle);
    expect(mpSection2.querySelector('[data-confirm-solo-banner]')).not.toBeNull();
    expect(useAppStore.getState().currentRoom).not.toBeNull();
    await act(async () => {
      mpSection2.querySelector('[data-confirm-solo-btn]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(useAppStore.getState().currentRoom).toBeNull();
  });
});
