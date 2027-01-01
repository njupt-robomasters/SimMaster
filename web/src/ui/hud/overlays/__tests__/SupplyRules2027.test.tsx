// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MatchStage, NATIVE_KEY_BINDINGS,
  type MatchRobotSnapshot, type MatchSnapshot, type TeamSide,
} from '@/contracts';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { RefereeTerritoryKind } from '@/sim/referee/RuleSet2027';
import { useAppStore } from '@/store';
import { pendingDeliveryFor } from '@/ui/viewport/playerView';
import { DeliveryCountdownBanner } from '../DeliveryCountdownBanner';
import { SupplyExchangeModals } from '../SupplyExchangeModals';
import { canRobotUseLocalSupplyZone, deriveSupplyModalsState } from '../supplyModalState';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const base = new RefereeEngine2027('rmuc2027_7v7', () => 0.4).getSnapshot();
const running: MatchSnapshot = {
  ...base, stage: MatchStage.InProgress, elapsedSeconds: 120, redGold: 800, blueGold: 520,
};
function seat(robotId: number, patch: Partial<MatchRobotSnapshot> = {}): MatchRobotSnapshot {
  return {
    ...base.robots.find((r) => r.robotId === robotId)!,
    inSupplyZone: false, activeZoneMask: 1, ...patch,
  };
}
function quote(robot: MatchRobotSnapshot, patch: Partial<MatchSnapshot> = {}, supplyAmount = 50) {
  return deriveSupplyModalsState({
    snapshot: { ...running, ...patch }, robot, viewerTeam: robot.team, activeModal: 'ammo',
    supplyAmount, outOfCombatSeconds: 0,
  });
}

let root: Root;
let host: HTMLDivElement;
const send = vi.fn();
const switchPanel = vi.fn();
beforeEach(() => {
  vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  useAppStore.setState({ keyBindings: { ...NATIVE_KEY_BINDINGS } });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  useAppStore.setState({ keyBindings: { ...NATIVE_KEY_BINDINGS } });
});

function panel(
  robot: MatchRobotSnapshot | undefined,
  activeModal: 'ammo' | 'hp' | 'none' = 'ammo',
  patch: Partial<MatchSnapshot> = {},
  viewerTeam: TeamSide = robot?.team ?? 'red',
) {
  const snapshot = { ...running, ...patch };
  act(() => root.render(
    <SupplyExchangeModals snapshot={snapshot} robot={robot} viewerTeam={viewerTeam}
      activeModal={activeModal} onPlayerAction={send} onModalChange={switchPanel} />,
  ));
}

function key(code: string, options: KeyboardEventInit = {}, target: EventTarget = window) {
  act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true, ...options })); });
}

