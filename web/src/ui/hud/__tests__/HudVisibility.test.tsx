// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { MatchStage, MinimapVisibilityMode as Mode, type MatchRobotSnapshot, type MatchSnapshot } from '@/contracts';
import { playerScreenMask } from '@/app/runtime/PlayerScreen';
import { placeBesidePlayerMask, playerMaskScale } from '../scoreboard/scoreboardHelpers';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena/GlobalTopChromeView';
import { ControlHintStrip } from '@/ui/common/ControlHintStrip';
import { ArenaHudRoot, type ExtendedArenaHudRootProps } from '../ArenaHudRoot';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let initialSnapshot: MatchSnapshot;
const find = (selector: string) => document.querySelector<HTMLElement>(selector);
const mapButton = '[data-hint-chip="bigmap"]';
const map = '[data-bigmap-surface]';
const mini = '[data-official-minimap-frameless]';
const expand = '[data-minimap-expand-btn]';

beforeAll(async () => {
  const session = new WebLocalSession({ enableWasmWorker: false });
  try {
    await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3);
    initialSnapshot = session.getLatestMatchSnapshot();
  } finally {
    session.dispose();
  }
});

beforeEach(() => {
  useAppStore.getState().resetStore();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  root = createRoot(document.body.appendChild(document.createElement('div')));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  useAppStore.getState().resetStore();
});

function key(code: string, repeat = false) {
  const e = new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true, repeat });
  act(() => { window.dispatchEvent(e); });
  return e;
}

function renderHud(overrides: Partial<ExtendedArenaHudRootProps> = {}) {
  const state = useAppStore.getState();
  const props: ExtendedArenaHudRootProps = {
    snapshot: initialSnapshot, viewerTeam: 'red', localRobotId: 3, cameraMode: 1,
    renderStats: state.renderStats, perf: state.perfStats, minimapVisibility: Mode.Off, isMultiplayer: true,
    minimapRobots: [
      { robotId: 3, team: 'red', x: 3, y: 2, yawRad: 0, isAlive: true },
      { robotId: 103, team: 'blue', x: -2, y: -1, yawRad: Math.PI, isAlive: true },
    ],
    rightDockSlot: <button data-console />, rightDockBottomSlot: <div data-input />,
    ...overrides,
  };
  act(() => {
    root.render(<>
      <ArenaHudRoot {...props} />
      <ControlHintStrip context="arena" cameraMode={props.cameraMode} isSpectator={props.isSpectator}
        allowBigMap={props.minimapVisibility !== Mode.Off} />
    </>);
  });
}

