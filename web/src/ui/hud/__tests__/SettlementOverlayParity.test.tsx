// @vitest-environment jsdom
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatchStage, type MatchSnapshot } from '@/contracts';
import { SettlementOverlay } from '../SettlementOverlay';

beforeEach(() => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  return () => language.mockRestore();
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeSettledSnapshot(overrides: Partial<MatchSnapshot> = {}): MatchSnapshot {
  return {
    sequence: 10,
    resetSequence: 1,
    arenaId: 'rmuc2027_7v7',
    stage: MatchStage.Settlement,
    phaseRemainingSeconds: 0,
    elapsedSeconds: 215,
    redGold: 840,
    blueGold: 620,
    redBaseHp: 5000,
    blueBaseHp: 0,
    redOutpostHp: 1000,
    blueOutpostHp: 500,
    redScore: 1,
    blueScore: 0,
    redControl: 320,
    blueControl: 180,
    winnerTeam: 1,
    winReasonCode: 1,
    currentRound: 1,
    totalRounds: 3,
    robots: [
      {
        robotId: 3,
        team: 'red',
        profileId: 'infantry',
        hp: 200,
        maxHp: 200,
        level: 3,
        experience: 120,
        ammoRemaining: 100,
        ammoReserve: 0,
        currentHeat: 0,
        heatLimit: 200,
        coolingRate: 20,
        chassisPowerWatts: 40,
        chassisPowerLimitWatts: 60,
        superCapEnergyRatio: 1,
        chassisCutSeconds: 0,
        overpowerRemainingSeconds: 0,
        respawnRemainingSeconds: 0,
        respawnTotalSeconds: 0,
        invulnerableSeconds: 0,
        weaknessRemainingSeconds: 0,
        fireLockRemainingSeconds: 0,
        isAlive: true,
        isOnline: true,
        isDisabled: false,
        isHeatLocked: false,
        isRedCardEjected: false,
        yellowCards: 0,
        inSupplyZone: false,
        damageDealt: 1850,
        kills: 2,
        rfidMask1: 0,
        rfidMask2: 0,
        buffs: [],
      },
      {
        robotId: 103,
        team: 'blue',
        profileId: 'infantry',
        hp: 0,
        maxHp: 200,
        level: 2,
        experience: 80,
        ammoRemaining: 80,
        ammoReserve: 0,
        currentHeat: 0,
        heatLimit: 200,
        coolingRate: 20,
        chassisPowerWatts: 0,
        chassisPowerLimitWatts: 60,
        superCapEnergyRatio: 1,
        chassisCutSeconds: 0,
        overpowerRemainingSeconds: 0,
        respawnRemainingSeconds: 0,
        respawnTotalSeconds: 0,
        invulnerableSeconds: 0,
        weaknessRemainingSeconds: 0,
        fireLockRemainingSeconds: 0,
        isAlive: false,
        isOnline: true,
        isDisabled: false,
        isHeatLocked: false,
        isRedCardEjected: false,
        yellowCards: 0,
        inSupplyZone: false,
        damageDealt: 620,
        kills: 0,
        rfidMask1: 0,
        rfidMask2: 0,
        buffs: [],
      },
    ],
    territories: [],
    controlZones: [],
    recentEvents: [],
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
      isStopped: true,
    },
    customUiGraphics: [],
    muzzleSpeedMps: 25,
    ...overrides,
  };
}