describe('RMUC local supply, Table 5-7', () => {
  it.each([0, 2, 8, 10])('RFID bit %i buys locally with the same action and quote', (bit) => {
    const infantry = seat(3, { activeZoneMask: 1 << bit });
    panel(infantry);
    key('Enter');
    expect(host.querySelector('[data-supply-step2]')?.textContent).toContain('50 金币');
    key('KeyY');
    expect(send.mock.calls).toEqual([['buy-ammo', 50]]);
  });

  it('honors the friendly full owner, temporary control, side, and the effective mask', () => {
    const blue = seat(103, { activeZoneMask: 1 << 8 });
    const post = running.territories.find((p) => p.kind === RefereeTerritoryKind.Outpost && p.team === 'red')!;
    expect(canRobotUseLocalSupplyZone(running, blue)).toBe(false);
    const friendly = { ...post, fullOwner: 'blue' as const };
    expect(canRobotUseLocalSupplyZone({ ...running, territories: [friendly] }, blue)).toBe(true);
    expect(canRobotUseLocalSupplyZone({
      ...running, territories: [{ ...friendly, temporaryOwner: 'red' }],
    }, blue)).toBe(false);
    expect(canRobotUseLocalSupplyZone(running, seat(103, { activeZoneMask: 1 << 3 }))).toBe(true);
    expect(canRobotUseLocalSupplyZone(running, seat(103, { activeZoneMask: 1 << 2 }))).toBe(false);
    expect(canRobotUseLocalSupplyZone(running, seat(3, { activeZoneMask: 0, rfidMask1: 1 }))).toBe(false);
  });

  it('prices an uninstalled heavy launcher at 10/round and keeps the 17/42 mm ledgers independent', () => {
    const heavy = seat(1, { heavyInstalled: false, heavyUnlocked: false, ammoRemaining: -4 });
    const mixed = { redAmmoPurchased: 1000, redAmmo42Purchased: 97, redGold: 39 };
    expect(quote(heavy, mixed)).toMatchObject({ maxPurchasable: 3, localSupplyCost: 30, localSupplyError: null });
    expect(quote(heavy, { ...mixed, redGold: 10 })).toMatchObject({ maxPurchasable: 1, localSupplyCost: 10 });
    expect(quote(heavy, { ...mixed, redGold: 9 }).localSupplyError).toContain('金币不足');
    expect(quote(heavy, { redAmmo42Purchased: 100 }).localSupplyError).toContain('上限');
    expect(quote(seat(3), mixed).localSupplyError).toContain('上限');
    expect(quote(seat(3, { ammoRemaining: 999 }), { redAmmo42Purchased: 100 }).maxPurchasable).toBe(800);
    expect(quote(seat(101), { ...mixed, blueAmmo42Purchased: 89 }).maxPurchasable).toBe(11);
    expect(quote(seat(103), { ...mixed, blueAmmoPurchased: 965 }).maxPurchasable).toBe(30);
    panel(heavy, 'ammo', mixed);
    key('Enter');
    key('KeyY');
    expect(send.mock.calls).toEqual([['buy-ammo', 3]]);
  });

  it('requires a new confirmation after a teammate consumes part of the quota', () => {
    const infantry = seat(3);
    panel(infantry);
    key('Enter');
    panel(infantry, 'ammo', { redAmmoPurchased: 980 });
    expect(host.querySelector('[data-supply-step2]')).toBeNull();
    key('KeyY');
    expect(send).not.toHaveBeenCalled();
    key('Enter');
    key('KeyY');
    expect(send.mock.calls).toEqual([['buy-ammo', 20]]);
  });

  it('keeps league supply local and uncapped, with no 1V1 exchange', () => {
    const three = { arenaId: 'rmul2027_3v3' as const, redGold: 2000, redAmmoPurchased: 1000 };
    expect(quote(seat(3), three).maxPurchasable).toBe(2000);
    expect(quote(seat(3, { activeZoneMask: 1 << 2 }), three).localSupplyError).toContain('未在补给区');
    panel(seat(3), 'hp', three);
    expect(host.childElementCount).toBe(0);
    panel(seat(3), 'ammo', { arenaId: 'rmul2027_1v1' });
    expect(host.childElementCount).toBe(0);
  });

  it('rejects empty, unseated, wrong-team, offline and excluded users before binding keys', () => {
    for (const robot of [
      undefined, seat(103), seat(7), seat(6), seat(3, { isOnline: false }),
      seat(3, { hasParticipated: false }), seat(3, { isRedCardEjected: true }), seat(3, { screenBlockSeconds: 2 }),
    ]) {
      panel(robot, 'hp', {}, 'red');
      expect(host.childElementCount).toBe(0);
      key('Digit1', { ctrlKey: true });
      key('KeyY');
    }
    panel(seat(3), 'ammo', {}, 'spectator');
    expect(host.childElementCount).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('RMUC direct orders and in-flight state', () => {
  it('uses only the ordering side’s base for logistics and rechecks cost and combat state', () => {
    const infantry = seat(3, { maxHp: 400 });
    const damaged = { redBaseHp: 5000 };
    expect(quote(infantry, damaged)).toMatchObject({ remoteHpPercent: 45, remoteHpRestoreAmount: 180, remoteHpCost: 90 });
    expect(quote(seat(103, { maxHp: 400 }), damaged).remoteHpPercent).toBe(60);
    panel(infantry, 'hp', damaged);
    key('Digit1', { ctrlKey: true });
    expect(host.querySelector('[data-remote-step2]')?.textContent).toContain('45%');
    panel(infantry, 'hp', { ...damaged, elapsedSeconds: 120.1 });
    key('KeyY');
    expect(send).not.toHaveBeenCalled();
    key('Digit1', { ctrlKey: true });
    panel({ ...infantry, outOfCombatSeconds: 0.01 }, 'hp', { ...damaged, elapsedSeconds: 120.1 });
    key('KeyY');
    expect(send).not.toHaveBeenCalled();
    panel(infantry, 'hp', damaged);
    key('Digit1', { ctrlKey: true });
    key('KeyY');
    expect(send.mock.calls).toEqual([['buy-hp', 180]]);
  });

  it('allows different order types at once and shows each through the final 10 ms', () => {
    const ammo = seat(3, { pendingAmmoDelaySeconds: 0.01, pendingAmmoAmount: 100 });
    expect(quote(ammo).remoteAmmo17Error).toContain('运送中');
    expect(quote(ammo).remoteHpError).toBeNull();
    const both = { ...ammo, pendingHealDelaySeconds: 4, pendingHealAmount: 180 };
    const delivery = pendingDeliveryFor(both)!;
    act(() => root.render(<DeliveryCountdownBanner delivery={delivery} hudScale={1} />));
    expect(host.textContent).toContain('180 HP');
    expect(host.textContent).toContain('100 发');
    expect(quote(both).remoteHpError).toContain('运送中');
    expect(pendingDeliveryFor(seat(3))).toBeNull();
  });

  it.each([[3, 'Digit2', 100], [1, 'Numpad3', 10]] as const)(
    'seat %i accepts only the right caliber, costs exactly 150 and honors rebound H/Y/N',
    (id, code, amount) => {
      const robot = seat(id);
      useAppStore.setState({
        keyBindings: { ...NATIVE_KEY_BINDINGS, quickBuyHp: 'KeyJ', confirmAction: 'KeyK', cancelAction: 'KeyL' },
      });
      panel(robot, 'hp', { redGold: 149 });
      key(code, { ctrlKey: true });
      expect(host.querySelector('[data-remote-step2]')).toBeNull();
      panel(robot, 'hp', { redGold: 150 });
      key(id === 3 ? 'Digit3' : 'Digit2', { ctrlKey: true });
      expect(host.querySelector('[data-remote-step2]')).toBeNull();
      key(code, { ctrlKey: true });
      expect(host.querySelector('[data-remote-step2]')?.textContent).toContain('150');
      key('KeyL');
      expect(host.querySelector('[data-remote-step2]')).toBeNull();
      key(code, { ctrlKey: true });
      key('KeyY');
      key('KeyK', { repeat: true });
      key('KeyK', { altKey: true });
      const editor = document.createElement('input');
      host.appendChild(editor);
      key('KeyK', {}, editor);
      editor.remove();
      expect(send).not.toHaveBeenCalled();
      key('KeyK');
      expect(send.mock.calls).toEqual([['remote-ammo', amount]]);
      switchPanel.mockClear();
      key('KeyH');
      expect(switchPanel).not.toHaveBeenCalled();
      key('KeyJ');
      expect(switchPanel).toHaveBeenCalledWith('none');
    },
  );
});

describe('RMUC revival timing and league automation', () => {
  const dead = seat(3, {
    hp: 0, isAlive: false, respawnTotalSeconds: 15, respawnRemainingSeconds: 0.001,
    buyRespawnCost: 100, canBuyRespawn: true, canConfirmRespawn: false,
  });

  it('separates paid and free revival even at 1 ms and honors live team funds', () => {
    panel(dead, 'none', { redGold: 99 });
    key('F1');
    expect(send).not.toHaveBeenCalled();
    panel(dead, 'none', { redGold: 100 });
    key('KeyY');
    expect(send).not.toHaveBeenCalled();
    key('F1');
    expect(send.mock.calls).toEqual([['buy-respawn']]);
    send.mockClear();
    panel({ ...dead, respawnRemainingSeconds: 0, canConfirmRespawn: true }, 'none');
    key('F1');
    expect(send).not.toHaveBeenCalled();
    key('KeyY');
    expect(send.mock.calls).toEqual([['confirm-respawn']]);
  });

  it('honors denial by the referee as well as paused, inactive and ejected states', () => {
    for (const robot of [
      { ...dead, canBuyRespawn: false },
      { ...dead, respawnRemainingSeconds: 0, canConfirmRespawn: false },
      { ...dead, isRedCardEjected: true },
      { ...dead, hasParticipated: false },
      { ...dead, isOnline: false },
    ]) {
      panel(robot, 'none');
      key('KeyY');
      key('F1');
    }
    for (const stage of [MatchStage.Paused, MatchStage.Countdown5s, MatchStage.Settlement]) {
      panel(dead, 'none', { stage, pausedFromStage: MatchStage.InProgress });
      key('F1');
      key('KeyY');
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('uses the newly bound F1 alternative, ignoring repeats and the old key', () => {
    useAppStore.setState({ keyBindings: { ...NATIVE_KEY_BINDINGS, quickRespawn: 'F4' } });
    panel(dead, 'none');
    expect(host.querySelector('[data-respawn-buyback-btn]')?.textContent).toContain('F4');
    key('F1');
    key('F4', { repeat: true });
    expect(send).not.toHaveBeenCalled();
    key('F4');
    expect(send.mock.calls).toEqual([['buy-respawn']]);
  });

  it('shows a passive countdown in 3V3 and no respawn in 1V1 play', () => {
    for (const arenaId of ['rmul2027_3v3', 'rmul2027_1v1'] as const) {
      panel(dead, 'none', { arenaId });
      expect(host.querySelector('[data-respawn-screen]')).not.toBeNull();
      expect(host.textContent).toContain(arenaId === 'rmul2027_3v3' ? '自动复活' : '已阵亡');
      expect(host.querySelector('[data-respawn-free-btn], [data-respawn-buyback-btn]')).toBeNull();
      key('F1');
      key('KeyY');
    }
    expect(send).not.toHaveBeenCalled();
    panel(dead, 'none', { arenaId: 'rmul2027_3v3', stage: MatchStage.NotStarted });
    key('KeyY');
    expect(send.mock.calls).toEqual([['confirm-respawn']]);
  });
});
