// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatchStage, type MatchRobotSnapshot, type MatchSnapshot } from '@/contracts';
import { audioManager } from '@/audio';
import { PlayerSettingsPanelView } from '@/ui/arena/PlayerSettingsPanelView';
import { SupplyExchangeModals } from '../SupplyExchangeModals';

beforeEach(() => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  return () => language.mockRestore();
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeRobot(overrides: Partial<MatchRobotSnapshot> = {}): MatchRobotSnapshot {
  return {
    robotId: 3,
    team: 'red',
    profileId: 'wheel_leg',
    hp: 200,
    maxHp: 200,
    level: 1,
    experience: 0,
    ammoRemaining: 50,
    ammoReserve: 0,
    currentHeat: 0,
    heatLimit: 100,
    coolingRate: 20,
    chassisPowerWatts: 40,
    chassisPowerLimitWatts: 45,
    superCapEnergyRatio: 1,
    chassisCutSeconds: 0,
    overpowerRemainingSeconds: 0,
    respawnRemainingSeconds: 0,
    respawnTotalSeconds: 15,
    invulnerableSeconds: 0,
    weaknessRemainingSeconds: 0,
    fireLockRemainingSeconds: 0,
    isAlive: true,
    isOnline: true,
    isDisabled: false,
    isHeatLocked: false,
    isRedCardEjected: false,
    yellowCards: 0,
    inSupplyZone: true,
    damageDealt: 0,
    kills: 0,
    rfidMask1: 0,
    rfidMask2: 0,
    buffs: [],
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<MatchSnapshot> = {}): MatchSnapshot {
  return {
    sequence: 1,
    resetSequence: 1,
    arenaId: 'rmuc2027_7v7',
    stage: MatchStage.InProgress,
    phaseRemainingSeconds: 300,
    elapsedSeconds: 120,
    redGold: 800,
    blueGold: 600,
    redBaseHp: 10000,
    blueBaseHp: 10000,
    redOutpostHp: 1000,
    blueOutpostHp: 1000,
    redScore: 0,
    blueScore: 0,
    redControl: 0,
    blueControl: 0,
    winnerTeam: 0,
    winReasonCode: 0,
    currentRound: 1,
    totalRounds: 3,
    robots: [
      makeRobot({ robotId: 1, team: 'red', ammoRemaining: 10 }),
      makeRobot({ robotId: 3, team: 'red', ammoRemaining: 50 }),
    ],
    territories: [],
    rune: {
      angleRad: 0,
      direction: 1,
      redStage: 0,
      blueStage: 0,
      redLitMask: 0,
      blueLitMask: 0,
      redRemainingSec: 0,
      blueRemainingSec: 0,
      isLarge: false,
      isStopped: false,
    },
    customUiGraphics: [],
    muzzleSpeedMps: 24,
    ...overrides,
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactElement): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(node);
  });
  return container;
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  vi.restoreAllMocks();
});