describe('SettlementOverlay native 1:1 close & reset UX parity', () => {
  let hostEl: HTMLDivElement | null = null;
  let root: Root | null = null;

  const mount = (el: React.ReactElement) => {
    hostEl = document.createElement('div');
    document.body.appendChild(hostEl);
    root = createRoot(hostEl);
    act(() => {
      root!.render(el);
    });
  };

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    if (hostEl) {
      hostEl.remove();
      hostEl = null;
    }
    document.body.innerHTML = '';
  });

  it('preserves stats breakdown card, omits custom non-native buttons, and lets host/solo reset via 重置比赛', () => {
    const onRematch = vi.fn();
    mount(
      React.createElement(SettlementOverlay, {
        snapshot: makeSettledSnapshot(),
        viewerTeam: 'red',
        stageOverride: 2,
        canManageRoom: true,
        isMultiplayer: true,
        onRematch,
      }),
    );

    const overlay = document.body.querySelector<HTMLElement>('[data-settlement-overlay]');
    expect(overlay).not.toBeNull();
    const text = overlay!.textContent ?? '';

    // Preserved native stats card content
    expect(text).toContain('单兵伤害量 · 红方');
    expect(text).toContain('单兵伤害量 · 蓝方');
    expect(text).toContain('按下 ESC 关闭该面板');

    // Unrequested custom buttons strictly absent
    expect(text).not.toContain('再来一局');
    expect(text).not.toContain('返回赛场');
    expect(text).not.toContain('返回大厅');

    // Host/Solo has native 重置比赛 action & no guest wait banner
    const resetBtn = overlay!.querySelector<HTMLButtonElement>('[data-settlement-reset-btn]');
    expect(resetBtn).not.toBeNull();
    expect(resetBtn!.textContent).toContain('重置比赛');
    const scroll = overlay!.querySelector<HTMLElement>('[data-settlement-scroll]')!;
    expect(scroll.classList.contains('overflow-y-auto')).toBe(true);
    expect(scroll.querySelector('[data-settlement-metric="damage"]')).not.toBeNull();
    expect(scroll.contains(resetBtn)).toBe(false);
    expect(resetBtn!.parentElement!.classList.contains('shrink-0')).toBe(true);
    expect(scroll.textContent).not.toMatch(/\d+中/);
    expect(overlay!.querySelector('[data-settlement-wait-host]')).toBeNull();

    act(() => {
      resetBtn!.click();
    });
    expect(onRematch).toHaveBeenCalledTimes(1);
  });

  it('blocks non-host multiplayer guests from resetting and shows 等待房主重置比赛 hint', () => {
    const onRematch = vi.fn();
    mount(
      React.createElement(SettlementOverlay, {
        snapshot: makeSettledSnapshot(),
        viewerTeam: 'blue',
        stageOverride: 2,
        canManageRoom: false,
        isMultiplayer: true,
        onRematch,
      }),
    );

    const overlay = document.body.querySelector<HTMLElement>('[data-settlement-overlay]');
    expect(overlay).not.toBeNull();
    expect(overlay!.querySelector('[data-settlement-reset-btn]')).toBeNull();
    // Desktop provides a top-right × close button while withholding the host reset button
    const buttons = Array.from(overlay!.querySelectorAll('button'));
    expect(buttons).toHaveLength(1);
    expect(buttons[0].hasAttribute('data-settlement-close-btn')).toBe(true);

    const waitHint = overlay!.querySelector<HTMLElement>('[data-settlement-wait-host]');
    expect(waitHint).not.toBeNull();
    expect(waitHint!.textContent).toContain('等待房主重置比赛');
    expect(waitHint!.closest('[data-settlement-scroll]')).toBeNull();
    expect(overlay!.querySelector('[data-settlement-esc-hint]')?.textContent).toContain('按下 ESC 关闭该面板');
    expect(onRematch).not.toHaveBeenCalled();
  });

  it('closes strictly on ESC without triggering Return-to-Menu modal on the same keypress', () => {
    const onClose = vi.fn();
    const openEscModal = vi.fn();

    // Mirror App.tsx capture/bubble listener order (App mounts before SettlementOverlay)
    let consumedBySettlement: KeyboardEvent | null = null;
    const appCapture = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' && e.code !== 'Escape') return;
      if (document.querySelector('[data-settlement-overlay]')) {
        consumedBySettlement = e;
      }
    };
    const appBubble = (e: KeyboardEvent) => {
      if ((e.key !== 'Escape' && e.code !== 'Escape') || e.defaultPrevented || e === consumedBySettlement) {
        return;
      }
      openEscModal();
    };
    window.addEventListener('keydown', appCapture, true);
    window.addEventListener('keydown', appBubble, false);

    try {
      mount(
        React.createElement(SettlementOverlay, {
          snapshot: makeSettledSnapshot(),
          viewerTeam: 'red',
          stageOverride: 2,
          canManageRoom: false,
          isMultiplayer: true,
          onClose,
        }),
      );
      expect(document.body.querySelector('[data-settlement-overlay]')).not.toBeNull();

      // First ESC: closes ONLY SettlementOverlay, NEVER opens ArenaEscConfirmModal
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(document.body.querySelector('[data-settlement-overlay]')).toBeNull();
      expect(openEscModal).not.toHaveBeenCalled();

      // Second ESC (after SettlementOverlay is gone): opens ArenaEscConfirmModal normally
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(openEscModal).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', appCapture, true);
      window.removeEventListener('keydown', appBubble, false);
    }
  });
});
