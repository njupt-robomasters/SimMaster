// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { click, mount, setInputValue } from './panelHarness';
import { matchSnapshot, playerRobot } from './scenarioData';
import { MatchStage, type MatchSnapshot } from '@/contracts';
import { isEditableElement } from '@/input';
import { WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import { ArenaViewportController } from '@/app/ArenaViewportController';
import { PlayerSettingsPanelView } from '@/ui/arena/PlayerSettingsPanelView';
import { QuickSimPopover } from '@/ui/arena/QuickSimPopover';
import { canRobotUseLocalSupplyZone, deriveSupplyModalsState } from '@/ui/hud/overlays/supplyModalState';

describe('Player settings', () => {
  it('keeps VSync, video orientation and channel controls and calls the supplied login handler once', async () => {
    const selectSeatSpy = vi.fn();
    const onApplySpy = vi.fn();
    const onCloseSpy = vi.fn();
    useAppStore.getState().registerCommands({ selectSeat: selectSeatSpy });

    const container = await mount(
      <PlayerSettingsPanelView isOpen onClose={onCloseSpy} onApply={onApplySpy} />,
    );
    expect(container.textContent).toContain('垂直同步');
    expect(container.textContent).not.toContain('链路状态');
    expect(container.textContent).not.toContain('画质预设');
    expect(container.textContent).toContain('帧率设置');
    expect(container.textContent).toContain('图传方向');
    expect(container.textContent).toContain('信道配置');
    const vtxChannelSelect = container.querySelector<HTMLSelectElement>('select[aria-label="信道配置"]');
    expect(vtxChannelSelect).not.toBeNull();
    expect(vtxChannelSelect!.disabled).toBe(true);
    expect(vtxChannelSelect!.className).toContain('disabled:cursor-not-allowed');
    expect(vtxChannelSelect!.selectedOptions[0]?.textContent).toBe('自动');

    const applyBtn = Array.from(container.querySelectorAll('button')).find((b) => {
      const txt = b.textContent?.trim();
      return txt === '登录' || txt === '登出';
    }) ?? null;
    await click(applyBtn);

    expect(onApplySpy).toHaveBeenCalledTimes(1);
    expect(selectSeatSpy).not.toHaveBeenCalled();
    expect(onCloseSpy).toHaveBeenCalledTimes(1);
  });

  it('edits and resets performance in place and handles P or Escape from focused controls', async () => {
    const onApplySpy = vi.fn();
    const onCloseSpy = vi.fn();
    const onSensSpy = vi.fn();
    const onPerfSpy = vi.fn();
    useAppStore.getState().setSelectedTeam('red');
    useAppStore.getState().setSelectedRobotId(3);

    const container = await mount(
      <PlayerSettingsPanelView
        isOpen
        onClose={onCloseSpy}
        onApply={onApplySpy}
        onSensitivityChange={onSensSpy}
        onPerformanceChange={onPerfSpy}
      />,
    );
    const sensSlider = container.querySelector<HTMLInputElement>('input[type="range"][aria-label="控制灵敏度"]')!;
    await setInputValue(sensSlider, 62);
    expect(onSensSpy).toHaveBeenCalledWith(62);
    expect(onApplySpy).not.toHaveBeenCalled();
    expect(onCloseSpy).not.toHaveBeenCalled();

    const chassisSel = container.querySelector<HTMLSelectElement>('select[aria-label="底盘类型"]')!;
    act(() => {
      chassisSel.value = 'power';
      chassisSel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onPerfSpy).toHaveBeenCalledWith(3, 'power', 'cooling');
    expect(onApplySpy).not.toHaveBeenCalled();
    expect(onCloseSpy).not.toHaveBeenCalled();

    const resetBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '一键重置',
    )!;
    await click(resetBtn);
    expect(onSensSpy).toHaveBeenLastCalledWith(36);
    expect(onPerfSpy).toHaveBeenLastCalledWith(3, 'health', 'cooling');
    expect(onApplySpy).not.toHaveBeenCalled();
    expect(onCloseSpy).not.toHaveBeenCalled();

    // Select and range inputs keep the panel shortcuts while text inputs consume typing.
    expect(isEditableElement(chassisSel)).toBe(false);
    expect(isEditableElement(sensSlider)).toBe(false);
    const textInput = document.createElement('input');
    textInput.type = 'text';
    expect(isEditableElement(textInput)).toBe(true);

    act(() => {
      chassisSel.focus();
      chassisSel.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', code: 'KeyP', bubbles: true, cancelable: true }));
    });
    expect(onCloseSpy).toHaveBeenCalledTimes(1);

    act(() => {
      sensSlider.focus();
      sensSlider.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onCloseSpy).toHaveBeenCalledTimes(2);
  });

  it('preserves active match time and per-robot settings across logout and seat changes', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 3,
    });
    const ctrl = new ArenaViewportController({}, { runtime: { session } as never });
    try {
      session.setRobotParameters({ projectileMuzzleSpeedMps: 19.5, autoAimMode: 'both' });
      session.getRefereeEngine().skipToStage(MatchStage.InProgress);
      session.getRefereeEngine().advance(15);
      useAppStore.getState().setArenaId('rmuc2027_7v7');
      useAppStore.getState().setSelectedTeam('red');
      useAppStore.getState().setSelectedRobotId(3);

      const settings = {
        profileId: 'wheel_leg', controlSource: 'direct', autoAimMode: 'enemy',
        sensitivity: 50, chassisPriority: 'health', weaponPriority: 'cooling',
      } as const;
      await ctrl.applyPlayerVehicleConfig({ ...settings, team: 'spectator', robotId: 0 }, null);
      expect(session.getRefereeEngine().currentStage).toBe(MatchStage.InProgress);
      expect(session.isSpectatorMode()).toBe(true);
      expect(session.getLatestMatchSnapshot().elapsedSeconds).toBeCloseTo(15, 2);

      await ctrl.applyPlayerVehicleConfig({ ...settings, team: 'red', robotId: 4 }, null);
      expect(session.getRefereeEngine().currentStage).toBe(MatchStage.InProgress);
      expect(session.isSpectatorMode()).toBe(false);
      expect(session.getRefereeEngine().getRobotInternal(4)?.isOnline).toBe(true);
      expect(session.getRobotParameters().projectileMuzzleSpeedMps).toBe(19.5);
      await ctrl.applyPlayerVehicleConfig({ ...settings, team: 'red', robotId: 1 }, null);
      expect(session.getRobotParameters()).toMatchObject({
        projectileMuzzleSpeedMps: 16, projectileSpeedRangeMps: 0.2,
      });
      expect(session.getRobotParameters(4).projectileMuzzleSpeedMps).toBe(19.5);
    } finally {
      ctrl.dispose();
      session.dispose();
    }
  });
});