describe('SupplyExchangeModals Official Copy, Backdrop Lock, Silent ESC & Zero UI SFX', () => {
  it('O/I Supply modal disables backdrop close, closes silently on Escape, has ZERO ESC text/tooltips, ZERO extra copy, and ZERO UI SFX', () => {
    const playSfxSpy = vi.spyOn(audioManager, 'playSfx').mockResolvedValue(true);
    const onModalChange = vi.fn();
    const onPlayerAction = vi.fn();
    const snap = makeSnapshot();
    const inf = snap.robots[1];

    const host = mount(
      React.createElement(SupplyExchangeModals, {
        snapshot: snap,
        robot: inf,
        viewerTeam: 'red',
        activeModal: 'ammo',
        onModalChange,
        onPlayerAction,
      }),
    );

    const html = host.innerHTML;
    // Exact official Step 1 wording, ZERO extra copy, ZERO ESC text/tooltips
    expect(html).toContain('17mm弹丸补给面板');
    expect(html).toContain('已有/可兑换允许发弹量');
    expect(html).toContain('50/800');
    expect(html).not.toContain('确认后立即发放允许发弹量');
    expect(html).not.toContain('O键关闭面板');
    expect(html).not.toContain('I键关闭面板');
    expect(html).not.toContain('单价');
    expect(html).not.toContain('剩余配额');
    expect(html).not.toContain('消耗 50 金币');
    expect(html).not.toContain('50 发');
    expect(html).not.toContain('取消');
    expect(html).not.toMatch(/ESC/i);

    const closeBtn = host.querySelector<HTMLButtonElement>('[data-supply-close-btn]')!;
    expect(closeBtn.getAttribute('aria-label')).toBe('关闭');
    expect(closeBtn.getAttribute('title')).toBeNull();

    // Clicking empty backdrop MUST NOT close O/I Supply modal
    const backdrop = host.querySelector<HTMLElement>('[data-supply-backdrop="ammo"]')!;
    act(() => {
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onModalChange).not.toHaveBeenCalled();

    // Advance to Step 2 confirm -> exact official 2 lines + clean 是 / 否 buttons (no [Y]/[N])
    const confirmBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '确定',
    )!;
    act(() => confirmBtn.click());
    const step2 = host.querySelector('[data-supply-step2]')!;
    expect(step2.textContent).toContain('此次兑换将消耗 50 金币，');
    expect(step2.textContent).toContain('请确认是否兑换');
    expect(step2.textContent).not.toContain('[Y]');
    expect(step2.textContent).not.toContain('[N]');

    // Confirm via silent Y key -> invokes buy-ammo with ZERO UI SFX
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyY', bubbles: true }));
    });
    expect(onPlayerAction).toHaveBeenCalledWith('buy-ammo', 50);
    expect(onModalChange).toHaveBeenCalledWith('none');

    // Silent Escape key closes modal without any visible ESC label
    onModalChange.mockClear();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', bubbles: true }));
    });
    expect(onModalChange).toHaveBeenCalledWith('none');
    expect(playSfxSpy).not.toHaveBeenCalled();
  });

  it('H Remote Exchange modal disables backdrop close, closes silently on Escape, has ZERO extra copy/ESC tooltips, and official Step 2 copy', () => {
    const playSfxSpy = vi.spyOn(audioManager, 'playSfx').mockResolvedValue(true);
    const onModalChange = vi.fn();
    const onPlayerAction = vi.fn();
    const snap = makeSnapshot();
    const inf = snap.robots[1];

    const host = mount(
      React.createElement(SupplyExchangeModals, {
        snapshot: snap,
        robot: inf,
        viewerTeam: 'red',
        activeModal: 'hp',
        onModalChange,
        onPlayerAction,
      }),
    );

    const html = host.innerHTML;
    expect(html).toContain('60%血量');
    expect(html).toContain('CTRL + 1');
    expect(html).toContain('17mm弹丸');
    expect(html).toContain('CTRL + 2');
    expect(html).toContain('42mm弹丸');
    expect(html).toContain('CTRL + 3');
    expect(html).toContain('按"H"关闭远程兑换面板');
    expect(html).not.toContain('H键关闭面板');
    expect(html).not.toContain('脱战就绪');
    expect(html).not.toContain('确认后 6 秒生效');
    expect(html).not.toContain('(+120)');
    expect(html).not.toContain('金币');
    expect(html).not.toContain('取消');
    expect(html).not.toMatch(/ESC/i);

    const closeBtn = host.querySelector<HTMLButtonElement>('[data-remote-exchange-close-btn]')!;
    expect(closeBtn.getAttribute('aria-label')).toBe('关闭');
    expect(closeBtn.getAttribute('title')).toBeNull();

    // Clicking empty backdrop MUST NOT close H Remote Exchange modal
    const backdrop = host.querySelector<HTMLElement>('[data-supply-backdrop="hp"]')!;
    act(() => {
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onModalChange).not.toHaveBeenCalled();

    // Open Step 2 for 17mm via CTRL+2 -> exact official wording + 确定 / 取消 without [Y]/[N]
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { code: 'Digit2', ctrlKey: true, bubbles: true }),
      );
    });
    const step2 = host.querySelector('[data-remote-step2]')!;
    expect(step2.textContent).toContain('是否消耗 150 金币');
    expect(step2.textContent).toContain('兑换100发17mm弹丸');
    expect(step2.textContent).not.toContain('[Y]');
    expect(step2.textContent).not.toContain('[N]');

    // Confirm via silent Y key
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyY', bubbles: true }));
    });
    expect(onPlayerAction).toHaveBeenCalledWith('remote-ammo', 100);
    expect(onModalChange).toHaveBeenCalledWith('none');

    // Silent Escape key closes modal
    onModalChange.mockClear();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', bubbles: true }));
    });
    expect(onModalChange).toHaveBeenCalledWith('none');
    expect(playSfxSpy).not.toHaveBeenCalled();
  });

  it('PlayerSettingsPanelView contains zero ESC mention in close button tooltip', () => {
    const html = renderToStaticMarkup(
      React.createElement(PlayerSettingsPanelView, { isOpen: true, onClose: () => {} }),
    );
    expect(html).not.toContain('(P / ESC)');
    expect(html).not.toMatch(/title="[^"]*ESC[^"]*"/i);
  });
});
