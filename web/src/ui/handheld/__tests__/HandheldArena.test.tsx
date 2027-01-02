// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MatchStage, type MatchRobotSnapshot, type MatchSnapshot,
} from '@/contracts';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { RefereeBuffKind, REMOTE_AMMO_AMOUNT } from '@/sim/referee/RuleSet2027';
import { useAppStore } from '@/store';
import { click, createUiTestRoot } from '@/ui/__tests__/uiTestRoot';
import { HudConsole } from '@/ui/arena/HudConsole';
import { ArenaHudRoot } from '@/ui/hud/ArenaHudRoot';
import { derivePlayerView, pendingDeliveryFor } from '@/ui/viewport/playerView';
import { useArenaPanels } from '@/ui/viewport/useArenaPanels';
import { useHandheldNavigation } from '../useHandheldNavigation';

const initial = new RefereeEngine2027('rmuc2027_7v7', () => 0.5).getSnapshot();
const { mount, unmount } = createUiTestRoot();
const state = useAppStore.getState;
const send = vi.fn();
const referee = vi.fn();
const follow = vi.fn();
const ping = vi.fn();
const selectPracticeRune = vi.fn();
const returnToLobby = vi.fn();
const find = (selector: string) => document.querySelector<HTMLElement>(selector);
const open = (page: string) => click(find(`[data-handheld-open="${page}"]`));
const refBtn = (key: string) => find(`[data-handheld-ref-btn="${key}"]`) as HTMLButtonElement | null;
const action = (key: string) => click(find(`[data-handheld-action="${key}"]`));
const confirm = (key: string) => click(find(`[data-handheld-confirm="${key}"]`));
const close = () => click(find('[data-handheld-close]'));
const actions = () => Array.from(document.querySelectorAll('[data-handheld-action]'), el => el.getAttribute('data-handheld-action'));

function snap(patch: Partial<MatchSnapshot> = {}, robot: Partial<MatchRobotSnapshot> = {}) {
  const id = state().selectedRobotId;
  const snapshot = state().matchSnapshot!;
  act(() => state().setMatchSnapshot({
    ...snapshot,
    robots: snapshot.robots.map(unit => unit.robotId === id ? { ...unit, ...robot } : unit),
    ...patch,
  }));
}

function rules(patch: Partial<ReturnType<typeof state>['lobbyRules']>) {
  act(() => useAppStore.setState({ lobbyRules: { ...state().lobbyRules, ...patch } }));
}

function Arena({ manager = false, phone = true, portrait = false }) {
  const snapshot = useAppStore(s => s.matchSnapshot)!;
  const id = useAppStore(s => s.selectedRobotId);
  const team = useAppStore(s => s.selectedTeam);
  const lobbyRules = useAppStore(s => s.lobbyRules);
  const player = derivePlayerView(snapshot, true, team, id);
  const panels = useArenaPanels(snapshot, player, portrait, phone);
  const navigation = useHandheldNavigation(
    phone, panels.overlayOpen || panels.supplyModal !== 'none', snapshot, player, lobbyRules, manager,
  );
  return (
    <ArenaHudRoot
      handheld={navigation} snapshot={snapshot} viewerTeam={team} localRobotId={player.isSpectator ? null : id}
      cameraMode={1} isSpectator={player.isSpectator} isMultiplayer canManageRoom={manager}
      renderStats={state().renderStats} perf={state().perfStats}
      assistInfoEnhanced={lobbyRules.assistInfoEnhanced}
      minimapRobots={[
        { robotId: 3, team: 'red', x: 10, y: 6.5, yawRad: 0, isAlive: true },
        { robotId: 103, team: 'blue', x: 18, y: 8.5, yawRad: Math.PI, isAlive: true },
      ]}
      largeRuneDetails={{
        rings: [8, 9, 0, 0, 0, 0, 0, 0, 0, 0],
        groups: 1,
        minimumRing: 1,
        opportunities: 1,
        activatedCount: 0,
        blanking: false,
      }}
      pendingDelivery={pendingDeliveryFor(player.localMatchRobot)}
      onMinimapPing={ping} onAttachRobot={follow} onPlayerAction={send}
      onSelectPracticeRune={selectPracticeRune} onReturnToLobby={returnToLobby}
      activeSupplyModal={panels.supplyModal} onSupplyModalChange={panels.setSupplyModal}
      onOpenPlayerSettings={panels.openPlayerSettings}
      rightDockSlot={manager ? <HudConsole onRefereeCommand={referee} refereeOnly={player.competitionBlocked} /> : null}
    />
  );
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('innerWidth', 844);
  vi.stubGlobal('innerHeight', 390);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  state().resetStore();
  useAppStore.setState({
    screen: 'arena', selectedTeam: 'red', selectedRobotId: 3, arenaId: initial.arenaId,
    lobbyRules: { ...state().lobbyRules, allowRobotUpright: true, assistInfoEnhanced: false },
    matchSnapshot: {
      ...initial,
      stage: MatchStage.InProgress,
      redGold: 800,
      blueGold: 520,
      elapsedSeconds: 120,
      rune: { ...initial.rune, redOpportunities: 1, blueOpportunities: 1 },
      robots: initial.robots.map(robot => ({
        ...robot, isOnline: true, hasParticipated: true, inSupplyZone: true, outOfCombatSeconds: 0,
      })),
    },
  });
});

afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  state().resetStore();
});

describe('Handheld top bar, vitals and match controls', () => {
  it('mounts direct P/O/H/F referee buttons, top-left Menu confirm and top-right Mute without System or Actions drawers', async () => {
    await mount(<Arena />);
    expect(find('[data-handheld-vitals]')).not.toBeNull();
    expect(find('[data-official-minimap-dock], [data-right-edge-collapse-tab], [data-official-scoreboard]')).toBeNull();
    expect(find('[data-handheld-open="system"]')).toBeNull();
    expect(find('[data-handheld-open="actions"]')).toBeNull();

    // Direct referee strip shows P, O, H, F all enabled for 7V7 Infantry
    expect(actions()).toEqual(['P', 'O', 'H', 'F']);
    for (const key of ['P', 'O', 'H', 'F']) {
      expect(refBtn(key)?.disabled, key).toBe(false);
    }

    // Top-right Mute toggle works directly with neutral cool-grey icon state
    const muteBefore = state().audioConfig.enabled;
    await click(find('[data-handheld-mute]'));
    expect(state().audioConfig.enabled).toBe(!muteBefore);
    expect(find('[data-handheld-mute]')?.getAttribute('aria-pressed')).toBe(String(muteBefore));

    // Top-left Return to Main Menu requires anti-misclick confirmation
    await click(find('[data-handheld-exit]'));
    expect(find('[data-arena-esc-modal]')).not.toBeNull();
    expect(returnToLobby).not.toHaveBeenCalled();
    await click(find('[data-arena-esc-cancel]'));
    expect(find('[data-arena-esc-modal]')).toBeNull();
    expect(returnToLobby).not.toHaveBeenCalled();

    await click(find('[data-handheld-exit]'));
    await click(find('[data-arena-esc-confirm]'));
    expect(returnToLobby).toHaveBeenCalledOnce();

    // Portrait rotation discards open arena chrome
    await mount(<Arena portrait />);
    expect(find('[data-handheld-arena], [data-handheld-sheet]')).toBeNull();
    await mount(<Arena />);
    expect(find('[data-handheld-arena]')).not.toBeNull();

    // Direct P opens PlayerSettings overlay
    await action('P');
    expect(state().openOverlays.playerSettings).toBe(true);
    expect(find('[data-handheld-arena]')).toBeNull();
    act(() => state().closeOverlay('playerSettings'));
    expect(find('[data-handheld-arena]')).not.toBeNull();

    await mount(<Arena phone={false} />);
    expect(find('[data-official-scoreboard]')).not.toBeNull();
    expect(find('[data-official-minimap-dock]')).not.toBeNull();
    expect(find('[data-handheld-arena]')).toBeNull();
  });

  it('renders red/blue team-colored HP bar, supercapacitor bar, and active buff strip in RobotVitals', async () => {
    snap({}, {
      hp: 150,
      maxHp: 200,
      superCapEnergyRatio: 0.65,
      chassisPowerLimitWatts: 80,
      buffs: [
        { kind: RefereeBuffKind.Defense, value: 0.25, remainingSeconds: 12, totalSeconds: 20 },
        { kind: RefereeBuffKind.Attack, value: 1.5, remainingSeconds: 10, totalSeconds: 15 },
      ],
    });
    await mount(<Arena />);
    const hpBar = find('[data-handheld-hp-bar]')!;
    expect(hpBar.style.background).toBe('rgb(230, 74, 80)');
    expect(parseFloat(find('[data-handheld-supercap-fill]')!.style.width)).toBeCloseTo(65, 1);
    expect(find('[data-handheld-buff-strip]')).not.toBeNull();
    expect(find('[data-handheld-buff="defense"]')).not.toBeNull();
    expect(find('[data-handheld-buff="attack"]')).not.toBeNull();

    // 65535 W is a real numeric power ceiling, NOT unlimited power: supercapacitor bar stays visible
    snap({}, { chassisPowerLimitWatts: 65535 });
    expect(find('[data-handheld-supercap-bar]')).not.toBeNull();

    // Blue team uses blue faction HP color
    act(() => useAppStore.setState({ selectedTeam: 'blue', selectedRobotId: 103 }));
    expect(find('[data-handheld-hp-bar]')?.style.background).toBe('rgb(58, 167, 255)');
  });

  it.each([[844, 390, 3], [915, 412, 2.625], [667, 375, 2]])(
    'keeps team-only map marks in CSS coordinates at %dx%d DPR %s', async (width, height, dpr) => {
      vi.stubGlobal('innerWidth', width);
      vi.stubGlobal('innerHeight', height);
      vi.stubGlobal('devicePixelRatio', dpr);
      await mount(<Arena manager />);
      await open('map');
      expect(find('[data-handheld-map] [data-bigmap-robot="3"]')).not.toBeNull();
      expect(find('[data-bigmap-robot="103"], [data-official-minimap-dock]')).toBeNull();
      const map = find('[data-bigmap-surface]')!;
      const h = height - 66;
      const w = h * 756 / 405;
      const bounds = new DOMRect((width - w) / 2, 54, w, h);
      vi.spyOn(map, 'getBoundingClientRect').mockReturnValue(bounds);
      act(() => {
        map.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: width / 2, clientY: 54 + h / 2 }));
      });
      expect(ping).toHaveBeenCalledOnce();
      const [x, y, arena] = ping.mock.calls[0];
      expect(x).toBeCloseTo(14, 1);
      expect(y).toBeCloseTo(7.5, 1);
      expect(arena).toBe(initial.arenaId);
      await close();
      await open('map');
      act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
      expect(find('[data-handheld-map]')).toBeNull();
      await open('map');
      rules({ assistInfoEnhanced: true });
      expect(find('[data-handheld-map] [data-bigmap-robot="103"]')).not.toBeNull();
      rules({ assistInfoEnhanced: false });
      expect(find('[data-bigmap-robot="103"]')).toBeNull();
      expect(find('[data-handheld-map] [data-bigmap-robot="3"]')).not.toBeNull();
      await close();
    },
  );

  it('separates scoreboard privacy from map access, grays ineligible buttons for spectators, and lets spectators follow', async () => {
    await mount(<Arena />);
    expect(find('[data-handheld-team="blue"]')?.textContent).toContain('—');
    await open('score');
    expect(find('[data-handheld-roster="blue"]')?.textContent).not.toContain('520');
    expect(find('[data-handheld-follow]')).toBeNull();
    await close();
    rules({ assistInfoEnhanced: false });
    act(() => useAppStore.setState({ selectedTeam: 'spectator', selectedRobotId: 0 }));
    expect(find('[data-handheld-vitals], [data-handheld-open="robot"]')).toBeNull();
    expect(refBtn('P')?.disabled).toBe(false);
    expect(refBtn('O')?.disabled).toBe(true);
    expect(refBtn('H')?.disabled).toBe(true);
    expect(refBtn('F')?.disabled).toBe(true);
    await open('map');
    expect(find('[data-bigmap-robot="103"]')).not.toBeNull();
    await close();
    await open('score');
    expect(find('[data-handheld-roster="blue"]')?.textContent).toContain('520');
    await click(find('[data-handheld-follow="103"]'));
    expect(follow).toHaveBeenCalledExactlyOnceWith(103);
    expect(find('[data-handheld-sheet]')).toBeNull();
  });

  it('keeps start and pause wired to the referee and closes immediately on loss of management', async () => {
    await mount(<Arena manager />);
    await open('referee');
    const buttons = document.querySelectorAll<HTMLButtonElement>('[data-hud-console] .grid-cols-3 > button');
    expect(buttons).toHaveLength(9);
    await click(buttons[0]);
    await click(buttons[3]);
    expect(referee.mock.calls.map(call => call[0])).toEqual(['start', 'pause']);
    await mount(<Arena />);
    expect(find('[data-hud-console], [data-handheld-open="referee"]')).toBeNull();
    await mount(<Arena manager />);
    expect(find('[data-hud-console]')).toBeNull();
  });

  it.each(['yellow', 'red'])('blocks telemetry on a %s card while keeping menu, room and admin reachable', async mask => {
    await mount(<Arena manager />);
    await open('map');
    snap({}, mask === 'red' ? { isRedCardEjected: true, isAlive: false, hp: 0 }
      : { screenBlockSeconds: 5, yellowCards: 1, penaltyOffenderId: 3 });
    expect(find(`[data-penalty-screen="${mask}"]`)).not.toBeNull();
    expect(find('[data-handheld-exit]')).not.toBeNull();
    expect(find('[data-handheld-open="room"]')).not.toBeNull();
    expect(find('[data-handheld-open="referee"]')).not.toBeNull();
    expect(find('[data-handheld-map], [data-handheld-vitals], [data-handheld-open="score"], [data-handheld-referee-strip]')).toBeNull();
    expect(find('[data-handheld-open="map"], [data-handheld-open="robot"], [data-respawn-screen]')).toBeNull();
  });
});