describe('Quick simulation and supply', () => {
  it('selects a profile through the seat command and disables changes during play', async () => {
    const switchSpy = vi.fn().mockResolvedValue(undefined);
    const st = useAppStore.getState();
    st.setScreen('arena');
    st.setSelectedTeam('red');
    st.setSelectedRobotId(3);
    st.setSelectedProfileId('wheel_leg');
    st.registerCommands({ switchPlayerRobot: switchSpy });

    const container = await mount(<QuickSimPopover onClose={() => {}} />);
    const profileSelect = container.querySelector<HTMLSelectElement>('select[aria-label="当前战车"]')!;
    expect(profileSelect.disabled).toBe(false);
    const otherProfile = useAppStore.getState().robotCatalog.find((r) => r.profileId !== 'wheel_leg')!.profileId;
    act(() => {
      profileSelect.value = otherProfile;
      profileSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // The serialized command owns the selection change once the seat is accepted.
    expect(useAppStore.getState().selectedProfileId).toBe('wheel_leg');
    expect(switchSpy).toHaveBeenCalledWith(expect.objectContaining({ robotId: 3, profileId: otherProfile }));
    const inProgressSnap = matchSnapshot({
      sequence: 2, phaseRemainingSeconds: 400, elapsedSeconds: 20, robots: [playerRobot(otherProfile)],
    });
    act(() => {
      useAppStore.getState().setMatchSnapshot(inProgressSnap);
    });
    expect(profileSelect.disabled).toBe(true);
  });

  it('dims pending sensor switches only once when the sensor bridge is available', async () => {
    useAppStore.getState().patchCapabilities({ availableMcuBackends: ['qemu'], canBridgeWslSensors: false });
    useAppStore.getState().setControlSource('mcu');
    const simContainer = await mount(
      <QuickSimPopover onClose={() => {}} />,
    );
    expect(simContainer.querySelector('[data-sim-sensors-section]')).toBeNull();
    act(() => {
      const state = useAppStore.getState();
      state.patchCapabilities({ canBridgeWslSensors: true });
      state.setSensorPending('serial', 'mounting');
      state.setSensorPending('camera', 'unmounting');
    });
    const sensors = simContainer.querySelector('[data-sim-sensors-section]');
    expect(sensors).not.toBeNull();
    const switches = Array.from(sensors!.querySelectorAll('button[role="switch"]'));
    const disabledSwitches = switches.filter((sw) => (sw as HTMLButtonElement).disabled);
    expect(disabledSwitches.length).toBeGreaterThanOrEqual(2);
    for (const sw of disabledSwitches) {
      expect(sw.closest('.opacity-65')).toBeNull();
    }
  });

  it('applies the training arena ammo exception and checks home base and outpost control', () => {
    const baseRobot = playerRobot(useAppStore.getState().robotCatalog.find((r) => r.profileId !== 'wheel_leg')!.profileId);
    const inProgressSnap = matchSnapshot({
      sequence: 2, phaseRemainingSeconds: 400, elapsedSeconds: 20, robots: [baseRobot],
    });
    // The training arena bypasses the team ammo cap.
    const flatSnap: MatchSnapshot = {
      ...inProgressSnap,
      arenaId: 'lab_flat',
      stage: MatchStage.NotStarted,
      redGold: 9999,
      redAmmoPurchased: 1000,
      robots: [
        { ...baseRobot, robotId: 1, ammoRemaining: 999 },
        { ...baseRobot, robotId: 3, ammoRemaining: 999 },
        { ...baseRobot, robotId: 4, ammoRemaining: 999 },
      ],
    };
    const flatState = deriveSupplyModalsState({
      snapshot: flatSnap,
      robot: flatSnap.robots[1],
      viewerTeam: 'red',
      activeModal: 'ammo',
      supplyAmount: 50,
      outOfCombatSeconds: 0,
    });
    expect(flatState.localSupplyError).toBeNull();
    expect(flatState.maxPurchasable).toBeGreaterThanOrEqual(100);

    // Own base and friendly outpost are RFID bits 2 and 8.
    const redBaseRobot = { ...baseRobot, ammoRemaining: 0, inSupplyZone: false, rfidMask1: 1 << 2 };
    const base7v7Snap: MatchSnapshot = {
      ...inProgressSnap,
      robots: [redBaseRobot],
      territories: [
        {
          team: 'red', kind: 0, fullOwner: 'red', temporaryOwner: 'none',
          captureProgressSeconds: 0, fullControlProgressSeconds: 0, highGroundHolder: 'none',
        },
      ],
    };
    expect(canRobotUseLocalSupplyZone(base7v7Snap, redBaseRobot)).toBe(true);
    expect(
      deriveSupplyModalsState({
        snapshot: base7v7Snap,
        robot: redBaseRobot,
        viewerTeam: 'red',
        activeModal: 'ammo',
        supplyAmount: 50,
        outOfCombatSeconds: 0,
      }).localSupplyError,
    ).toBeNull();

    const redOutpostRobot = { ...baseRobot, ammoRemaining: 0, inSupplyZone: false, rfidMask1: 1 << 8 };
    expect(canRobotUseLocalSupplyZone(base7v7Snap, redOutpostRobot)).toBe(true);

    const capturedOutpostSnap: MatchSnapshot = {
      ...base7v7Snap,
      territories: [
        {
          team: 'red', kind: 0, fullOwner: 'red', temporaryOwner: 'blue',
          captureProgressSeconds: 0, fullControlProgressSeconds: 0, highGroundHolder: 'none',
        },
      ],
    };
    expect(canRobotUseLocalSupplyZone(capturedOutpostSnap, redOutpostRobot)).toBe(false);
  });
});
