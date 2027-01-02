// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArenaId, MatchSnapshot } from '@/contracts';
import { RefereeEngine2027 } from '@/sim';
import { MinimapOverlay } from '@/ui/hud/MinimapOverlay';
import { TopScoreboardBar } from '@/ui/hud/TopScoreboardBar';
import { BigMapOverlay } from '@/ui/hud/overlays/BigMapOverlay';
import { OfficialAuxPanelsHost } from '@/ui/hud/overlays/OfficialAuxPanelsHost';
import { UnderGoldCaptureBanners } from '@/ui/hud/overlays/UnderGoldCaptureBanners';
import {
  TEST_PERF_STATS,
  TEST_RENDER_STATS,
  createUiTestRoot,
  dispatchKey,
  dispatchMouse,
  makeSnapshot,
  mockHudCanvas,
  mockNavigatorLanguage,
  resetAppStore,
} from '@/test';

const { mount, unmount } = createUiTestRoot();
let restoreLanguage: (() => void) | null = null;

function makeRefereeSnapshot(arenaId: ArenaId = 'rmuc2027_7v7', onlineIds: readonly number[] = []): MatchSnapshot {
  const ref = new RefereeEngine2027(arenaId, Math.random, { defaultRobotsOffline: true });
  for (const id of onlineIds) {
    ref.setRobotOnline(id, true);
  }
  return ref.getSnapshot();
}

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

