// @vitest-environment jsdom
import React, { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { bindMultiplayerStoreSync, type StartSoloCommandParams } from '@/app/runtime/RuntimeCommandRegistrar';
import type { LobbyRules } from '@/contracts';
import { IdentityService } from '@/identity/IdentityService';
import { LocalEngineClient, UnifiedMultiplayerManager } from '@/net';
import { createRoomBus, flushBus, MemoryStorage } from '@/net/__tests__/roomBus';
import { WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import { HudRoomPanel, getDefaultLobbyRulesForMode } from '../HudRoomPanel';
import { changeSelect, clickEl, enterRoom, makeMembers, mountElement, SAMPLE_ROOM, setParticipant } from './hudRoomFixture';

// Mirror the runtime's single selection commit without booting the physics worker in jsdom.
function startArenaSelection(params: StartSoloCommandParams) {
  useAppStore.getState().setPlayerSelection(params);
}

describe('P0-2 In-Arena Map Switch — Session, Referee & Fairness Matrix Reset', () => {
  it('starts a solo session only for solo maps and sends online map defaults to the current host', () => {
    const startSoloSpy = vi.fn(startArenaSelection);
    const updateRulesSpy = vi.fn();
    const updateArena = vi.fn();
    const mp = {
      getSnapshot: () => ({ status: 'connected' }), subscribe: () => () => {}, updateArena,
    } as unknown as UnifiedMultiplayerManager;
    const store = useAppStore.getState();
    store.setScreen('arena');
    store.setArenaId('rmuc2027_7v7');
    store.setSelectedTeam('red');
    store.setSelectedRobotId(3);
    store.patchLobbyRules({ minimapVisibility: 0, showEnemyInfo: false, followHostRobotParams: true });
    store.registerCommands({
      startSoloSession: startSoloSpy,
      updateLobbyRules: updateRulesSpy,
    });

    mountElement(<HudRoomPanel inline defaultExpanded defaultTab="settings" multiplayer={mp} />);
    const popover = document.body.querySelector('[data-room-popover]')!;

    // Switch 7V7 -> 3V3 in Solo Arena
    const btn3v3 = Array.from(popover.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '3V3',
    )!;
    const selected: number[] = [];
    const stopObserving = useAppStore.subscribe((current, previous) => {
      if (current.arenaId !== previous.arenaId || current.selectedRobotId !== previous.selectedRobotId) {
        selected.push(current.selectedRobotId);
      }
    });
    clickEl(btn3v3);
    stopObserving();
    expect(selected).toEqual([3]);
    expect(useAppStore.getState().arenaId).toBe('rmul2027_3v3');
    expect(startSoloSpy).toHaveBeenCalledTimes(1);
    expect(startSoloSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        arenaId: 'rmul2027_3v3',
        robotId: 3,
        team: 'red',
        initialCameraMode: 1,
      }),
    );
    // Solo fairness matrix reset: minimap=Both(2), enemyInfo=true, upright/spawn=true, followHost=false
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmul2027_3v3', false));
    expect(useAppStore.getState().lobbyRules.minimapVisibility).toBe(2);
    expect(useAppStore.getState().lobbyRules.showEnemyInfo).toBe(true);
    expect(useAppStore.getState().lobbyRules.followHostRobotParams).toBe(false);
    expect(updateRulesSpy).toHaveBeenLastCalledWith(getDefaultLobbyRulesForMode('rmul2027_3v3', false));

    // Switch to Multiplayer as Host, then switch 3V3 -> 1V1 & 1V1 -> 平地
    startSoloSpy.mockClear();
    updateRulesSpy.mockClear();
    act(() => {
      setParticipant('1000-0000-0001', 'HostRed3');
      enterRoom(makeMembers(), { ...SAMPLE_ROOM, format: '3V3' });
    });

    const btn1v1 = Array.from(popover.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '1V1',
    )!;
    clickEl(btn1v1);
    expect(updateArena).toHaveBeenCalledWith('rmul2027_1v1', undefined, getDefaultLobbyRulesForMode('rmul2027_1v1', true));
    expect(startSoloSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().currentRoom?.format).toBe('3V3');

    const btnFlat = Array.from(popover.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '平地',
    )!;
    clickEl(btnFlat);
    expect(updateArena).toHaveBeenLastCalledWith('lab_flat', undefined, getDefaultLobbyRulesForMode('lab_flat', true));
    expect(startSoloSpy).not.toHaveBeenCalled();
  });

  it('rebuilds live WebLocalSession referee & snapshot when switching maps without startSoloSession command', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    try {
      const start = vi.spyOn(session, 'startArena');
      useAppStore.getState().setScreen('arena');
      useAppStore.getState().setArenaId('rmuc2027_7v7');
      useAppStore.getState().setMatchSnapshot(session.getLatestMatchSnapshot());
      expect(session.getLatestMatchSnapshot().arenaId).toBe('rmuc2027_7v7');
      expect(session.getLatestMatchSnapshot().redBaseHp).toBe(10000);

      mountElement(<HudRoomPanel inline defaultExpanded defaultTab="settings" session={session} />);
      const popover = document.body.querySelector('[data-room-popover]')!;
      const btn1v1 = Array.from(popover.querySelectorAll('button[role="tab"]')).find(
        (b) => b.textContent?.trim() === '1V1',
      )!;

      await act(async () => {
        btn1v1.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await start.mock.results.at(-1)?.value;
      });

      expect(session.getLatestMatchSnapshot().arenaId).toBe('rmul2027_1v1');
      expect(session.getLatestMatchSnapshot().redBaseHp).toBe(0);
      expect(useAppStore.getState().matchSnapshot?.arenaId).toBe('rmul2027_1v1');
      // Default store seat is Red 3, which exists in 1V1 -> preserved in driver camera (not forced to spectator!)
      expect(useAppStore.getState().selectedTeam).toBe('red');
      expect(useAppStore.getState().selectedRobotId).toBe(3);
      expect(useAppStore.getState().cameraMode).toBe(1);

      // Switching from a seat absent in target arena (Red 4 on 7V7 -> 1V1) cleanly falls back to spectator
      act(() => {
        useAppStore.getState().setArenaId('rmuc2027_7v7');
        useAppStore.getState().setSelectedTeam('red');
        useAppStore.getState().setSelectedRobotId(4);
      });
      await act(async () => {
        btn1v1.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await start.mock.results.at(-1)?.value;
      });
      expect(useAppStore.getState().selectedTeam).toBe('spectator');
      expect(useAppStore.getState().selectedRobotId).toBe(0);
      expect(useAppStore.getState().cameraMode).toBe(3);
    } finally {
      session.dispose();
    }
  });

  it('switches RoomFormationSection dynamically between 7V7 2x2, 3V3 1x3 row (with live slot swap + immediate repositioning), and 1V1 empty state', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    try {
      await session.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', 3);
      session.setRemotePlayerOnline(7, true, 'tunnel_sentry');
      session.setRemotePlayerOnline(1, true, 'wheel_leg');

      act(() => {
        useAppStore.getState().setArenaId('rmuc2027_7v7');
      });
      mountElement(<HudRoomPanel inline defaultExpanded defaultTab="formation" session={session} />);
      let section = document.body.querySelector('[data-room-formation-section]')!;
      expect(section.getAttribute('data-formation-arena-mode')).toBe('grid-2x2');
      expect(section.querySelectorAll('select')).toHaveLength(8);

      // Switch to 3V3 -> renders 1x3 horizontal row (左 / 中 / 右) with ONLY 7/3/1 (NO 4号步兵)
      act(() => {
        useAppStore.getState().setArenaId('rmul2027_3v3');
      });
      section = document.body.querySelector('[data-room-formation-section]')!;
      expect(section.getAttribute('data-formation-arena-mode')).toBe('row-3v3');
      expect(section.querySelectorAll('select')).toHaveLength(6);
      expect(section.textContent).not.toContain('4 号步兵');

      const redLeftSelect = section.querySelector('[data-formation-select="red-left"]') as HTMLSelectElement;
      const redCenterSelect = section.querySelector('[data-formation-select="red-center"]') as HTMLSelectElement;
      const redRightSelect = section.querySelector('[data-formation-select="red-right"]') as HTMLSelectElement;
      expect(redLeftSelect.value).toBe('7');
      expect(redCenterSelect.value).toBe('3');
      expect(redRightSelect.value).toBe('1');

      // Swap Red 1 into Left via select change -> Red 7 swaps to Right & Standby physics positions update immediately!
      changeSelect(redLeftSelect, '1');
      expect(session.getTeam3v3Formation('red')).toEqual({ left: 1, center: 3, right: 7 });
      expect(session.getPhysicsBridge().getRobotState(1)!.position.x).toBeCloseTo(3.97, 3);
      expect(session.getPhysicsBridge().getRobotState(7)!.position.x).toBeCloseTo(5.53, 3);

      // Click 恢复默认排布 -> restores { left: 7, center: 3, right: 1 } cleanly
      const resetBtn = section.querySelector('[data-formation-reset-btn]') as HTMLButtonElement;
      expect(resetBtn.disabled).toBe(false);
      clickEl(resetBtn);
      expect(session.getTeam3v3Formation('red')).toEqual({ left: 7, center: 3, right: 1 });
      expect(session.getPhysicsBridge().getRobotState(7)!.position.x).toBeCloseTo(3.97, 3);

      // Switch to 1V1 -> empty formation panel with ZERO selects and ZERO reset button
      act(() => {
        useAppStore.getState().setArenaId('rmul2027_1v1');
      });
      section = document.body.querySelector('[data-room-formation-section]')!;
      expect(section.getAttribute('data-formation-arena-mode')).toBe('none');
      expect(section.querySelector('[data-formation-empty]')?.textContent).toContain('1V1 模式无出生排布配置');
      expect(section.querySelectorAll('select')).toHaveLength(0);
      expect(section.querySelector('[data-formation-reset-btn]')).toBeNull();
    } finally {
      session.dispose();
    }
  });
});

