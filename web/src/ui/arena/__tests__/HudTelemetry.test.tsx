// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { useAppStore } from '@/store';
import { MinimapOverlay } from '@/ui/hud/MinimapOverlay';
import { TopScoreboardBar } from '@/ui/hud/TopScoreboardBar';
import { HudConsole } from '../HudConsole';

beforeEach(() => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  return () => language.mockRestore();
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let session: WebLocalSession;
beforeEach(async () => {
  useAppStore.getState().resetStore();
  useAppStore.getState().setArenaId('rmuc2027_7v7');
  session = new WebLocalSession({ enableWasmWorker: false });
  await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
  useAppStore.getState().setMatchSnapshot(session.getLatestMatchSnapshot());
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root.unmount());
  session.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
  useAppStore.getState().resetStore();
});

it('projects the animated field debugger only while visible, refreshing immediately on reveal', () => {
  session.applyPropCommand({ type: 'setStationDoorSmooth', team: 'red', open: true });
  expect(session.getArenaPropController().isAnimating()).toBe(true);
  const read = vi.spyOn(session, 'getArenaPropUiSnapshot');
  const click = (text: string) => {
    const button = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
    expect(button).toBeDefined();
    act(() => button!.click());
  };
  const advance = () => act(() => {
    for (let i = 0; i < 12; i++) session.stepFrame(1 / 60);
    useAppStore.getState().setMatchSnapshot(session.getLatestMatchSnapshot());
  });
  act(() => root.render(<HudConsole session={session} />));
  advance();
  expect(read).not.toHaveBeenCalled();
  click('场地道具');
  expect(read).toHaveBeenCalled();
  read.mockClear();
  advance();
  expect(read).toHaveBeenCalled();
  click('收起');
  read.mockClear();
  advance();
  expect(read).not.toHaveBeenCalled();
  click('裁判 / 道具');
  expect(read).toHaveBeenCalled();
  click('裁判操作');
  read.mockClear();
  advance();
  expect(read).not.toHaveBeenCalled();
});

it('skips unchanged map paints but tracks ownership and retires controlled ping animation', () => {
  vi.useFakeTimers();
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const snapshot = session.getLatestMatchSnapshot();
  const pings = [{ id: 1, x: 3, y: 5, team: 'red' as const, createdAtMs: Date.now(), ttlMs: 400 }];
  const props = { viewerTeam: 'red' as const, assistInfoEnhanced: false, robots: [], pings, onPing: vi.fn() };
  act(() => root.render(<MinimapOverlay {...props} snapshot={snapshot} />));
  expect(context).toHaveBeenCalledTimes(1);
  const copy = { ...snapshot, territories: snapshot.territories.map((t) => ({ ...t })) };
  act(() => root.render(<MinimapOverlay {...props} snapshot={copy} />));
  expect(context).toHaveBeenCalledTimes(1);
  const capture = copy.territories.find((t) => t.team === 'red' && t.kind === 0)!;
  const outpost = document.querySelector('[data-minimap-structure="red-outpost"]');
  expect(outpost?.querySelector('[stroke="#E63946"]')).not.toBeNull();
  capture.fullOwner = 'blue';
  act(() => root.render(<MinimapOverlay {...props} snapshot={copy} />));
  expect(outpost?.querySelector('[stroke="#1FA4F5"]')).not.toBeNull();
  expect(document.querySelector('[data-minimap-ping]')).not.toBeNull();
  expect(context).toHaveBeenCalledTimes(1);
  act(() => { vi.advanceTimersByTime(500); });
  expect(document.querySelector('[data-minimap-ping]')).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
  act(() => { vi.advanceTimersByTime(500); });
  expect(context).toHaveBeenCalledTimes(1);
});

it('refreshes the score plates and opens editors with the current values and permissions', () => {
  const state = useAppStore.getState();
  const snapshot = session.getLatestMatchSnapshot();
  const show = (next: typeof snapshot, canManageRoom = true, assistInfoEnhanced = true) => act(() => {
    root.render(<TopScoreboardBar snapshot={next} viewerTeam="red" localRobotId={3} collapsed={false}
      assistInfoEnhanced={assistInfoEnhanced}
      renderStats={state.renderStats} perf={state.perfStats} onToggleCollapse={vi.fn()} canManageRoom={canManageRoom} />);
  });
  const open = (selector: string) => {
    const target = document.querySelector(selector)!;
    act(() => { target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })); });
    const draft = document.querySelector<HTMLInputElement>('[data-value-editor-popup] input')?.value;
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    return draft;
  };
  show(snapshot);
  const next = {
    ...snapshot, redBaseHp: 1234, redOutpostHp: 420, blueGold: 871,
    territories: snapshot.territories.map((t) =>
      t.team === 'red' && t.kind === 0 ? { ...t, fullOwner: 'blue' as const } : t),
  };
  show(next);
  expect(document.querySelector('[data-outpost-bar="red"]')?.getAttribute('data-outpost-owner')).toBe('blue');
  expect(open('[data-base-metric-bar="red"]')).toBe('1234');
  expect(open('[data-outpost-bar="red"] [title]')).toBe('420');
  expect(open('[data-economy-fortress-bar]')).toBe('871');
  show(next, false, false);
  expect(open('[data-economy-fortress-bar]')).toBeUndefined();
  expect(document.querySelector('[data-hidden-gold-eye="blue"]')).not.toBeNull();
});