describe('Direct referee buttons, supply quotes, and mobile Power Rune (F) panel', () => {
  it.each([[3, 'O', 20, 70, false], [1, 'I', 2, 7, true]] as const)(
    'uses the real local quote, ammo label and F eligibility for seat %d',
    async (id, key, step, amount, fDisabled) => {
      useAppStore.setState({ selectedRobotId: id });
      await mount(<Arena />);
      expect(actions()).toEqual(['P', key, 'H', 'F']);
      expect(refBtn(key)?.disabled).toBe(false);
      expect(refBtn('F')?.disabled).toBe(fDisabled);
      await action(key);
      await click(find(`[data-ammo-step="${step}"]`));
      await click(find('[data-handheld-quote]'));
      expect(send).not.toHaveBeenCalled();
      await confirm('supply');
      expect(send).toHaveBeenCalledExactlyOnceWith('buy-ammo', amount);
      expect(find('[data-handheld-drawer]')).toBeNull();
    },
  );

  it('opens mobile fullscreen Power Rune (F) panel with practice switcher, 1s hold trigger, and large rune score table', async () => {
    let now = 0;
    let nextId = 0;
    const frames = new Map<number, FrameRequestCallback>();
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      frames.set(++nextId, cb);
      return nextId;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => { frames.delete(id); });
    const advance = (to: number) => {
      now = to;
      const list = Array.from(frames.values());
      frames.clear();
      act(() => { list.forEach((cb) => cb(now)); });
    };

    snap({
      stage: MatchStage.NotStarted,
      rune: { ...state().matchSnapshot!.rune, isLarge: true, redLarge: true, redStage: 0, redOpportunities: 1 },
    });
    await mount(<Arena />);
    expect(refBtn('F')?.disabled).toBe(false);
    await action('F');
    expect(find('[data-handheld-drawer="rune"]')).not.toBeNull();
    expect(find('[data-large-rune-table]')).not.toBeNull();

    // Practice small/large toggle works inside mobile F panel
    const toggleButtons = document.querySelectorAll<HTMLButtonElement>('[data-rune-practice-toggle] button');
    expect(toggleButtons).toHaveLength(2);
    await click(toggleButtons[0]);
    expect(selectPracticeRune).toHaveBeenCalledWith(false);
    await click(toggleButtons[1]);
    expect(selectPracticeRune).toHaveBeenCalledWith(true);

    // 1.0s press-and-hold triggers Power Rune and closes panel back to arena
    const holdBtn = find('[data-handheld-rune-hold]') as HTMLButtonElement;
    expect(holdBtn.disabled).toBe(false);
    act(() => { holdBtn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 })); });
    advance(500);
    expect(find('[data-rune-hold-ring]')).not.toBeNull();
    expect(send).not.toHaveBeenCalled();
    advance(1050);
    expect(send).toHaveBeenCalledExactlyOnceWith('trigger-power-rune');
    expect(find('[data-handheld-drawer="rune"]')).toBeNull();
  });

  it('rechecks available gold and seat before a confirmed order can be sent and disables O/H/F for sentry', async () => {
    await mount(<Arena />);
    await action('O');
    await click(find('[data-handheld-quote]'));
    snap({ redGold: 0 });
    expect(find('[data-handheld-confirm]')).toBeNull();
    expect(find('[data-handheld-quote]')?.hasAttribute('disabled')).toBe(true);
    act(() => useAppStore.setState({ selectedRobotId: 7 }));
    expect(find('[data-handheld-drawer]')).toBeNull();
    expect(refBtn('P')?.disabled).toBe(false);
    expect(refBtn('O')?.disabled).toBe(true);
    expect(refBtn('H')?.disabled).toBe(true);
    expect(refBtn('F')?.disabled).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects remote orders in combat, then sends the live healing quote after confirmation', async () => {
    snap({}, { outOfCombatSeconds: 3 });
    await mount(<Arena />, 'en-US');
    await action('H');
    expect(find('[data-remote-card="hp"]')?.textContent).toContain('In combat');
    expect(find('[data-remote-card="hp"]')?.hasAttribute('disabled')).toBe(true);
    snap({}, { outOfCombatSeconds: 0 });
    await click(find('[data-remote-card="hp"]'));
    expect(send).not.toHaveBeenCalled();
    await confirm('supply');
    expect(send).toHaveBeenCalledExactlyOnceWith('buy-hp', 120);
  });

  it('keeps separate in-flight orders visible and blocks a repeated request until delivery', async () => {
    snap({}, { pendingAmmoAmount: REMOTE_AMMO_AMOUNT, pendingAmmoDelaySeconds: 3, pendingHealAmount: 120, pendingHealDelaySeconds: 4 });
    await mount(<Arena />, 'en-US');
    const transit = find('[data-remote-delivery-banner]');
    expect(transit?.textContent).toContain('+120 HP');
    expect(transit?.textContent).toContain(`+${REMOTE_AMMO_AMOUNT} rds`);
    await action('H');
    expect(find('[data-remote-delivery-banner]')).toBeNull();
    expect(find('[data-remote-card="hp"]')?.hasAttribute('disabled')).toBe(true);
    expect(find('[data-remote-card="ammo17"]')?.hasAttribute('disabled')).toBe(true);
    snap({}, { pendingAmmoDelaySeconds: 0 });
    expect(find('[data-remote-card="hp"]')?.hasAttribute('disabled')).toBe(true);
    expect(find('[data-remote-card="ammo17"]')?.hasAttribute('disabled')).toBe(false);
    await click(find('[data-remote-card="ammo17"]'));
    expect(send).not.toHaveBeenCalled();
    await confirm('supply');
    expect(send).toHaveBeenCalledExactlyOnceWith('remote-ammo', REMOTE_AMMO_AMOUNT);
  });

  it('disables direct referee buttons during countdown, even when paused, and drops a quote on leaving phone mode', async () => {
    await mount(<Arena />);
    await action('F');
    expect(find('[data-handheld-drawer="rune"]')).not.toBeNull();
    snap({ stage: MatchStage.Countdown5s });
    expect(find('[data-handheld-drawer="rune"], [data-handheld-open="robot"]')).toBeNull();
    for (const key of ['P', 'O', 'H', 'F']) expect(refBtn(key)?.disabled, key).toBe(true);
    snap({ stage: MatchStage.Paused, pausedFromStage: MatchStage.Countdown5s });
    for (const key of ['P', 'O', 'H', 'F']) expect(refBtn(key)?.disabled, key).toBe(true);
    snap({ stage: MatchStage.InProgress });
    await action('O');
    await click(find('[data-handheld-quote]'));
    await mount(<Arena phone={false} />);
    expect(find('[data-handheld-confirm], [data-supply-backdrop], [data-supply-step2]')).toBeNull();
    expect(find('[data-official-scoreboard]')).not.toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('drops a pending purchase or buyback when another screen takes over', async () => {
    await mount(<Arena />);
    await action('O');
    await click(find('[data-handheld-quote]'));
    expect(find('[data-handheld-confirm="supply"]')).not.toBeNull();
    await mount(<Arena portrait />);
    expect(find('[data-handheld-drawer]')).toBeNull();
    await mount(<Arena />);
    expect(find('[data-handheld-drawer]')).toBeNull();
    snap({}, { hp: 0, isAlive: false, respawnRemainingSeconds: 8, respawnTotalSeconds: 10,
      canBuyRespawn: true, canConfirmRespawn: false, buyRespawnCost: 120 });
    await action('F1');
    expect(find('[data-handheld-confirm="F1"]')).not.toBeNull();
    act(() => state().openOverlay('settings'));
    expect(find('[data-respawn-screen]')).not.toBeNull();
    expect(find('[data-handheld-confirm="F1"]')).toBeNull();
    act(() => state().closeOverlay('settings'));
    expect(find('[data-handheld-confirm="F1"]')).toBeNull();
    expect(find('[data-handheld-action="F1"]')).not.toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('invalidates the buyback after a price change and offers the free action only on readiness', async () => {
    snap({}, { hp: 0, isAlive: false, respawnRemainingSeconds: 8, respawnTotalSeconds: 10,
      canBuyRespawn: true, canConfirmRespawn: false, buyRespawnCost: 120 });
    await mount(<Arena />);
    expect(find('[data-handheld-referee-strip]')).toBeNull();
    await action('F1');
    expect(send).not.toHaveBeenCalled();
    snap({}, { buyRespawnCost: 130 });
    expect(find('[data-handheld-confirm="F1"]')).toBeNull();
    await action('F1');
    await confirm('F1');
    expect(send).toHaveBeenCalledExactlyOnceWith('buy-respawn');
    snap({}, { respawnRemainingSeconds: 0, canBuyRespawn: false, canConfirmRespawn: true });
    expect(actions()).toEqual(['Y']);
    await action('Y');
    expect(send).toHaveBeenLastCalledWith('confirm-respawn');
  });

  it('permits a guest to dismiss settlement without a keyboard or reset privilege', async () => {
    snap({ stage: MatchStage.Settlement });
    await mount(<Arena />);
    await click(find('[title="点击查看详细战绩"]'));
    expect(find('[data-handheld-settlement] [data-settlement-wait-host]')).not.toBeNull();
    expect(find('[data-settlement-esc-hint], [data-settlement-reset-btn]')).toBeNull();
    await close();
    expect(find('[data-settlement-overlay]')).toBeNull();
    expect(find('[data-handheld-open="room"]')).not.toBeNull();
  });
});