it.each([true, false])('removes every map entry while keeping the dock and personal preference (manager=%s)', (canManageRoom) => {
  const onShowMinimapChange = vi.fn();
  const onBigMapOpenChange = vi.fn();
  const show = (mode: Mode, showMinimap = true) => renderHud({
    canManageRoom, minimapVisibility: mode, showMinimap, onShowMinimapChange, onBigMapOpenChange,
  });

  show(Mode.Both);
  act(() => find(mapButton)!.click());
  expect(find('[data-bigmap-robot="103"]')).not.toBeNull();
  expect(onBigMapOpenChange).toHaveBeenLastCalledWith(true);
  show(Mode.Off);
  expect(onBigMapOpenChange).toHaveBeenLastCalledWith(false);
  expect(find(`${map},${mini},${expand},${mapButton},[data-minimap-bigmap-btn]`)).toBeNull();
  expect(find('[data-input]')).not.toBeNull();
  expect(find('[data-console]')).not.toBeNull();
  expect(find('[data-hint-chip="player-settings"]')).not.toBeNull();
  expect(key('KeyM').defaultPrevented).toBe(false);
  key('KeyM', true);
  expect(find(map)).toBeNull();
  key('Tab');
  expect(find('[data-official-aux-panel="tab"]')).not.toBeNull();
  act(() => { window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Tab' })); });

  show(Mode.TeamOnly);
  expect(find(map)).toBeNull();
  expect(find(mini)).not.toBeNull();
  act(() => find('[data-minimap-bigmap-btn]')!.click());
  expect(find('[data-bigmap-robot="3"]')).not.toBeNull();
  expect(find('[data-bigmap-robot="103"]')).toBeNull();
  show(Mode.Off, false);
  expect(find(`${map},${mini},${expand},${mapButton}`)).toBeNull();
  show(Mode.Both, false);
  expect(find(expand)).not.toBeNull();
  expect(find(mini)).toBeNull();
  expect(onShowMinimapChange).not.toHaveBeenCalled();
  key('KeyM');
  expect(find('[data-bigmap-robot="103"]')).not.toBeNull();
});

it('allows a spectator following a robot to see both teams until taking a seat', () => {
  renderHud({ viewerTeam: 'spectator', localRobotId: null, attachedRobotId: 3, isSpectator: true, canManageRoom: false });
  expect(find(mini)).not.toBeNull();
  expect(find(mapButton)).not.toBeNull();
  key('KeyM');
  expect(find('[data-bigmap-robot="3"]')).not.toBeNull();
  expect(find('[data-bigmap-robot="103"]')).not.toBeNull();
  renderHud({ canManageRoom: false });
  expect(find(`${map},${mini},${expand},${mapButton}`)).toBeNull();
});

it('keeps enemy HUD details independent of map access', () => {
  renderHud({ canManageRoom: false, showEnemyInfo: false, minimapVisibility: Mode.Both });
  expect(find('[data-hidden-gold-eye="blue"]')).not.toBeNull();
  renderHud({ canManageRoom: false, showEnemyInfo: true, minimapVisibility: Mode.Off });
  expect(find('[data-hidden-gold-eye="blue"]')).toBeNull();
  expect(find(mini)).toBeNull();
});

function playerState(patch: Partial<MatchRobotSnapshot>) {
  const snapshot = initialSnapshot;
  return {
    ...snapshot, stage: MatchStage.InProgress, redGold: 1000,
    robots: snapshot.robots.map(r => r.robotId === 3 ? { ...r, isOnline: true, ...patch } : r),
  };
}

const dead = { isAlive: false, hp: 0, respawnRemainingSeconds: 6 };
const yellow = { screenBlockSeconds: 5, yellowCards: 1, penaltyOffenderId: 3 };
const hidden = [
  mini, map, expand, '[data-input]', '[data-official-scoreboard]', '[data-base-metric-bar]',
  '[data-bottom-left-status-panel]', '[data-heat-reticle-canvas]', '[data-under-gold-stack]',
  '[data-official-aux-panel]', '[data-hud-modal="supply-ammo"]', '[data-hud-modal="remote-exchange"]',
  '[data-robot-hover-popup]', '[data-minimap-bigmap-btn]', '[data-center-economy-strip]',
];

it.each([
  ['respawn', dead], ['respawn', { ...dead, respawnRemainingSeconds: 0 }], ['yellow', yellow],
] as const)('removes all live competition panels during %s, retaining only settings and referee controls', (mask, patch) => {
  const onBigMapOpenChange = vi.fn();
  const base = {
    minimapVisibility: Mode.Both, canManageRoom: true, onBigMapOpenChange,
    topLeftSlot: <button data-settings />, onRefereeAction: vi.fn(), onMemberAction: vi.fn(),
  };
  renderHud(base);
  key('KeyM');
  expect(find(map)).not.toBeNull();
  const snapshot = playerState(patch);
  renderHud({ ...base, snapshot });
  expect(find('[data-competition-mask]')?.dataset.competitionMask).toBe(mask);
  expect(onBigMapOpenChange).toHaveBeenLastCalledWith(false);
  for (const code of ['KeyM', 'Tab', 'Backquote', 'F12', 'KeyI', 'KeyH', 'KeyO']) key(code);
  for (const selector of hidden) expect(find(selector), selector).toBeNull();
  expect(find('[data-settings]')).not.toBeNull();
  expect(find('[data-console]')).not.toBeNull();
  const robot = find('[data-referee-robot="3"]')!;
  expect(robot.textContent).toBe('R3');
  act(() => { robot.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
  expect(find('[data-robot-context-menu] [data-param-input="ref-hp"]')).not.toBeNull();
  expect(find('[data-member-action]')).toBeNull();
  key('Escape');
  act(() => find('[data-referee-edit="red-base-hp"]')!.click());
  expect(find('[data-value-editor-popup]')).not.toBeNull();
  key('Escape');
  act(() => find('[data-referee-edit="rounds"]')!.click());
  expect(find('[data-round-editor-popup]')).not.toBeNull();
  renderHud({ ...base, snapshot, canManageRoom: false });
  expect(find('[data-referee-controls], [data-console], [data-round-editor-popup]')).toBeNull();
  expect(find('[data-settings]')).not.toBeNull();
  renderHud(base);
  expect(find('[data-competition-mask]')).toBeNull();
  expect(find('[data-official-scoreboard]')).not.toBeNull();
  expect(find(mini)).not.toBeNull();
  expect(find(map)).toBeNull();
});

it('lets only the respawn card take clicks, with F1 / Y gated by eligibility and focus', () => {
  const onPlayerAction = vi.fn();
  const props = { onPlayerAction, activeSupplyModal: 'hp' as const };
  const snapshot = playerState(dead);
  renderHud({ ...props, snapshot });
  const card = find('[data-hud-modal="respawn-card"]')!;
  expect(card.classList.contains('pointer-events-auto')).toBe(true);
  expect(card.parentElement).toBe(find('[data-respawn-screen]'));
  expect(card.parentElement!.classList.contains('pointer-events-none')).toBe(true);
  expect(find('[data-penalty-screen]')).toBeNull();
  expect(key('KeyY').defaultPrevented).toBe(true);
  key('F1', true);
  expect(onPlayerAction).not.toHaveBeenCalled();
  expect(key('F1').defaultPrevented).toBe(true);
  expect(onPlayerAction).toHaveBeenCalledExactlyOnceWith('buy-respawn');
  onPlayerAction.mockClear();
  renderHud({ ...props, snapshot: { ...snapshot, stage: MatchStage.Paused } });
  key('F1');
  key('KeyY');
  renderHud({ ...props, snapshot: { ...snapshot, redGold: 0 } });
  key('F1');
  expect(onPlayerAction).not.toHaveBeenCalled();
  renderHud({ ...props, snapshot: playerState({ ...dead, respawnRemainingSeconds: 0 }) });
  const input = document.body.appendChild(document.createElement('input'));
  act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyY', bubbles: true })); });
  expect(onPlayerAction).not.toHaveBeenCalled();
  key('KeyY');
  expect(onPlayerAction).toHaveBeenCalledExactlyOnceWith('confirm-respawn');
});

it('prioritizes yellow over death and exempts attached spectators, red cards and settlement', () => {
  const snapshot = playerState({ ...dead, ...yellow });
  const onPlayerAction = vi.fn();
  renderHud({ snapshot, onPlayerAction });
  expect(find('[data-penalty-screen="yellow"]')).not.toBeNull();
  expect(find('[data-respawn-screen]')).toBeNull();
  key('F1');
  key('KeyY');
  expect(onPlayerAction).not.toHaveBeenCalled();
  renderHud({ snapshot, viewerTeam: 'spectator', localRobotId: null, attachedRobotId: 3, isSpectator: true });
  expect(find('[data-penalty-screen], [data-respawn-screen]')).toBeNull();
  expect(find(mini)).not.toBeNull();
  const robot = snapshot.robots.find(r => r.robotId === 3)!;
  expect(playerScreenMask(MatchStage.Settlement, robot)).toBeNull();
  expect(playerScreenMask(snapshot.stage, { ...robot, isRedCardEjected: true })).toBeNull();
  expect(playerScreenMask(snapshot.stage, { ...robot, ...dead, screenBlockSeconds: 0, isOnline: false })).toBeNull();
});

it('keeps precision edits outside the central warning or respawn card when space permits', () => {
  const pos = { left: 622, top: 104 };
  expect(placeBesidePlayerMask(pos, 'red', 1440)).toEqual({ left: 140, top: 104 });
  expect(placeBesidePlayerMask(pos, 'blue', 1440)).toEqual({ left: 1024, top: 104 });
  for (const width of [800, 960, 1080, 1280, 1440]) {
    const left = placeBesidePlayerMask(pos, 'red', width);
    const right = placeBesidePlayerMask(pos, 'blue', width);
    const edge = (width - 584 * playerMaskScale(width)) / 2;
    expect(left.left).toBeGreaterThanOrEqual(10);
    expect(left.left + 276 * (left.scale ?? 1)).toBeLessThan(edge);
    expect(right.left).toBeGreaterThan(width - edge);
    expect(right.left + 276 * (right.scale ?? 1)).toBeLessThanOrEqual(width - 10);
    expect(edge).toBeGreaterThan(418 * Math.max(0.5, width / 1920));
  }
});

it('fits M and P and the camera controls into a narrow arena footer without scaling other screens', () => {
  let measure!: () => void;
  const disconnect = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    constructor(update: () => void) { measure = update; }
    observe() {}
    disconnect = disconnect;
  });
  try {
    act(() => root.render(<ControlHintStrip context="arena" cameraMode={1} hasLegs canJump />));
    const footer = find('footer')!;
    const row = footer.firstElementChild as HTMLElement;
    Object.defineProperty(footer, 'clientWidth', { value: 800 });
    Object.defineProperty(row, 'offsetWidth', { value: 1600 });
    act(() => measure());
    expect(row.style.minWidth).toBe('max-content');
    expect(row.style.transform).toBe('scale(0.5)');
    expect(find(mapButton)).not.toBeNull();
    expect(find('[data-hint-chip="player-settings"]')).not.toBeNull();
    act(() => root.render(<ControlHintStrip context="menu" />));
    expect(disconnect).toHaveBeenCalled();
    expect(row.style.minWidth).toBe('');
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([false, true])('sends edits to the actual arena metric (masked=%s)', (masked) => {
  const onScoreEdit = vi.fn();
  const onRefereeAction = vi.fn();
  const state = playerState(masked ? yellow : {});
  const props = { canManageRoom: true, onScoreEdit, onRefereeAction };
  const metric = (team: string) => find(masked
    ? `[data-referee-edit="${team}-base-hp"]`
    : `[data-base-metric-bar="${team}"]`);
  const edit = (team: string) => {
    const target = metric(team)!;
    act(() => { target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    act(() => find('[data-value-editor-popup] input + button')!.click());
    key('Escape');
  };
  renderHud({ ...props, snapshot: { ...state, arenaId: 'rmul2027_3v3', redControl: 105, blueControl: 25 } });
  edit('red');
  edit('blue');
  expect(onScoreEdit.mock.calls).toEqual([['red-control', 155], ['blue-control', 75]]);
  expect(onRefereeAction).not.toHaveBeenCalled();
  onScoreEdit.mockClear();
  renderHud({ ...props, snapshot: {
    ...state, arenaId: 'rmul2027_1v1',
    robots: state.robots.map(r => ({ ...r, hp: 95, maxHp: 200 })),
  } });
  edit('red');
  edit('blue');
  expect(onScoreEdit).not.toHaveBeenCalled();
  expect(onRefereeAction.mock.calls).toEqual([['set-robot-hp', 3, 115], ['set-robot-hp', 103, 115]]);
  renderHud({ ...props, snapshot: { ...state, arenaId: 'lab_flat' } });
  if (masked) expect(metric('red')).toBeNull();
  else {
    act(() => { metric('red')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })); });
    expect(find('[data-value-editor-popup]')).toBeNull();
  }
});

it('shows stage-specific respawn cost and effects, and never offers a match respawn in 1v1', () => {
  vi.spyOn(navigator, 'language', 'get').mockReturnValue('en-US');
  const onPlayerAction = vi.fn();
  const snapshot = playerState(dead);
  const content = () => find('[data-respawn-screen]')!.textContent;
  renderHud({ snapshot: { ...snapshot, stage: MatchStage.NotStarted }, onPlayerAction });
  expect(content()).toContain('0 gold');
  expect(content()).toContain('full HP immediately');
  expect(content()).not.toContain('weakness');
  renderHud({ snapshot: { ...snapshot, stage: MatchStage.Paused, pausedFromStage: MatchStage.Preparation }, onPlayerAction });
  expect(content()).toContain('Match paused');
  expect(content()).toContain('full HP immediately');
  expect(find('[data-respawn-free-btn]')?.hasAttribute('disabled')).toBe(true);
  renderHud({ snapshot, onPlayerAction });
  expect(content()).toContain('at least 10s');
  renderHud({ snapshot: { ...snapshot, arenaId: 'rmul2027_3v3' }, onPlayerAction });
  expect(content()).toContain('supply zone');
  expect(content()).not.toContain('outpost');
  expect(find('[data-respawn-buyback-btn]')).toBeNull();
  renderHud({ snapshot: { ...snapshot, arenaId: 'rmul2027_1v1' }, onPlayerAction });
  expect(content()).toContain('Eliminated');
  expect(find('[data-respawn-free-btn]')).toBeNull();
  key('KeyY');
  expect(onPlayerAction).not.toHaveBeenCalled();
  vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  renderHud({ snapshot: { ...snapshot }, onPlayerAction });
  expect(content()).toContain('至少无敌 10 秒');
});

it('preserves accessible graphics and audio buttons in a compact arena toolbar', () => {
  vi.stubGlobal('innerWidth', 800);
  vi.stubGlobal('innerHeight', 540);
  try {
    useAppStore.getState().setScreen('arena');
    act(() => root.render(<GlobalTopChromeView />));
    const buttons = () => Array.from(document.querySelectorAll('[data-top-chrome-capsule] button'));
    expect(buttons()).toHaveLength(3);
    for (const button of buttons()) {
      expect(button.getAttribute('aria-label')).toBeTruthy();
      expect(button.querySelector('svg')).not.toBeNull();
    }
    act(() => root.render(<GlobalTopChromeView showRobotPill={false} />));
    expect(buttons()).toHaveLength(2);
    expect(find('[data-top-chrome-fps]')?.classList.contains('sr-only')).toBe(true);
    vi.stubGlobal('innerWidth', 1440);
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(find('[data-top-chrome-fps]')?.classList.contains('sr-only')).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});
