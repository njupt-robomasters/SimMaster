// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MatchStage,
  type MatchSnapshot,
  type MatchTerritorySnapshot,
  type RenderStats,
  type SimPerformanceStats,
} from '@/contracts';
import { useAppStore } from '@/store';
import { ToastStack } from '@/ui/common/ToastStack';
import { TopScoreboardBar } from '../TopScoreboardBar';
import {
  OfficialControlProgressBarSvg,
  OfficialEconomyFortressBarSvg,
  OfficialOutpostRing,
  OfficialScoreboardPlateSvg,
} from '../scoreboard/ScoreboardPlatesSvg';
import {
  getStandbyStandardClockText,
  resolveOutpostRingState,
} from '../scoreboard/scoreboardHelpers';

beforeEach(() => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  return () => language.mockRestore();
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_RENDER_STATS: RenderStats = {
  backendId: 'three-webgpu',
  backendBadge: 'WebGPU',
  gpuName: 'Test GPU',
  fps: 60,
  frameTimeMs: 16.6,
  drawCalls: 20,
  triangles: 10000,
  activeArenaId: 'rmuc2027_7v7',
};

const BASE_PERF: SimPerformanceStats = {
  worldTimeScale: 1,
  localRobotTimeScale: 1,
  physicsStepMs: 2.0,
  physicsHz: 200,
  isLocalSlowdownActive: false,
  engineBackend: 'mujoco-wasm',
};

function makeTerritory(overrides: Partial<MatchTerritorySnapshot> = {}): MatchTerritorySnapshot {
  return {
    team: 'red',
    kind: 0,
    fullOwner: 'red',
    temporaryOwner: 'none',
    captureProgressSeconds: 0,
    fullControlProgressSeconds: 0,
    highGroundHolder: 'none',
    redActive: false,
    blueActive: false,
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
    blueGold: 800,
    redBaseHp: 10000,
    blueBaseHp: 10000,
    redOutpostHp: 1000,
    blueOutpostHp: 1000,
    redScore: 1,
    blueScore: 0,
    redControl: 140,
    blueControl: 60,
    winnerTeam: 0,
    winReasonCode: 0,
    currentRound: 1,
    totalRounds: 3,
    robots: [],
    territories: [
      makeTerritory({ team: 'red', fullOwner: 'red' }),
      makeTerritory({ team: 'blue', fullOwner: 'blue' }),
    ],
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

describe('TopScoreboardBar Row 1 Unified Horizontal Axis & Row 2 Control/Gold Hierarchy', () => {
  it('aligns Row 1 to a unified horizontal centerline (centerY=40, collinear 32px Base & Outpost HP bars) with zero descending staircase offsets', () => {
    const html = renderToStaticMarkup(
      React.createElement(TopScoreboardBar, {
        snapshot: makeSnapshot(),
        viewerTeam: 'red',
        localRobotId: 3,
        renderStats: BASE_RENDER_STATS,
        perf: BASE_PERF,
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );

    // Row 1 compact 70px container with centered 60px wings (centerY=40) & 10px gap to Row 2
    expect(html).toContain('data-scoreboard-row1="true"');
    expect(html).toContain('h-[70px] items-end justify-center');
    expect(html).toContain('data-scoreboard-wing="red"');
    expect(html).toContain('data-scoreboard-wing="blue"');
    expect(html).toContain('h-[60px] items-center');
    expect(html).toContain('gap-[10px]');

    // Legacy descending staircase top-margins completely eliminated
    expect(html).not.toContain('mt-[16px]');
    expect(html).not.toContain('mt-[40px]');
    expect(html).not.toContain('mt-[46px]');

    // Outpost cluster centered on horizontal axis with floating label above bar, 46x46 compact ring, zero obsolete 2026 rebuild copy
    expect(html).toContain('data-outpost-cluster="red"');
    expect(html).toContain('data-outpost-cluster="blue"');
    expect(html).toContain('data-outpost-label="red"');
    expect(html).toContain('data-outpost-label="blue"');
    expect(html).not.toContain('剩余重建次数');

    // Emblems 56x56 centered on axis, Base HP (252x32) & Outpost HP (108x32) strictly collinear at height:32px with golden invincible shimmer intact
    expect(html).toContain('data-team-emblem="red"');
    expect(html).toContain('h-[56px] w-[56px]');
    expect(html).toContain('-mr-[9px]');
    expect(html).toContain('-ml-[9px]');
    expect(html).toContain('data-base-invincible="true"');
    expect(html.match(/height:32px/g)?.length).toBe(4);
  });

  it('renders OfficialScoreboardPlateSvg at sleek 296x70 with narrow crown cap clearing emblems and wings centered at y=40', () => {
    const html = renderToStaticMarkup(
      React.createElement(OfficialScoreboardPlateSvg, {
        redScore: 2,
        blueScore: 1,
        clockText: '5:42',
        roundText: 'Round 2/3',
        phaseSubText: '比赛中',
        phaseSubColor: '#36D97C',
        isUrgent: false,
        canEdit: false,
      }),
    );

    expect(html).toContain('width="296"');
    expect(html).toContain('height="70"');
    expect(html).toContain('viewBox="0 0 296 70"');
    expect(html).toContain('points="48,0 248,0 236,16 60,16"');
    expect(html).toContain('data-score-wing="red"');
    expect(html).toContain('data-score-wing="blue"');
    expect(html).toContain('data-score-clock-plate="true"');
    expect(html).toContain('5:42');
    expect(html).toContain('Round 2/3');
  });

  it('places 2027 Control (top tier) above full-size Gold (bottom tier) on 7V7 and hides Control on 1V1 / lab_flat', () => {
    const html7v7 = renderToStaticMarkup(
      React.createElement(TopScoreboardBar, {
        snapshot: makeSnapshot({
          arenaId: 'rmuc2027_7v7',
          redControl: 180,
          blueControl: 90,
          redGold: 800,
          blueGold: 650,
        }),
        viewerTeam: 'spectator',
        localRobotId: null,
        renderStats: BASE_RENDER_STATS,
        perf: BASE_PERF,
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );

    const ctrlIdx = html7v7.indexOf('data-control-progress-bar="true"');
    const goldIdx = html7v7.indexOf('data-economy-fortress-bar="true"');
    expect(ctrlIdx).toBeGreaterThan(-1);
    expect(goldIdx).toBeGreaterThan(ctrlIdx);
    expect(html7v7).toContain('控制度');
    expect(html7v7).toContain('data-red-control="180"');
    expect(html7v7).toContain('data-blue-control="90"');
    expect(html7v7).toContain('data-control-leader="red"');
    expect(html7v7).toContain('width="340" height="34"');
    expect(html7v7).toContain('width="328" height="46"');

    // Control bar tug-of-war renders battlefront split marker when both sides have points
    const ctrlSvgHtml = renderToStaticMarkup(
      React.createElement(OfficialControlProgressBarSvg, {
        redControl: 120,
        blueControl: 80,
        canEdit: true,
      }),
    );
    expect(ctrlSvgHtml).toContain('data-control-fill="red"');
    expect(ctrlSvgHtml).toContain('data-control-fill="blue"');
    expect(ctrlSvgHtml).toContain('data-control-split-marker="true"');

    // Full-size Gold bar uses generous 328x46 proportions with readable numerals
    const econSvgHtml = renderToStaticMarkup(
      React.createElement(OfficialEconomyFortressBarSvg, {
        redGold: 800,
        blueGold: 800,
        showRed: true,
        showBlue: true,
        isBlueViewer: false,
        redFortressState: 'occupied',
        blueFortressState: 'neutral',
        canEdit: false,
      }),
    );
    expect(econSvgHtml).toContain('width="328"');
    expect(econSvgHtml).toContain('height="46"');
    expect(econSvgHtml).toContain('font-size="20.5"');

    // 1V1 and lab_flat cleanly hide the 7V7 Control progress bar
    for (const arenaId of ['rmul2027_1v1', 'lab_flat'] as const) {
      const modeHtml = renderToStaticMarkup(
        React.createElement(TopScoreboardBar, {
          snapshot: makeSnapshot({ arenaId, stage: MatchStage.NotStarted, phaseRemainingSeconds: 0 }),
          viewerTeam: 'red',
          localRobotId: 3,
          renderStats: BASE_RENDER_STATS,
          perf: BASE_PERF,
          collapsed: false,
          onToggleCollapse: () => {},
        }),
      );
      expect(modeHtml).not.toContain('data-control-progress-bar="true"');
      expect(modeHtml).toContain('data-economy-fortress-bar="true"');
    }
  });
});

describe('Plan B — 2027 Outpost 5-Second Capture / Full-Control Progress Ring', () => {
  it('resolves all 5 territory ring states accurately from MatchTerritorySnapshot', () => {
    // 1. Clean full control -> 100% ring in fullOwner color, glyph 'A'
    const full = resolveOutpostRingState('red', makeTerritory({ team: 'red', fullOwner: 'red' }));
    expect(full.mode).toBe('full');
    expect(full.progress).toBe(1);
    expect(full.activeTeam).toBe('red');
    expect(full.glyph).toBe('A');

    // 2. Enemy capturing (2.5s / 5s) -> 50% ring in capturing team (blue) color, glyph 'A'
    const capturing = resolveOutpostRingState(
      'red',
      makeTerritory({
        team: 'red',
        fullOwner: 'red',
        captureProgressSeconds: 2.5,
        blueActive: true,
      }),
    );
    expect(capturing.mode).toBe('capturing');
    expect(capturing.progress).toBeCloseTo(0.5, 5);
    expect(capturing.activeTeam).toBe('blue');
    expect(capturing.trackTeam).toBe('red');
    expect(capturing.glyph).toBe('A');

    // 3. Contested (redActive && blueActive, 3.0s / 5s) -> 60% ring + contested flag
    const contested = resolveOutpostRingState(
      'red',
      makeTerritory({
        team: 'red',
        fullOwner: 'red',
        captureProgressSeconds: 3.0,
        redActive: true,
        blueActive: true,
      }),
    );
    expect(contested.mode).toBe('contested');
    expect(contested.progress).toBeCloseTo(0.6, 5);
    expect(contested.contested).toBe(true);
    expect(contested.activeTeam).toBe('blue');

    // 4. Temporary control held cleanly -> 100% ring in temporaryOwner color, glyph '临'
    const temp = resolveOutpostRingState(
      'red',
      makeTerritory({
        team: 'red',
        fullOwner: 'red',
        temporaryOwner: 'blue',
        fullControlProgressSeconds: 0,
        blueActive: true,
      }),
    );
    expect(temp.mode).toBe('temporary');
    expect(temp.progress).toBe(1);
    expect(temp.activeTeam).toBe('blue');
    expect(temp.glyph).toBe('临');

    // 5. Temporary control retreating after leaving (2.0s / 5s) -> drains 100% -> 60% in ORIGINAL temporaryOwner color
    const consolidating = resolveOutpostRingState(
      'red',
      makeTerritory({
        team: 'red',
        fullOwner: 'red',
        temporaryOwner: 'blue',
        fullControlProgressSeconds: 2.0,
      }),
    );
    expect(consolidating.mode).toBe('consolidating');
    expect(consolidating.progress).toBeCloseTo(0.6, 5);
    expect(consolidating.activeTeam).toBe('blue');
    expect(consolidating.trackTeam).toBe('red');
    expect(consolidating.glyph).toBe('临');

    // SVG output: 46x46 compact ring, amber contested border, zero 剩余重建次数 text
    const contestedSvg = renderToStaticMarkup(
      React.createElement(OfficialOutpostRing, {
        team: 'red',
        territory: makeTerritory({
          team: 'red',
          fullOwner: 'red',
          captureProgressSeconds: 3.0,
          redActive: true,
          blueActive: true,
        }),
        hp: 800,
      }),
    );
    expect(contestedSvg).toContain('width="46"');
    expect(contestedSvg).toContain('height="46"');
    expect(contestedSvg).toContain('stroke="#FFD376"');
    expect(contestedSvg).toContain('data-outpost-ring-state="contested"');
    expect(contestedSvg).toContain('data-outpost-ring-progress="0.600"');
    expect(contestedSvg).not.toContain('剩余重建次数');
  });
});

describe('RMUL 2027 1V1 Standby Clock & Arena ToastStack Clearance', () => {
  let hostEl: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    if (hostEl) {
      hostEl.remove();
      hostEl = null;
    }
    useAppStore.getState().resetStore();
  });

  it('uses 02:00 / 2:00 standby clock for RMUL 2027 1V1', () => {
    expect(getStandbyStandardClockText('rmul2027_1v1')).toBe('02:00');
    expect(getStandbyStandardClockText('rmul2027_3v3')).toBe('05:00');
    expect(getStandbyStandardClockText('rmuc2027_7v7')).toBe('07:00');
    expect(getStandbyStandardClockText('lab_flat')).toBe('FREE');

    const html1v1 = renderToStaticMarkup(
      React.createElement(TopScoreboardBar, {
        snapshot: makeSnapshot({
          arenaId: 'rmul2027_1v1',
          stage: MatchStage.NotStarted,
          phaseRemainingSeconds: 0,
        }),
        viewerTeam: 'red',
        localRobotId: 3,
        renderStats: BASE_RENDER_STATS,
        perf: BASE_PERF,
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );
    expect(html1v1).toContain('>2:00<');
    expect(html1v1).not.toContain('>3:00<');
  });

  it('positions Arena ToastStack cleanly below Row 2 Control + Gold bars (top >= 198px at 1080p)', () => {
    const origW = window.innerWidth;
    const origH = window.innerHeight;
    try {
      Object.defineProperty(window, 'innerWidth', { value: 1920, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: 1080, configurable: true });

      useAppStore.getState().resetStore();
      useAppStore.getState().setScreen('arena');
      useAppStore.getState().pushToast('success', '已登录成功：R3 - 红 3 步兵');

      hostEl = document.createElement('div');
      document.body.appendChild(hostEl);
      root = createRoot(hostEl);
      act(() => {
        root!.render(React.createElement(ToastStack));
      });

      const toastHost = hostEl.querySelector<HTMLElement>('[data-arena-toast-host]');
      expect(toastHost).not.toBeNull();
      const topPx = Number.parseInt(toastHost!.style.top, 10);
      // Row 1 (84) + gap (12) + Row 2 Control (34) + gap (5) + Gold (46) = 181px (active roster ends at 187px)
      expect(topPx).toBeGreaterThanOrEqual(198);
      expect(topPx).toBe(204);
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: origW, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: origH, configurable: true });
    }
  });

  it('clears the golden Base invulnerable border when Base is destroyed (0 HP), invulnerability is unlocked, or Outpost is converted to the opponent', () => {
    // 1. Destroyed Red Base (0 HP) even with Red Outpost alive -> Red border MUST be hidden; Blue remains invulnerable
    const destroyedRedHtml = renderToStaticMarkup(
      React.createElement(TopScoreboardBar, {
        snapshot: makeSnapshot({
          arenaId: 'rmuc2027_7v7',
          redBaseHp: 0,
          blueBaseHp: 5000,
          redOutpostHp: 1000,
          blueOutpostHp: 1000,
          redBaseInvulnerable: false,
          blueBaseInvulnerable: true,
        }),
        viewerTeam: 'spectator',
        localRobotId: null,
        renderStats: BASE_RENDER_STATS,
        perf: BASE_PERF,
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );
    expect(destroyedRedHtml.match(/data-base-invincible="true"/g)?.length).toBe(1);

    // 2. Red Outpost converted to Blue full ownership (500 HP, temporaryOwner = 'none', fullOwner = 'blue') -> Red Base is NO longer invulnerable
    const convertedOutpostHtml = renderToStaticMarkup(
      React.createElement(TopScoreboardBar, {
        snapshot: makeSnapshot({
          arenaId: 'rmuc2027_7v7',
          redBaseHp: 5000,
          blueBaseHp: 5000,
          redOutpostHp: 500,
          blueOutpostHp: 1000,
          territories: [
            {
              team: 'red',
              kind: 0,
              fullOwner: 'blue',
              temporaryOwner: 'none',
              captureProgressSeconds: 0,
              fullControlProgressSeconds: 0,
              highGroundHolder: 'none',
              redActive: false,
              blueActive: false,
            },
            {
              team: 'blue',
              kind: 0,
              fullOwner: 'blue',
              temporaryOwner: 'none',
              captureProgressSeconds: 0,
              fullControlProgressSeconds: 0,
              highGroundHolder: 'none',
              redActive: false,
              blueActive: false,
            },
          ],
        }),
        viewerTeam: 'spectator',
        localRobotId: null,
        renderStats: BASE_RENDER_STATS,
        perf: BASE_PERF,
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );
    expect(convertedOutpostHtml.match(/data-base-invincible="true"/g)?.length).toBe(1);

    // 3. Explicit unlocked state on both bases -> zero golden borders
    const unlockedHtml = renderToStaticMarkup(
      React.createElement(TopScoreboardBar, {
        snapshot: makeSnapshot({
          arenaId: 'rmuc2027_7v7',
          redBaseHp: 5000,
          blueBaseHp: 5000,
          redBaseInvulnerable: false,
          blueBaseInvulnerable: false,
        }),
        viewerTeam: 'spectator',
        localRobotId: null,
        renderStats: BASE_RENDER_STATS,
        perf: BASE_PERF,
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );
    expect(unlockedHtml).not.toContain('data-base-invincible="true"');
  });

  it('renders a rebuilt 7V7 outpost (500 HP) at exact 50.00% half-bar width with flipped owner color (NOT 100%)', () => {
    const rebuiltHtml = renderToStaticMarkup(
      React.createElement(TopScoreboardBar, {
        snapshot: makeSnapshot({
          arenaId: 'rmuc2027_7v7',
          redOutpostHp: 1000,
          blueOutpostHp: 500,
          redOutpostRebuilds: 0,
          blueOutpostRebuilds: 1,
          territories: [
            {
              team: 'red',
              kind: 0,
              fullOwner: 'red',
              temporaryOwner: 'none',
              captureProgressSeconds: 0,
              fullControlProgressSeconds: 0,
              highGroundHolder: 'none',
              redActive: false,
              blueActive: false,
            },
            {
              team: 'blue',
              kind: 0,
              fullOwner: 'red', // Blue outpost destroyed & rebuilt as Red's outpost at 500 HP
              temporaryOwner: 'none',
              captureProgressSeconds: 0,
              fullControlProgressSeconds: 0,
              highGroundHolder: 'none',
              redActive: false,
              blueActive: false,
            },
          ],
        }),
        viewerTeam: 'red',
        localRobotId: 3,
        renderStats: BASE_RENDER_STATS,
        perf: BASE_PERF,
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );

    const doc = new DOMParser().parseFromString(rebuiltHtml, 'text/html');
    const redOutpostBar = doc.querySelector<HTMLElement>('[data-outpost-bar="red"]');
    const blueOutpostBar = doc.querySelector<HTMLElement>('[data-outpost-bar="blue"]');
    expect(redOutpostBar).not.toBeNull();
    expect(blueOutpostBar).not.toBeNull();

    // Intact Red Outpost (1000/1000) -> 100% full bar
    const redFill = redOutpostBar!.querySelector<HTMLElement>('[data-bar-fill="true"]');
    expect(redOutpostBar!.getAttribute('data-outpost-hp')).toBe('1000');
    expect(redOutpostBar!.getAttribute('data-outpost-max-hp')).toBe('1000');
    expect(redFill?.getAttribute('data-bar-ratio')).toBe('1.0000');
    expect(Number.parseFloat(redFill?.style.width ?? '0')).toBeCloseTo(100, 2);

    // Rebuilt Blue Outpost (500/1000, now owned by Red) -> EXACT 50% half-bar width & Red fill color
    const blueFill = blueOutpostBar!.querySelector<HTMLElement>('[data-bar-fill="true"]');
    expect(blueOutpostBar!.getAttribute('data-outpost-hp')).toBe('500');
    expect(blueOutpostBar!.getAttribute('data-outpost-max-hp')).toBe('1000');
    expect(blueOutpostBar!.getAttribute('data-outpost-owner')).toBe('red');
    expect(blueFill?.getAttribute('data-bar-ratio')).toBe('0.5000');
    expect(Number.parseFloat(blueFill?.style.width ?? '0')).toBeCloseTo(50, 2);
    expect(blueFill?.getAttribute('style')).toContain('#D93B43');
  });
});