describe('WT-45: In-Room Room-Settings Transitions Reset Fairness Defaults Atomically', () => {
  it('Solo in-room: resets EVERY fairness rule on arena switches (7V7 -> 3V3 -> 7V7) and on enabling multiplayer', async () => {
    const startSoloSpy = vi.fn(startArenaSelection);
    const updateRulesSpy = vi.fn();
    const createRoomSpy = vi.fn().mockResolvedValue(undefined);

    const store = useAppStore.getState();
    setParticipant('1000-0000-0045', 'SoloHost45');
    store.setScreen('arena');
    store.setArenaId('rmuc2027_7v7');
    store.registerCommands({
      startSoloSession: startSoloSpy,
      updateLobbyRules: updateRulesSpy,
      createRoom: createRoomSpy,
    });

    mountElement(<HudRoomPanel inline defaultExpanded defaultTab="settings" />);
    const popover = document.body.querySelector('[data-room-popover]')!;
    const fairnessSection = popover.querySelector('[data-room-fairness-section]')!;

    // Flip ALL 8 fairness switches + minimap away from Solo defaults
    const switches = Array.from(fairnessSection.querySelectorAll('button[role="switch"]'));
    expect(switches).toHaveLength(8);
    for (const sw of switches) clickEl(sw);
    const minimapOff = Array.from(fairnessSection.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '关闭',
    )!;
    clickEl(minimapOff);
    expect(useAppStore.getState().lobbyRules).toEqual({
      allowDirectControl: false,
      allowManualSentryControl: false,
      followHostRobotParams: true,
      allowRobotUpright: false,
      allowReturnToSpawn: false,
      minimapVisibility: 0,
      allowOverheadHealthBars: false,
      showEnemyInfo: false,
      allowExtraCameras: false,
      allowDebugMode: false,
    });

    // 1. Switch 7V7 -> 3V3 -> EVERY fairness rule resets to Solo 3V3 defaults (minimap = 2)
    const tabByLabel = (label: string) =>
      Array.from(fairnessSection.querySelectorAll('button[role="tab"]')).find((b) => b.textContent?.trim() === label)!;
    clickEl(tabByLabel('3V3'));
    expect(useAppStore.getState().arenaId).toBe('rmul2027_3v3');
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmul2027_3v3', false));
    expect(updateRulesSpy).toHaveBeenLastCalledWith(getDefaultLobbyRulesForMode('rmul2027_3v3', false));

    // Flip rules away from defaults again on 3V3, then switch 3V3 -> 7V7 -> EVERY rule resets to Solo 7V7 defaults
    for (const sw of Array.from(fairnessSection.querySelectorAll('button[role="switch"]'))) clickEl(sw);
    clickEl(tabByLabel('仅己方'));
    expect(useAppStore.getState().lobbyRules.minimapVisibility).toBe(1);
    expect(useAppStore.getState().lobbyRules.followHostRobotParams).toBe(true);

    clickEl(tabByLabel('7V7'));
    expect(useAppStore.getState().arenaId).toBe('rmuc2027_7v7');
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmuc2027_7v7', false));

    // 2. Flip rules away from defaults again, then toggle 开启联机 ON -> resets to Online 7V7 defaults (minimap = 1)
    for (const sw of Array.from(fairnessSection.querySelectorAll('button[role="switch"]'))) clickEl(sw);
    clickEl(tabByLabel('关闭'));
    const enableMpSwitch = popover.querySelector('[data-enable-multiplayer-row] button[role="switch"]')!;
    await act(async () => {
      enableMpSwitch.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmuc2027_7v7', true));
    expect(createRoomSpy).toHaveBeenCalledWith(expect.objectContaining({
      arenaId: 'rmuc2027_7v7',
      rules: getDefaultLobbyRulesForMode('rmuc2027_7v7', true),
      preserveArenaSession: true,
    }));
  });

  it('Live Multiplayer Host + Guest: switching arena (7V7 <-> 3V3), toggling allowJoin, and returning to Solo reset BOTH Host store & synced Guest snapshot atomically', async () => {
    const network = createRoomBus();
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const hostId = await hostIdSvc.createIdentity('HostWT45');
    const guestIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await guestIdSvc.createIdentity('GuestWT45');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      network,
    });
    const guestMgr = new UnifiedMultiplayerManager({
      identityService: guestIdSvc,
      localEngineClient: new LocalEngineClient(),
      network,
    });

    const hostSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
    });

    try {
      useAppStore.getState().setIdentity(hostId);
      useAppStore.getState().setScreen('arena');
      useAppStore.getState().setArenaId('rmuc2027_7v7');
      bindMultiplayerStoreSync(hostMgr, undefined, hostSession);

      await hostMgr.hostRoom({
        roomName: 'WT45 Fairness Defaults Room',
        arenaId: 'rmuc2027_7v7',
        venueId: 'default_studio',
        roomCode: '454545',
        broadcastInLobby: false,
      });
      await guestMgr.joinRoomByCode('454545');
      await flushBus();

      expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmuc2027_7v7', true));
      expect(guestMgr.getSnapshot().rules).toEqual(getDefaultLobbyRulesForMode('rmuc2027_7v7', true));

      mountElement(
        <HudRoomPanel inline defaultExpanded defaultTab="settings" session={hostSession} multiplayer={hostMgr} />,
      );
      const popover = document.body.querySelector('[data-room-popover]')!;
      const fairnessSection = popover.querySelector('[data-room-fairness-section]')!;
      const tabByLabel = (label: string) =>
        Array.from(fairnessSection.querySelectorAll('button[role="tab"]')).find((b) => b.textContent?.trim() === label)!;

      // Customize ALL fairness rules away from 7V7 online defaults via Host UI
      const customModifiedRules: LobbyRules = {
        allowDirectControl: true,
        allowManualSentryControl: true,
        followHostRobotParams: true,
        allowRobotUpright: true,
        allowReturnToSpawn: true,
        minimapVisibility: 2,
        allowOverheadHealthBars: true,
        showEnemyInfo: true,
        allowExtraCameras: true,
        allowDebugMode: false,
      };
      act(() => {
        hostMgr.applyLobbyRules(customModifiedRules);
      });
      await flushBus();
      expect(useAppStore.getState().lobbyRules).toEqual(customModifiedRules);
      expect(guestMgr.getSnapshot().rules).toEqual(customModifiedRules);

      // 1. Host switches 7V7 -> 3V3 -> minimap becomes 关闭(0) & ALL rules reset to 3V3 online defaults on Host AND Guest!
      await act(async () => {
        tabByLabel('3V3').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await flushBus();
      });
      const expected3v3 = getDefaultLobbyRulesForMode('rmul2027_3v3', true);
      expect(expected3v3.minimapVisibility).toBe(0);
      expect(useAppStore.getState().arenaId).toBe('rmul2027_3v3');
      expect(useAppStore.getState().lobbyRules).toEqual(expected3v3);
      expect(hostMgr.getSnapshot().rules).toEqual(expected3v3);
      expect(guestMgr.getSnapshot().arenaId).toBe('rmul2027_3v3');
      expect(guestMgr.getSnapshot().rules).toEqual(expected3v3);

      // 2. Modify rules away from defaults on 3V3, then switch 3V3 -> 7V7 -> minimap becomes 仅己方(1) & all 5 control rules reset!
      act(() => {
        hostMgr.applyLobbyRules({
          allowDirectControl: false,
          allowManualSentryControl: true,
          followHostRobotParams: true,
          allowRobotUpright: true,
          allowReturnToSpawn: true,
          minimapVisibility: 2,
          allowOverheadHealthBars: true,
          showEnemyInfo: true,
          allowExtraCameras: true,
        });
      });
      await flushBus();
      expect(guestMgr.getSnapshot().rules.minimapVisibility).toBe(2);
      expect(guestMgr.getSnapshot().rules.allowDirectControl).toBe(false);

      await act(async () => {
        tabByLabel('7V7').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await flushBus();
      });
      const expected7v7 = getDefaultLobbyRulesForMode('rmuc2027_7v7', true);
      expect(expected7v7.minimapVisibility).toBe(1);
      expect(useAppStore.getState().arenaId).toBe('rmuc2027_7v7');
      expect(useAppStore.getState().lobbyRules).toEqual(expected7v7);
      expect(hostMgr.getSnapshot().rules).toEqual(expected7v7);
      expect(guestMgr.getSnapshot().arenaId).toBe('rmuc2027_7v7');
      expect(guestMgr.getSnapshot().rules).toEqual(expected7v7);

      // 3. Modify rules again, then toggle 允许新成员加入 (allowJoin) OFF -> BOTH Host store & Guest snapshot reset to 7V7 online defaults!
      act(() => {
        hostMgr.applyLobbyRules({
          allowManualSentryControl: true,
          followHostRobotParams: true,
          allowRobotUpright: true,
          minimapVisibility: 2,
        });
      });
      await flushBus();
      expect(guestMgr.getSnapshot().rules.minimapVisibility).toBe(2);

      const mpSection = popover.querySelector('[data-room-multiplayer-section]')!;
      const mpSwitches = Array.from(mpSection.querySelectorAll('button[role="switch"]'));
      expect(mpSwitches.length).toBeGreaterThanOrEqual(2);
      // mpSwitches[1] is 允许新成员加入
      await act(async () => {
        mpSwitches[1].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await flushBus();
      });
      expect(hostMgr.getSnapshot().allowJoin).toBe(false);
      expect(useAppStore.getState().lobbyRules).toEqual(expected7v7);
      expect(hostMgr.getSnapshot().rules).toEqual(expected7v7);
      expect(guestMgr.getSnapshot().rules).toEqual(expected7v7);

      // 4. Switch back to Solo (关闭联机 -> 确认切回单机) -> Host store immediately becomes Solo defaults (minimap = 2)
      await act(async () => {
        mpSwitches[0].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
      await act(async () => {
        popover.querySelector('[data-confirm-solo-btn]')!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
        await flushBus();
      });
      const expectedSolo7v7 = getDefaultLobbyRulesForMode('rmuc2027_7v7', false);
      expect(expectedSolo7v7.minimapVisibility).toBe(2);
      expect(useAppStore.getState().currentRoom).toBeNull();
      expect(useAppStore.getState().lobbyRules).toEqual(expectedSolo7v7);
      expect(guestMgr.getSnapshot().connectionNotice).toEqual({ reason: 'closed', blocking: true });
      expect(guestMgr.isMutationFrozen()).toBe(true);
      expect(guestMgr.getConnectedPeerIds()).toEqual([]);
    } finally {
      await act(async () => {
        await guestMgr.dispose();
        await hostMgr.dispose();
        hostSession.dispose();
      });
    }
  });
});