describe('HUD map overlays, arena-switch state reset, and observer markers', () => {
  it('deduplicates controlled pings in BigMapOverlay and MinimapOverlay and clears local pings on arena switch', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const snap7 = makeSnapshot({ arenaId: 'rmuc2027_7v7' });
    const snap3 = makeSnapshot({ arenaId: 'rmul2027_3v3' });

    let parentPings: Array<{ id: number; x: number; y: number; team: 'red'; createdAtMs: number; ttlMs: number }> = [];
    const onMinimapPing = vi.fn((x: number, y: number) => {
      parentPings = [{ id: 101, x, y, team: 'red', createdAtMs: Date.now(), ttlMs: 3200 }];
    });

    const container = await mount(
      <BigMapOverlay
        snapshot={snap7}
        viewerTeam="red"
        assistInfoEnhanced
        robots={[]}
        pings={parentPings}
        onMinimapPing={onMinimapPing}
      />,
    );
    const svg = container.querySelector<SVGSVGElement>('[data-bigmap-surface]')!;
    dispatchMouse(svg, 'click', { clientX: 300, clientY: 180 });
    expect(onMinimapPing).toHaveBeenCalledTimes(1);

    await mount(
      <BigMapOverlay
        snapshot={snap7}
        viewerTeam="red"
        assistInfoEnhanced
        robots={[]}
        pings={parentPings}
        onMinimapPing={onMinimapPing}
      />,
    );
    expect(container.querySelectorAll('[data-bigmap-ping]').length).toBe(1);

    await mount(
      <BigMapOverlay snapshot={snap7} viewerTeam="red" assistInfoEnhanced robots={[]} />,
    );
    dispatchMouse(svg, 'click', { clientX: 300, clientY: 180 });
    expect(container.querySelectorAll('[data-bigmap-ping]').length).toBe(1);

    await mount(
      <BigMapOverlay snapshot={snap3} viewerTeam="red" assistInfoEnhanced robots={[]} />,
    );
    expect(container.querySelectorAll('[data-bigmap-ping]').length).toBe(0);

    let controlledPings: Array<{ id: number; x: number; y: number; team: 'red'; createdAtMs: number; ttlMs: number }> = [];
    const onPing = vi.fn((x: number, y: number) => {
      controlledPings = [{ id: 201, x, y, team: 'red', createdAtMs: Date.now(), ttlMs: 3200 }];
    });

    await mount(
      <MinimapOverlay
        snapshot={snap3}
        viewerTeam="red"
        assistInfoEnhanced
        robots={[]}
        pings={controlledPings}
        onPing={onPing}
      />,
    );
    const canvas = container.querySelector('canvas')!;
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 214));
    dispatchMouse(canvas, 'click', { clientX: 200, clientY: 100 });
    expect(onPing).toHaveBeenCalledTimes(1);

    await mount(
      <MinimapOverlay
        snapshot={snap3}
        viewerTeam="red"
        assistInfoEnhanced
        robots={[]}
        pings={controlledPings}
        onPing={onPing}
      />,
    );
    expect(container.querySelectorAll('[data-minimap-ping] circle')).toHaveLength(2);
  });

  it('closes TopScoreboardBar floating context menus when arenaId or resetSequence changes', async () => {
    const snap7 = makeSnapshot({ arenaId: 'rmuc2027_7v7', resetSequence: 1 });
    const container = await mount(
      <TopScoreboardBar
        snapshot={snap7}
        viewerTeam="spectator"
        renderStats={TEST_RENDER_STATS}
        perf={TEST_PERF_STATS}
        collapsed={false}
        onToggleCollapse={() => {}}
        canManageRoom
      />,
    );

    dispatchMouse(container.querySelector('[data-roster-card="3"]')!, 'contextmenu');
    expect(container.querySelector('[data-robot-context-menu]')).not.toBeNull();

    await mount(
      <TopScoreboardBar
        snapshot={makeSnapshot({ arenaId: 'rmul2027_3v3', resetSequence: 1 })}
        viewerTeam="spectator"
        renderStats={TEST_RENDER_STATS}
        perf={TEST_PERF_STATS}
        collapsed={false}
        onToggleCollapse={() => {}}
        canManageRoom
      />,
    );
    expect(container.querySelector('[data-robot-context-menu]')).toBeNull();

    dispatchMouse(container.querySelector('[data-roster-card="3"]')!, 'contextmenu');
    expect(container.querySelector('[data-robot-context-menu]')).not.toBeNull();

    await mount(
      <TopScoreboardBar
        snapshot={makeSnapshot({ arenaId: 'rmul2027_3v3', resetSequence: 2 })}
        viewerTeam="spectator"
        renderStats={TEST_RENDER_STATS}
        perf={TEST_PERF_STATS}
        collapsed={false}
        onToggleCollapse={() => {}}
        canManageRoom
      />,
    );
    expect(container.querySelector('[data-robot-context-menu]')).toBeNull();
  });

  it('closes OfficialAuxPanelsHost BigMap on arenaId change without attaching a MutationObserver', async () => {
    const observeSpy = vi.spyOn(MutationObserver.prototype, 'observe');
    const container = await mount(
      <OfficialAuxPanelsHost
        snapshot={makeSnapshot({ arenaId: 'rmuc2027_7v7' })}
        localRobot={undefined}
        isSpectator
      />,
    );

    dispatchKey('KeyM', window, { key: 'm' });
    expect(container.querySelector('[data-official-aux-panel="map"]')).not.toBeNull();
    expect(observeSpy).not.toHaveBeenCalled();

    await mount(
      <OfficialAuxPanelsHost
        snapshot={makeSnapshot({ arenaId: 'lab_flat' })}
        localRobot={undefined}
        isSpectator
      />,
    );
    expect(container.querySelector('[data-official-aux-panel="map"]')).toBeNull();
  });

  it('resets UnderGoldCaptureBanners cleanly across arenaId and resetSequence changes', () => {
    const html = renderToStaticMarkup(
      <UnderGoldCaptureBanners
        snapshot={makeSnapshot({ arenaId: 'rmuc2027_7v7', resetSequence: 2 })}
        focusRobotId={null}
      />,
    );
    expect(html).toBe('');
  });

  it('omits observer cyan dot and FOV cone in MinimapOverlay for spectators across all 4 arenas', async () => {
    const allArenas: readonly ArenaId[] = ['rmuc2027_7v7', 'rmul2027_3v3', 'rmul2027_1v1', 'lab_flat'];
    const { styles } = mockHudCanvas();
    for (const arenaId of allArenas) {
      styles.length = 0;
      await mount(
        <MinimapOverlay
          snapshot={makeRefereeSnapshot(arenaId, [])}
          viewerTeam="spectator"
          assistInfoEnhanced={false}
          robots={[]}
          observerPose={{ x: 0, y: 0, yawRad: 0 }}
        />,
      );
      expect(styles.length, arenaId).toBeGreaterThan(0);
      for (const style of styles) {
        expect(style.toUpperCase(), `${arenaId} fill/stroke`).not.toContain('#00DBFF');
        expect(style.replace(/\s+/g, ''), `${arenaId} fill/stroke`).not.toContain('0,219,255');
      }
      await unmount();
    }
  });

  it('omits spectator observer dot in BigMapOverlay across all 4 arenas while keeping self FOV cone for seated players', () => {
    const allArenas: readonly ArenaId[] = ['rmuc2027_7v7', 'rmul2027_3v3', 'rmul2027_1v1', 'lab_flat'];
    for (const arenaId of allArenas) {
      const specHtml = renderToStaticMarkup(
        <BigMapOverlay
          snapshot={makeRefereeSnapshot(arenaId, [])}
          viewerTeam="spectator"
          assistInfoEnhanced={false}
          robots={[]}
          observerPose={{ x: 0, y: 0, yawRad: 0 }}
        />,
      );
      expect(specHtml, arenaId).not.toContain('data-bigmap-observer');
      expect(specHtml.toUpperCase(), arenaId).not.toContain('#00DBFF');
      expect(specHtml.replace(/\s+/g, ''), arenaId).not.toContain('0,219,255');
    }

    const loggedInHtml = renderToStaticMarkup(
      <BigMapOverlay
        snapshot={makeRefereeSnapshot('rmuc2027_7v7', [3])}
        viewerTeam="red"
        assistInfoEnhanced={false}
        robots={[
          {
            robotId: 3,
            team: 'red',
            x: 8.5,
            y: -2.0,
            yawRad: 0,
            gimbalYawRad: 0,
            isAlive: true,
            isLocalPlayer: true,
          },
        ]}
        observerPose={{ x: 0, y: 0, yawRad: 0 }}
      />,
    );
    expect(loggedInHtml).toContain('data-bigmap-robot="3"');
    expect(loggedInHtml).toContain('data-bigmap-local="true"');
    expect(loggedInHtml).toContain('stop-color="#A8FD2D"');
    expect(loggedInHtml).toMatch(/<path [^>]*fill="url\(#/);
    expect(loggedInHtml).not.toContain('data-bigmap-observer');
    expect(loggedInHtml.toUpperCase()).not.toContain('#00DBFF');
  });
});
