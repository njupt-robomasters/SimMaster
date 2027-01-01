// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MatchStage, MinimapVisibilityMode as Mode, type MatchRobotSnapshot, type MatchSnapshot,
} from '@/contracts';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { REMOTE_AMMO_AMOUNT } from '@/sim/referee/RuleSet2027';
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
const find = (selector: string) => document.querySelector<HTMLElement>(selector);
const open = (page: string) => click(find(`[data-handheld-open="${page}"]`));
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
  const rules = useAppStore(s => s.lobbyRules);
  const player = derivePlayerView(snapshot, true, team, id);
  const panels = useArenaPanels(snapshot, player, portrait, phone);
  const navigation = useHandheldNavigation(
    phone, panels.overlayOpen || panels.supplyModal !== 'none', snapshot, player, rules, manager,
  );
  return (
    <ArenaHudRoot
      handheld={navigation} snapshot={snapshot} viewerTeam={team} localRobotId={player.isSpectator ? null : id}
      cameraMode={1} isSpectator={player.isSpectator} isMultiplayer canManageRoom={manager}
      renderStats={state().renderStats} perf={state().perfStats}
      showEnemyInfo={rules.showEnemyInfo} minimapVisibility={rules.minimapVisibility}
      minimapRobots={[
        { robotId: 3, team: 'red', x: 4, y: 1, yawRad: 0, isAlive: true },
        { robotId: 103, team: 'blue', x: -4, y: -1, yawRad: 1, isAlive: true },
      ]}
      pendingDelivery={pendingDeliveryFor(player.localMatchRobot)}
      onMinimapPing={ping} onAttachRobot={follow} onPlayerAction={send}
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
    lobbyRules: { ...state().lobbyRules, allowRobotUpright: true, showEnemyInfo: false, minimapVisibility: Mode.TeamOnly },
    matchSnapshot: {
      ...initial, stage: MatchStage.InProgress, redGold: 800, blueGold: 520, elapsedSeconds: 120,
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

describe('Handheld match controls', () => {
  it('mounts the phone HUD instead of desktop docks and discards rotation and paused-overlay pages', async () => {
    await mount(<Arena />);
    expect(find('[data-handheld-vitals]')).not.toBeNull();
    expect(find('[data-official-minimap-dock], [data-right-edge-collapse-tab], [data-official-scoreboard]')).toBeNull();
    await open('actions');
    expect(actions()).toEqual(['O', 'H', 'P', 'R']);
    await mount(<Arena portrait />);
    expect(find('[data-handheld-arena], [data-handheld-sheet]')).toBeNull();
    await mount(<Arena />);
    expect(find('[data-handheld-arena]')).not.toBeNull();
    await open('actions');
    await action('P');
    expect(state().openOverlays.playerSettings).toBe(true);
    expect(find('[data-handheld-arena], [data-handheld-sheet]')).toBeNull();
    act(() => state().closeOverlay('playerSettings'));
    expect(find('[data-handheld-arena]')).not.toBeNull();
    await mount(<Arena phone={false} />);
    expect(find('[data-official-scoreboard]')).not.toBeNull();
    expect(find('[data-official-minimap-dock]')).not.toBeNull();
    expect(find('[data-handheld-arena]')).toBeNull();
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
      const w = h * 756 / 392;
      const bounds = new DOMRect((width - w) / 2, 54, w, h);
      vi.spyOn(map, 'getBoundingClientRect').mockReturnValue(bounds);
      act(() => {
        map.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: width / 2, clientY: 54 + h / 2 }));
      });
      expect(ping).toHaveBeenCalledOnce();
      const [x, y, arena] = ping.mock.calls[0];
      expect(x).toBeCloseTo(0, 1);
      expect(y).toBeCloseTo(0, 1);
      expect(arena).toBe(initial.arenaId);
      await close();
      await open('map');
      act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
      expect(find('[data-handheld-map]')).toBeNull();
      await open('map');
      rules({ minimapVisibility: Mode.Off });
      expect(find('[data-handheld-map], [data-handheld-open="map"]')).toBeNull();
      rules({ minimapVisibility: Mode.Both });
      expect(find('[data-handheld-map]')).toBeNull();
    },
  );

  it('separates scoreboard privacy from map access and lets only a spectator follow a valid target', async () => {
    await mount(<Arena />);
    expect(find('[data-handheld-team="blue"]')?.textContent).toContain('—');
    await open('score');
    expect(find('[data-handheld-roster="blue"]')?.textContent).not.toContain('520');
    expect(find('[data-handheld-follow]')).toBeNull();
    await close();
    rules({ minimapVisibility: Mode.Off });
    act(() => useAppStore.setState({ selectedTeam: 'spectator', selectedRobotId: 0 }));
    expect(find('[data-handheld-vitals], [data-handheld-open="robot"]')).toBeNull();
    await open('actions');
    expect(actions()).toEqual(['P']);
    await close();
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

  it.each(['yellow', 'red'])('blocks telemetry on a %s card while keeping the room and admin reachable', async mask => {
    await mount(<Arena manager />);
    await open('map');
    snap({}, mask === 'red' ? { isRedCardEjected: true, isAlive: false, hp: 0 }
      : { screenBlockSeconds: 5, yellowCards: 1, penaltyOffenderId: 3 });
    expect(find(`[data-penalty-screen="${mask}"]`)).not.toBeNull();
    expect(find('[data-handheld-open="room"]')).not.toBeNull();
    expect(find('[data-handheld-open="referee"]')).not.toBeNull();
    expect(find('[data-handheld-map], [data-handheld-vitals], [data-handheld-open="score"], [data-handheld-open="actions"]')).toBeNull();
    expect(find('[data-handheld-open="map"], [data-handheld-open="robot"], [data-respawn-screen]')).toBeNull();
  });
});

describe('Guarded player actions', () => {
  it('requires a second tap before righting a robot and invalidates it when permission changes', async () => {
    await mount(<Arena />);
    await open('actions');
    await action('R');
    expect(send).not.toHaveBeenCalled();
    rules({ allowRobotUpright: false });
    expect(find('[data-handheld-confirm="R"], [data-handheld-action="R"]')).toBeNull();
    rules({ allowRobotUpright: true });
    await action('R');
    await confirm('R');
    expect(send).toHaveBeenCalledExactlyOnceWith('upright-robot');
    expect(find('[data-handheld-sheet]')).toBeNull();
  });

  it.each([[3, 'O', 20, 70], [1, 'I', 2, 7]] as const)('uses the real local quote and ammo type for seat %d', async (id, key, step, amount) => {
    useAppStore.setState({ selectedRobotId: id });
    await mount(<Arena />);
    await open('actions');
    expect(actions()).toEqual([key, 'H', 'P', 'R']);
    await action(key);
    await click(find(`[data-ammo-step="${step}"]`));
    await click(find('[data-handheld-quote]'));
    expect(send).not.toHaveBeenCalled();
    await confirm('supply');
    expect(send).toHaveBeenCalledExactlyOnceWith('buy-ammo', amount);
    expect(find('[data-handheld-drawer]')).toBeNull();
  });

  it('rechecks available gold and seat before a confirmed order can be sent', async () => {
    await mount(<Arena />);
    await open('actions');
    await action('O');
    await click(find('[data-handheld-quote]'));
    snap({ redGold: 0 });
    expect(find('[data-handheld-confirm]')).toBeNull();
    expect(find('[data-handheld-quote]')?.hasAttribute('disabled')).toBe(true);
    act(() => useAppStore.setState({ selectedRobotId: 7 }));
    expect(find('[data-handheld-drawer]')).toBeNull();
    await open('actions');
    expect(actions()).toEqual(['P', 'R']);
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects remote orders in combat, then sends the live healing quote after confirmation', async () => {
    snap({}, { outOfCombatSeconds: 3 });
    await mount(<Arena />, 'en-US');
    await open('actions');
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
    await open('actions');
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

  it('cancels the action page during countdown, even when paused, and a quote on leaving phone mode', async () => {
    await mount(<Arena />);
    await open('actions');
    await action('R');
    snap({ stage: MatchStage.Countdown5s });
    expect(find('[data-handheld-confirm], [data-handheld-open="actions"], [data-handheld-open="robot"]')).toBeNull();
    snap({ stage: MatchStage.Paused, pausedFromStage: MatchStage.Countdown5s });
    expect(find('[data-handheld-open="actions"], [data-handheld-open="robot"]')).toBeNull();
    snap({ stage: MatchStage.InProgress });
    await open('actions');
    await action('O');
    await click(find('[data-handheld-quote]'));
    await mount(<Arena phone={false} />);
    expect(find('[data-handheld-confirm], [data-supply-backdrop], [data-supply-step2]')).toBeNull();
    expect(find('[data-official-scoreboard]')).not.toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('drops a pending purchase or buyback when another screen takes over', async () => {
    await mount(<Arena />);
    await open('actions');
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
    expect(find('[data-handheld-open="actions"]')).toBeNull();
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
