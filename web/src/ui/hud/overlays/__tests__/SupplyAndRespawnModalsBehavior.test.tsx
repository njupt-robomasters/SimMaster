// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { MatchStage } from '@/contracts';
import { InputAdapter } from '@/input';
import { useAppStore } from '@/store';
import { canOpenRespawnModal } from '@/ui/ArenaViewport';
import { ArenaHudRoot } from '@/ui/hud/ArenaHudRoot';
import { DeliveryCountdownBanner } from '@/ui/hud/overlays/DeliveryCountdownBanner';
import { RespawnCardModal } from '@/ui/hud/overlays/RespawnCardModal';
import { SupplyExchangeModals } from '@/ui/hud/overlays/SupplyExchangeModals';
import { computeSupplyAmountStepper, deriveSupplyModalsState } from '@/ui/hud/overlays/supplyModalState';
import {
  TEST_PERF_STATS,
  TEST_RENDER_STATS,
  click,
  createUiTestRoot,
  dispatchKey,
  makeRobot,
  makeSnapshot,
  mockHudCanvas,
  mockNavigatorLanguage,
  renderWithI18n,
  resetAppStore,
} from '@/test';

const { mount, unmount } = createUiTestRoot();
let restoreLanguage: (() => void) | null = null;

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

describe('Supply, remote exchange, delivery banner, and respawn modals', () => {
  it('gates F1 buy-respawn strictly on dead, online, not-ejected, 7V7, stage, and gold/practice', () => {
    const aliveSnap = makeSnapshot({ robots: [makeRobot({ robotId: 3, isAlive: true })] });
    expect(canOpenRespawnModal(aliveSnap, 3)).toBe(false);

    const deadSnap = makeSnapshot({
      arenaId: 'rmuc2027_7v7',
      stage: MatchStage.InProgress,
      elapsedSeconds: 30,
      redGold: 500,
      robots: [makeRobot({ robotId: 3, isAlive: false, hp: 0, isOnline: true, level: 1, respawnRemainingSeconds: 5 })],
    });
    expect(canOpenRespawnModal(deadSnap, 3)).toBe(true);
    expect(
      canOpenRespawnModal(
        { ...deadSnap, robots: [{ ...deadSnap.robots[0], respawnRemainingSeconds: 0 }] },
        3,
      ),
    ).toBe(false);
    expect(canOpenRespawnModal({ ...deadSnap, redGold: 99 }, 3)).toBe(false);
    expect(canOpenRespawnModal({ ...deadSnap, stage: MatchStage.NotStarted, redGold: 0 }, 3)).toBe(true);
    expect(canOpenRespawnModal({ ...deadSnap, stage: MatchStage.Paused }, 3)).toBe(false);
    expect(canOpenRespawnModal({ ...deadSnap, stage: MatchStage.Settlement }, 3)).toBe(false);
    expect(canOpenRespawnModal({ ...deadSnap, arenaId: 'rmul2027_3v3' }, 3)).toBe(false);
    expect(
      canOpenRespawnModal(
        { ...deadSnap, robots: [makeRobot({ robotId: 3, isAlive: false, hp: 0, isRedCardEjected: true })] },
        3,
      ),
    ).toBe(false);
  });

  it('keeps driving unsuspended and suppresses respawn modal when pressing F1 while alive', async () => {
    const aliveSnap = makeSnapshot({ robots: [makeRobot({ robotId: 3, isAlive: true })] });
    let supplyModal: 'none' | 'ammo' | 'hp' | 'respawn' = 'none';

    const adapter = new InputAdapter({
      isLoggedInPlayer: true,
      robotActiveOnline: true,
      callbacks: {
        onOpenBuyRespawn: () => {
          if (!canOpenRespawnModal(aliveSnap, 3)) return;
          supplyModal = supplyModal === 'respawn' ? 'none' : 'respawn';
        },
      },
    });
    onTestFinished(() => adapter.dispose());

    adapter.injectKeyDown('F1', 100);
    expect(supplyModal).toBe('none');
    expect(adapter.isSuspended()).toBe(false);
    adapter.injectKeyDown('KeyW', 110);
    expect(adapter.poll(1 / 60, 126).moveForward).toBe(1);

    const { cleared } = mockHudCanvas();
    const onSupplyModalChange = vi.fn();
    const onPlayerAction = vi.fn();
    const container = await mount(
      <ArenaHudRoot
        snapshot={aliveSnap}
        viewerTeam="red"
        localRobotId={3}
        cameraMode={1}
        renderStats={TEST_RENDER_STATS}
        perf={TEST_PERF_STATS}
        assistInfoEnhanced
        onSupplyModalChange={onSupplyModalChange}
        onPlayerAction={onPlayerAction}
      />,
    );

    expect(cleared).toContain(container.querySelector('[data-heat-reticle-canvas]'));
    expect(cleared).toContain(container.querySelector('[data-hit-feedback-overlay]'));
    dispatchKey('F1');
    const f1Btn = Array.from(container.querySelectorAll('button')).find((b) => /\bF1\b/.test(b.textContent ?? ''));
    if (f1Btn) await click(f1Btn);
    expect(onSupplyModalChange).not.toHaveBeenCalledWith('respawn');
    expect(onPlayerAction).not.toHaveBeenCalledWith('buy-respawn');
    expect(container.querySelector('[data-respawn-screen]')).toBeNull();
  });

  it('switches Heavy I-key directly from P (playerSettings) and H (hp) to 42mm supply modal without stacking', async () => {
    mockHudCanvas();
    const heroSnap = makeSnapshot({ robots: [makeRobot({ robotId: 1, isAlive: true })] });
    const setModal = vi.fn();

    useAppStore.getState().openOverlay('playerSettings');
    expect(useAppStore.getState().openOverlays.playerSettings).toBe(true);

    const renderHero = (activeSupplyModal: 'none' | 'hp') =>
      mount(
        <ArenaHudRoot
          snapshot={heroSnap}
          viewerTeam="red"
          localRobotId={1}
          cameraMode={1}
          activeSupplyModal={activeSupplyModal}
          onSupplyModalChange={setModal}
          renderStats={TEST_RENDER_STATS}
          perf={TEST_PERF_STATS}
          assistInfoEnhanced
        />,
      );

    await renderHero('none');
    dispatchKey('KeyI');
    expect(useAppStore.getState().openOverlays.playerSettings).toBe(false);
    expect(setModal).toHaveBeenCalledTimes(1);
    expect(setModal).toHaveBeenLastCalledWith('ammo');

    await renderHero('hp');
    dispatchKey('KeyI');
    expect(setModal).toHaveBeenCalledTimes(2);
    expect(setModal).toHaveBeenLastCalledWith('ammo');
  });

  it('renders nothing in SupplyExchangeModals for spectators even if activeModal is forced', async () => {
    const container = await mount(
      <SupplyExchangeModals
        snapshot={makeSnapshot()}
        robot={undefined}
        viewerTeam="spectator"
        activeModal="ammo"
      />,
    );
    expect(container.innerHTML).toBe('');
  });

  it('computes 42mm stepper bounds and renders 42mm/17mm supply modals and 3-card H-key remote exchange with caliber gating', () => {
    const heavy = makeRobot({ robotId: 1, team: 'red', ammoRemaining: 10 });
    const infantry = makeRobot({ robotId: 3, team: 'red', ammoRemaining: 50 });
    const snap = makeSnapshot({ redGold: 800, robots: [heavy, infantry] });

    expect(computeSupplyAmountStepper(5, 2, 50, 1)).toBe(7);
    expect(computeSupplyAmountStepper(5, -10, 50, 1)).toBe(1);
    expect(computeSupplyAmountStepper(5, 10, 12, 1)).toBe(12);

    const heavyDerived = deriveSupplyModalsState({
      snapshot: snap,
      robot: heavy,
      viewerTeam: 'red',
      activeModal: 'ammo',
      supplyAmount: 5,
      outOfCombatSeconds: 0,
    });
    expect(heavyDerived.isHero).toBe(true);
    expect(heavyDerived.supplyStep).toBe(1);
    expect(heavyDerived.unitCost).toBe(10);
    expect(heavyDerived.localSupplyCost).toBe(50);
    expect(heavyDerived.maxPurchasable).toBe(80);

    const heavyHtml = renderWithI18n(
      <SupplyExchangeModals snapshot={snap} robot={heavy} viewerTeam="red" activeModal="ammo" />,
    );
    expect(heavyHtml).toContain('42mm弹丸补给面板');
    expect(heavyHtml).toContain('已有/可兑换允许发弹量');
    expect(heavyHtml).toContain('10/80');
    expect(heavyHtml).toContain('>-1<');
    expect(heavyHtml).toContain('>+1<');
    expect(heavyHtml).toContain('>-5<');
    expect(heavyHtml).toContain('>+5<');
    expect(heavyHtml).toContain('>5<');

    const infHtml = renderWithI18n(
      <SupplyExchangeModals snapshot={snap} robot={infantry} viewerTeam="red" activeModal="ammo" />,
    );
    expect(infHtml).toContain('17mm弹丸补给面板');
    expect(infHtml).toContain('已有/可兑换允许发弹量');
    expect(infHtml).toContain('>-100<');
    expect(infHtml).toContain('>+100<');

    const heavyRemoteHtml = renderWithI18n(
      <SupplyExchangeModals snapshot={snap} robot={heavy} viewerTeam="red" activeModal="hp" />,
    );
    expect(heavyRemoteHtml).toContain('60%血量');
    expect(heavyRemoteHtml).toContain('17mm弹丸');
    expect(heavyRemoteHtml).toContain('42mm弹丸');
    expect(heavyRemoteHtml).toContain('CTRL + 1');
    expect(heavyRemoteHtml).toContain('CTRL + 2');
    expect(heavyRemoteHtml).toContain('CTRL + 3');
    expect(heavyRemoteHtml).toContain('按&quot;H&quot;关闭远程兑换面板');
    expect(heavyRemoteHtml).toContain('data-remote-card="ammo17" disabled=""');
    expect(heavyRemoteHtml).not.toContain('data-remote-card="ammo42" disabled=""');

    const infRemoteHtml = renderWithI18n(
      <SupplyExchangeModals snapshot={snap} robot={infantry} viewerTeam="red" activeModal="hp" />,
    );
    expect(infRemoteHtml).not.toContain('data-remote-card="ammo17" disabled=""');
    expect(infRemoteHtml).toContain('data-remote-card="ammo42" disabled=""');
  });

  it('centers DeliveryCountdownBanner without double translate and renders official RespawnCardModal buttons', () => {
    const bannerHtml = renderWithI18n(
      <DeliveryCountdownBanner
        delivery={{ kind: 'ammo', remainingSeconds: 4.5, totalSeconds: 6, amount: 10 }}
        hudScale={1}
      />,
    );
    expect(bannerHtml).toContain('top:244px');
    expect(bannerHtml).toContain('left-1/2');
    expect(bannerHtml).toContain('transform:translateX(-50%) scale(1)');
    expect(bannerHtml).not.toContain('-translate-x-1/2');

    const respawnHtml = renderWithI18n(
      <RespawnCardModal
        is7v7
        timedRespawn
        respawnCost={180}
        respawnRemaining={8}
        respawnReady={false}
        respawnPct={40}
        canBuyImmediateRespawn
      />,
    );
    expect(respawnHtml).toContain('买活[ F1 ]');
    expect(respawnHtml).toContain('免费复活[ Y ]');
  });
});
