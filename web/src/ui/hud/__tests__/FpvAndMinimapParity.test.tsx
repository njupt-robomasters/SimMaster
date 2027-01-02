// @vitest-environment jsdom
import React, { act } from 'react';
import { BottomLeftStatusPanel } from '../BottomLeftStatusPanel';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RENDER_QUALITY,
  MatchStage,
  type MatchRobotSnapshot,
  type MatchSnapshot,
} from '@/contracts';
import {
  buildMenuOrbitFrame,
  computeIncomingHitRelativeAngleRad,
} from '@/app/ArenaViewportController';
import {
  HeatReticleCanvas,
  RETICLE_ALERT_COLOR,
  RETICLE_BOX_ARC_GAP_PX,
  RETICLE_BOX_CORNER_RADIUS_PX,
  RETICLE_BOX_FILL_STYLE,
  RETICLE_BOX_HEIGHT_4_ROW,
  RETICLE_BOX_HEIGHT_5_ROW,
  RETICLE_BOX_RIGHT_OFFSET_X,
  RETICLE_BOX_STROKE_STYLE,
  RETICLE_HEAT_HOT_COLOR,
  RETICLE_HEAT_NORMAL_COLOR,
  RETICLE_HEAT_WARM_COLOR,
  RETICLE_LABEL_COLOR,
  RETICLE_LABEL_FONT,
  RETICLE_NUMERIC_FONT,
  RETICLE_OUTER_ARC_RX,
  RETICLE_OUTER_ARC_RY,
  RETICLE_RESERVE_COLOR,
  RETICLE_RESERVE_FONT,
  RETICLE_TEXT_SHADOW_BLUR,
  RETICLE_TEXT_SHADOW_COLOR,
  RETICLE_VALUE_COLOR,
  computeHeatRingState,
  computeReticleBoxLayout,
  computeReticleConcaveLeftX,
  shouldShowReticleFireLock,
} from '../HeatReticleCanvas';
import {
  MinimapOverlay,
  OFFICIAL_MINIMAP_RIGHT_PX,
  OFFICIAL_MINIMAP_WIDTH,
} from '../MinimapOverlay';
import { HudConsole } from '@/ui/arena/HudConsole';
import { OfficialMouseInputStrip } from '@/ui/arena/OfficialMouseInputStrip';
import { BigMapOverlay } from '../overlays/BigMapOverlay';
import { PowerRuneHudCluster } from '../overlays/PowerRuneHudCluster';
import { SupplyExchangeModals } from '../overlays/SupplyExchangeModals';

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
    sequence: 10,
    resetSequence: 1,
    arenaId: 'rmuc2027_7v7',
    stage: MatchStage.InProgress,
    phaseRemainingSeconds: 300,
    elapsedSeconds: 120,
    redGold: 800,
    blueGold: 700,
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
    totalRounds: 1,
    robots: [makeRobot()],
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
    muzzleSpeedMps: 24.0,
    ...overrides,
  };
}

type PathOp =
  | { kind: 'moveTo'; x: number; y: number }
  | { kind: 'lineTo'; x: number; y: number }
  | { kind: 'arcTo'; x1: number; y1: number; x2: number; y2: number; r: number }
  | {
      kind: 'ellipse';
      x: number;
      y: number;
      rx: number;
      ry: number;
      startAngle: number;
      endAngle: number;
    }
  | { kind: 'closePath' };

interface RecordedFillStroke {
  op: 'fill' | 'stroke';
  style: string;
  lineWidth: number;
  path: PathOp[];
}

interface RecordedText {
  text: string;
  x: number;
  y: number;
  font: string;
  fillStyle: string;
  shadowColor: string;
  shadowBlur: number;
  shadowOffsetX: number;
  shadowOffsetY: number;
}

function createRecordingCanvasContext() {
  let currentPath: PathOp[] = [];
  const draws: RecordedFillStroke[] = [];
  const texts: RecordedText[] = [];
  const roundRectSpy = vi.fn();

  const ctx = {
    font: '',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    shadowColor: 'transparent',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    textAlign: 'left',
    textBaseline: 'alphabetic',
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    roundRect: roundRectSpy,
    measureText: vi.fn(() => ({ width: 64 })),
    beginPath: vi.fn(() => {
      currentPath = [];
    }),
    moveTo: vi.fn((x: number, y: number) => {
      currentPath.push({ kind: 'moveTo', x, y });
    }),
    lineTo: vi.fn((x: number, y: number) => {
      currentPath.push({ kind: 'lineTo', x, y });
    }),
    arcTo: vi.fn((x1: number, y1: number, x2: number, y2: number, r: number) => {
      currentPath.push({ kind: 'arcTo', x1, y1, x2, y2, r });
    }),
    closePath: vi.fn(() => {
      currentPath.push({ kind: 'closePath' });
    }),
    arc: vi.fn(),
    ellipse: vi.fn(
      (
        x: number,
        y: number,
        rx: number,
        ry: number,
        _rotation: number,
        startAngle: number,
        endAngle: number,
      ) => {
        currentPath.push({ kind: 'ellipse', x, y, rx, ry, startAngle, endAngle });
      },
    ),
    fill: vi.fn(() => {
      draws.push({
        op: 'fill',
        style: String(ctx.fillStyle),
        lineWidth: ctx.lineWidth,
        path: [...currentPath],
      });
    }),
    stroke: vi.fn(() => {
      draws.push({
        op: 'stroke',
        style: String(ctx.strokeStyle),
        lineWidth: ctx.lineWidth,
        path: [...currentPath],
      });
    }),
    fillText: vi.fn((text: string, x: number, y: number) => {
      texts.push({
        text,
        x,
        y,
        font: ctx.font,
        fillStyle: String(ctx.fillStyle),
        shadowColor: ctx.shadowColor,
        shadowBlur: ctx.shadowBlur,
        shadowOffsetX: ctx.shadowOffsetX,
        shadowOffsetY: ctx.shadowOffsetY,
      });
    }),
  };

  return { ctx, draws, texts, roundRectSpy };
}

let mountedContainer: HTMLDivElement | null = null;
let mountedRoot: Root | null = null;

function mountElement(node: React.ReactElement) {
  mountedContainer = document.createElement('div');
  document.body.appendChild(mountedContainer);
  mountedRoot = createRoot(mountedContainer);
  act(() => {
    mountedRoot!.render(node);
  });
  return mountedContainer;
}

afterEach(() => {
  if (mountedRoot) {
    act(() => {
      mountedRoot!.unmount();
    });
    mountedRoot = null;
  }
  if (mountedContainer) {
    mountedContainer.remove();
    mountedContainer = null;
  }
  vi.restoreAllMocks();
});

it('refreshes large rune ring scores, group highlights and team colors during continuous fire', () => {
  const render = (rings: number[], groups: number, blanking = false, blue = false) => {
    const team = blue ? 'blue' : 'red';
    const snapshot = makeSnapshot();
    snapshot.rune = { ...snapshot.rune, isLarge: true, redStage: 1, blueStage: 1 };
    return (
      <PowerRuneHudCluster
        snapshot={snapshot} robot={makeRobot({ team, robotId: blue ? 103 : 3 })}
        viewerTeam={team} hudScale={1} externalHoldProgress={0}
        largeRuneDetails={{ rings, groups, blanking, minimumRing: blue ? 4 : 1 }}
      />
    );
  };
  const pane = mountElement(render([], 0));
  const table = pane.querySelector('[data-large-rune-table]')!;
  const stroke = () => table.querySelector('svg path')?.getAttribute('stroke');
  const initialColor = stroke();
  act(() => mountedRoot!.render(render([9, 0], 0)));
  expect(table.textContent).toContain('+9');
  act(() => mountedRoot!.render(render([9, 7], 0)));
  expect(table.textContent).toContain('8.0');
  expect(table.textContent).toContain('+7');
  act(() => mountedRoot!.render(render([9, 7], 1, true)));
  const blanked = table.innerHTML;
  act(() => mountedRoot!.render(render([9, 7], 1)));
  expect(table.innerHTML).not.toBe(blanked);
  act(() => mountedRoot!.render(render([9, 7], 1, false, true)));
  expect(stroke()).not.toBe(initialColor);
  expect(table.textContent).toContain('不可命中环数1 2 3');
});

it('refreshes the FPV log, chassis status and signal lights when their displayed values change', () => {
  const render = (video: boolean, inCombat: boolean, message: string) => (
    <BottomLeftStatusPanel
      snapshot={makeSnapshot()} robot={makeRobot()}
      moduleLinks={{ video }} outOfCombatSeconds={inCombat ? 5 : 0}
      notices={[{ id: 1, timestamp24h: '06:40', tone: 'info', message }]}
    />
  );
  const pane = mountElement(render(true, false, '补给'));
  const link = () => pane.querySelector('[data-module-item="video"]')?.getAttribute('data-module-online');
  expect(link()).toBe('true');
  expect(pane.querySelector('[data-combat-crossed-swords]')).toBeNull();
  expect(pane.querySelector('[data-sys-ticker]')?.textContent).toContain('补给');
  act(() => mountedRoot!.render(render(false, true, '战斗')));
  expect(link()).toBe('false');
  expect(pane.querySelector('[data-combat-crossed-swords]')).not.toBeNull();
  expect(pane.querySelector('[data-sys-ticker]')?.textContent).toContain('战斗');
});

describe('FPV Right-Flank Reticle Telemetry Box Parity (HeatReticleCanvas)', () => {
  it('limits heat ticks to the reticle, repaints changed telemetry and restores a full frame on resize', () => {
    const { ctx, texts } = createRecordingCanvasContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never);
    const listen = vi.spyOn(window, 'addEventListener');
    const render = (heat: number, ammo = 99, reserve = 0) => (
      <HeatReticleCanvas
        visible robot={makeRobot({ currentHeat: heat, heatLimit: 100, ammoRemaining: ammo, ammoReserve: reserve })}
        muzzleSpeedMps={24}
      />
    );
    const canvas = mountElement(render(0)).querySelector('canvas')!;
    const clear = vi.mocked(ctx.clearRect);
    expect(clear).toHaveBeenCalledWith(0, 0, canvas.width, canvas.height);
    const resizeListeners = () => listen.mock.calls.filter(([event]) => String(event) === 'resize').length;
    const initialListeners = resizeListeners();
    const layout = vi.spyOn(canvas, 'clientWidth', 'get');
    clear.mockClear();
    texts.length = 0;
    for (const heat of [10, 9, 8, 60, 85, 0]) act(() => mountedRoot!.render(render(heat)));
    expect(clear).toHaveBeenCalledTimes(6);
    expect(ctx.clip).toHaveBeenCalledTimes(6);
    for (const [x, y, width, height] of clear.mock.calls) {
      expect([x, y, width, height].every(Number.isInteger)).toBe(true);
      expect(width).toBeLessThan(canvas.width / 4);
      expect(height).toBeLessThan(canvas.height / 3);
    }
    expect(texts).toHaveLength(0);
    expect(layout).not.toHaveBeenCalled();
    expect(resizeListeners()).toBe(initialListeners);

    for (const [ammo, reserve] of [[98, 0], [98, 12], [97, 0]]) {
      clear.mockClear();
      texts.length = 0;
      act(() => mountedRoot!.render(render(20, ammo, reserve)));
      expect(clear).toHaveBeenCalledTimes(2);
      expect(texts.map((row) => row.text)).toContain(String(ammo));
      expect(texts.at(-1)?.text).toBe(reserve ? '+' + reserve : String(ammo));
    }
    texts.length = 0;
    layout.mockReturnValue(1201);
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(layout).toHaveBeenCalled();
    expect(canvas.width).toBe(Math.round(1201 * Math.min(window.devicePixelRatio || 1, 2)));
    expect(clear).toHaveBeenLastCalledWith(0, 0, canvas.width, canvas.height);
    expect(texts.at(-1)?.text).toBe('97');
    expect(vi.mocked(ctx.save).mock.calls.length).toBe(vi.mocked(ctx.restore).mock.calls.length);
  });

  it.each([1, 101])('repaints at 16.5001 even when the displayed text remains 16.5 for hero %i', (robotId) => {
    const recorder = createRecordingCanvasContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(recorder.ctx as never);
    const hero = makeRobot({ robotId });
    const render = (muzzleSpeedMps: number, robot = hero) =>
      <HeatReticleCanvas robot={robot} muzzleSpeedMps={muzzleSpeedMps} visible showOuterArcs />;
    mountElement(render(16.5));
    expect(recorder.texts[1]).toMatchObject({ text: '16.5', fillStyle: RETICLE_VALUE_COLOR });
    for (const [speed, unit, color] of [
      [16.5001, hero, RETICLE_ALERT_COLOR],
      [16.5, hero, RETICLE_VALUE_COLOR],
      [17, hero, RETICLE_ALERT_COLOR],
      [17, makeRobot(), RETICLE_VALUE_COLOR],
      [17, makeRobot({ launcherCaliberMm: 42 }), RETICLE_ALERT_COLOR],
      [25, makeRobot(), RETICLE_VALUE_COLOR],
      [25.0001, makeRobot(), RETICLE_ALERT_COLOR],
    ] as const) {
      recorder.texts.length = 0;
      act(() => mountedRoot!.render(render(speed, unit)));
      expect(recorder.texts[1]).toMatchObject({ text: speed.toFixed(1), fillStyle: color });
    }
  });

  it('computes exact concave left edge strictly outside outer ellipse and symmetric 4-row vs 5-row layouts', () => {
    const cx = 960;
    const cy = 540;

    // 4-row layout (no reserve ammo): compact 128px height, symmetric around cy
    const layout4 = computeReticleBoxLayout(cx, cy, false);
    expect(layout4.boxH).toBe(RETICLE_BOX_HEIGHT_4_ROW);
    expect(layout4.boxH).toBe(128);
    expect(layout4.topY).toBe(cy - 64);
    expect(layout4.bottomY).toBe(cy + 64);
    expect(layout4.rightX).toBe(cx + RETICLE_BOX_RIGHT_OFFSET_X);
    expect(layout4.rightX).toBe(cx + 483);
    expect(layout4.cornerRadius).toBe(RETICLE_BOX_CORNER_RADIUS_PX);
    expect(layout4.rows).toEqual({
      speedLabelY: cy - 41,
      speedValueY: cy - 15,
      ammoLabelY: cy + 13,
      ammoValueY: cy + 39,
      reserveValueY: null,
    });

    // 5-row layout (reserve +N active): official 146px height, exact 2026 5-row Y coordinates
    const layout5 = computeReticleBoxLayout(cx, cy, true);
    expect(layout5.boxH).toBe(RETICLE_BOX_HEIGHT_5_ROW);
    expect(layout5.boxH).toBe(146);
    expect(layout5.topY).toBe(cy - 73);
    expect(layout5.bottomY).toBe(cy + 73);
    expect(layout5.rightX).toBe(cx + 483);
    expect(layout5.rows).toEqual({
      speedLabelY: cy - 55,
      speedValueY: cy - 27.5,
      ammoLabelY: cy - 1,
      ammoValueY: cy + 26.5,
      reserveValueY: cy + 54.5,
    });

    // Concave left edge strictly outside outer ellipse (rx ≈ 392.6, ry = 399) by +1.5px everywhere
    for (let dy = -73; dy <= 73; dy += 7) {
      const y = cy + dy;
      const outerArcX = cx + RETICLE_OUTER_ARC_RX * Math.sqrt(1 - (dy / RETICLE_OUTER_ARC_RY) ** 2);
      const boxLeftX = computeReticleConcaveLeftX(cx, cy, y);
      expect(boxLeftX - outerArcX).toBeCloseTo(RETICLE_BOX_ARC_GAP_PX, 6);
      expect(boxLeftX).toBeGreaterThan(outerArcX);
    }
    // Strictly concave: apex at cy is furthest right, top & bottom corners curve left symmetrically
    expect(layout5.leftCenterX).toBeGreaterThan(layout5.leftTopX);
    expect(layout5.leftTopX).toBeCloseTo(layout5.leftBottomX, 6);
    // Horizontal text center sits centered between concave apex and right edge
    expect(layout4.textCenterX).toBeCloseTo((layout4.leftCenterX + layout4.rightX) * 0.5, 6);
  });

  it('draws concave arc-hugged fill, top/right/bottom-only stroke, clean hairline termination, and centered 4-row typography', () => {
    const recorder = createRecordingCanvasContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(recorder.ctx as never);
    Object.defineProperty(window, 'innerWidth', { value: 1920, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 1080, configurable: true });

    mountElement(
      React.createElement(HeatReticleCanvas, {
        robot: makeRobot({ ammoRemaining: 42, ammoReserve: 0 }),
        muzzleSpeedMps: 24.6,
        visible: true,
        showOuterArcs: true,
      }),
    );

    const cx = 960;
    const cy = 540;
    const expectedLayout = computeReticleBoxLayout(cx, cy, false);

    // Must never fall back to a flat roundRect box
    expect(recorder.roundRectSpy).not.toHaveBeenCalled();

    // Horizontal centerline must terminate cleanly at cx + radiusX (never poking inside right box)
    const hairlineStroke = recorder.draws.find(
      (d) => d.op === 'stroke' && d.style === 'rgba(208, 220, 232, 0.24)',
    );
    expect(hairlineStroke).toBeDefined();
    const rightHairlineEnd = hairlineStroke!.path.find(
      (p): p is { kind: 'lineTo'; x: number; y: number } =>
        p.kind === 'lineTo' && p.x > cx && Math.abs(p.y - cy) < 1e-6,
    );
    expect(rightHairlineEnd).toBeDefined();
    expect(rightHairlineEnd!.x).toBeCloseTo(cx + RETICLE_OUTER_ARC_RX, 4);
    expect(rightHairlineEnd!.x).toBeLessThan(expectedLayout.leftCenterX);

    // Subtle official translucent fill with concave left edge tracing outside outer ellipse
    const boxFill = recorder.draws.find(
      (d) => d.op === 'fill' && d.style === RETICLE_BOX_FILL_STYLE,
    );
    expect(boxFill).toBeDefined();
    expect(boxFill!.path[boxFill!.path.length - 1]).toEqual({ kind: 'closePath' });
    const arcPoints = boxFill!.path.filter(
      (p): p is { kind: 'moveTo' | 'lineTo'; x: number; y: number } =>
        (p.kind === 'moveTo' || p.kind === 'lineTo') && p.x < cx + 410,
    );
    expect(arcPoints.length).toBeGreaterThanOrEqual(25);
    for (const pt of arcPoints) {
      const outerArcX =
        cx + RETICLE_OUTER_ARC_RX * Math.sqrt(1 - ((pt.y - cy) / RETICLE_OUTER_ARC_RY) ** 2);
      expect(pt.x).toBeGreaterThan(outerArcX + 1.0);
      expect(pt.x).toBeCloseTo(outerArcX + RETICLE_BOX_ARC_GAP_PX, 4);
    }

    // Soft official grey border on ONLY top, right rounded corners (4px), and bottom (NO straight left border!)
    const boxStroke = recorder.draws.find(
      (d) => d.op === 'stroke' && d.style === RETICLE_BOX_STROKE_STYLE,
    );
    expect(boxStroke).toBeDefined();
    expect(boxStroke!.path.some((p) => p.kind === 'closePath')).toBe(false);
    expect(boxStroke!.path[0]).toEqual({
      kind: 'moveTo',
      x: expectedLayout.leftTopX,
      y: expectedLayout.topY,
    });
    const roundedCorners = boxStroke!.path.filter(
      (p): p is { kind: 'arcTo'; x1: number; y1: number; x2: number; y2: number; r: number } =>
        p.kind === 'arcTo',
    );
    expect(roundedCorners).toHaveLength(2);
    expect(roundedCorners[0].r).toBe(4);
    expect(roundedCorners[1].r).toBe(4);
    expect(boxStroke!.path[boxStroke!.path.length - 1]).toEqual({
      kind: 'lineTo',
      x: expectedLayout.leftBottomX,
      y: expectedLayout.bottomY,
    });

    // Centered 4-row text with clean official typography & minimal shadow
    expect(recorder.texts.map((t) => t.text)).toEqual([
      '射击初速度',
      '24.6',
      '允许发弹量',
      '42',
    ]);
    const [speedLabel, speedVal, ammoLabel, ammoVal] = recorder.texts;
    expect(speedLabel.y).toBe(cy - 41);
    expect(speedVal.y).toBe(cy - 15);
    expect(ammoLabel.y).toBe(cy + 13);
    expect(ammoVal.y).toBe(cy + 39);
    for (const row of recorder.texts) {
      expect(row.x).toBeCloseTo(expectedLayout.textCenterX, 4);
      expect(row.shadowColor).toBe(RETICLE_TEXT_SHADOW_COLOR);
      expect(row.shadowBlur).toBe(RETICLE_TEXT_SHADOW_BLUR);
      expect(row.shadowOffsetY).toBe(1);
    }
    expect(speedLabel.font).toBe(RETICLE_LABEL_FONT);
    expect(speedLabel.fillStyle).toBe(RETICLE_LABEL_COLOR);
    expect(ammoLabel.font).toBe(RETICLE_LABEL_FONT);
    expect(ammoLabel.fillStyle).toBe(RETICLE_LABEL_COLOR);
    expect(speedVal.font).toBe(RETICLE_NUMERIC_FONT);
    expect(speedVal.fillStyle).toBe(RETICLE_VALUE_COLOR);
    expect(ammoVal.font).toBe(RETICLE_NUMERIC_FONT);
    expect(ammoVal.fillStyle).toBe(RETICLE_VALUE_COLOR);
  });

  it('draws official 5-row box (boxH = 146) with green #00EE8B +N reserve and red #FF5252 alerts', () => {
    const recorder = createRecordingCanvasContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(recorder.ctx as never);
    Object.defineProperty(window, 'innerWidth', { value: 1920, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 1080, configurable: true });

    mountElement(
      React.createElement(HeatReticleCanvas, {
        robot: makeRobot({ ammoRemaining: 0, ammoReserve: 150 }),
        muzzleSpeedMps: 31.2,
        visible: true,
        showOuterArcs: true,
      }),
    );

    const cx = 960;
    const cy = 540;
    const expectedLayout = computeReticleBoxLayout(cx, cy, true);

    const boxStroke = recorder.draws.find(
      (d) => d.op === 'stroke' && d.style === RETICLE_BOX_STROKE_STYLE,
    );
    expect(boxStroke).toBeDefined();
    expect(boxStroke!.path[0]).toEqual({
      kind: 'moveTo',
      x: expectedLayout.leftTopX,
      y: cy - 73,
    });
    expect(boxStroke!.path[boxStroke!.path.length - 1]).toEqual({
      kind: 'lineTo',
      x: expectedLayout.leftBottomX,
      y: cy + 73,
    });

    expect(recorder.texts.map((t) => t.text)).toEqual([
      '射击初速度',
      '31.2',
      '允许发弹量',
      '0',
      '+150',
    ]);
    expect(recorder.texts.map((t) => t.y)).toEqual([
      cy - 55,
      cy - 27.5,
      cy - 1,
      cy + 26.5,
      cy + 54.5,
    ]);
    expect(recorder.texts[1].fillStyle).toBe(RETICLE_ALERT_COLOR);
    expect(recorder.texts[3].fillStyle).toBe(RETICLE_ALERT_COLOR);
    expect(recorder.texts[4].font).toBe(RETICLE_RESERVE_FONT);
    expect(recorder.texts[4].fillStyle).toBe(RETICLE_RESERVE_COLOR);
  });
});

describe('Bottom-Right Minimap & Stacked Console / Input Strip Flush Alignment', () => {
  it('sets OFFICIAL_MINIMAP_RIGHT_PX to 18 and aligns all three 400px modules flush at right: 18 * scale', () => {
    expect(OFFICIAL_MINIMAP_RIGHT_PX).toBe(18);
    expect(OFFICIAL_MINIMAP_WIDTH).toBe(400);

    const snap = makeSnapshot();

    // 1920x1080 (scale = 1) with stacked HudConsole + MinimapOverlay + OfficialMouseInputStrip
    const html1080 = renderToStaticMarkup(
      React.createElement(MinimapOverlay, {
        snapshot: snap,
        viewerTeam: 'red',
        minimapVisibility: 1,
        robots: [],
        hudScale: 1,
        rightDockSlot: React.createElement(HudConsole, { defaultTab: 'referee' }),
        bottomDockSlot: React.createElement(OfficialMouseInputStrip, { width: OFFICIAL_MINIMAP_WIDTH }),
      }),
    );

    const dockMatch1080 = html1080.match(/<div[^>]*data-official-minimap-dock[^>]*>/);
    expect(dockMatch1080?.[0]).toBeTruthy();
    expect(dockMatch1080![0]).toContain('right:18px');
    expect(dockMatch1080![0]).not.toContain('right:61px');
    expect(dockMatch1080![0]).toContain('transform-origin:bottom right');

    // All three stacked right-rail modules share the same 400px width & items-end container
    expect(html1080).toContain('items-end');
    expect(html1080).toContain('w-[400px]');
    expect(html1080).toContain('data-hud-console');
    expect(html1080).toMatch(/style="width:400px"[^>]*data-official-minimap-frameless/);
    expect(html1080).toMatch(/style="width:400px;height:50px"[^>]*data-official-mouse-strip/);

    // 1280x720 (scale = 1280 / 1920) scales right margin cleanly to Math.round(18 * scale) = 12px
    const scale720 = 1280 / 1920;
    const html720 = renderToStaticMarkup(
      React.createElement(MinimapOverlay, {
        snapshot: snap,
        viewerTeam: 'red',
        minimapVisibility: 1,
        robots: [],
        hudScale: scale720,
        showMouseStrip: true,
      }),
    );
    const dockMatch720 = html720.match(/<div[^>]*data-official-minimap-dock[^>]*>/);
    expect(dockMatch720?.[0]).toContain(`right:${Math.round(18 * scale720)}px`);
    expect(html720).toMatch(/style="width:400px;height:50px"[^>]*data-official-mouse-strip/);
  });
});

describe('Wave 6C Sweep A — Hit Direction Azimuth, Outpost 1000 HP Seed, BigMap & Supply Button Parity', () => {
  it('computes true incoming hit relative azimuth in OfficialHitFeedbackOverlay convention (0=front, +pi/2=right, pi=back, -pi/2=left)', () => {
    const selfPos = { x: 2, y: 3, z: 0.2 };
    // Facing +X (yaw = 0): +X is front (0), -Y is right (+pi/2), +Y is left (-pi/2), -X is back (pi)
    expect(
      computeIncomingHitRelativeAngleRad({
        selfPosition: selfPos,
        selfGimbalWorldYawRad: 0,
        attackerPosition: { x: 10, y: 3, z: 0.2 },
      }),
    ).toBeCloseTo(0, 5);
    expect(
      computeIncomingHitRelativeAngleRad({
        selfPosition: selfPos,
        selfGimbalWorldYawRad: 0,
        attackerPosition: { x: 2, y: -5, z: 0.2 },
      }),
    ).toBeCloseTo(Math.PI * 0.5, 5);
    expect(
      computeIncomingHitRelativeAngleRad({
        selfPosition: selfPos,
        selfGimbalWorldYawRad: 0,
        attackerPosition: { x: 2, y: 11, z: 0.2 },
      }),
    ).toBeCloseTo(-Math.PI * 0.5, 5);
    expect(
      Math.abs(
        computeIncomingHitRelativeAngleRad({
          selfPosition: selfPos,
          selfGimbalWorldYawRad: 0,
          attackerPosition: { x: -6, y: 3, z: 0.2 },
        }),
      ),
    ).toBeCloseTo(Math.PI, 5);

    // Facing +Y (yaw = +pi/2): attacker at +X is directly to our right (+pi/2)
    expect(
      computeIncomingHitRelativeAngleRad({
        selfPosition: selfPos,
        selfGimbalWorldYawRad: Math.PI * 0.5,
        attackerPosition: { x: 8, y: 3, z: 0.2 },
      }),
    ).toBeCloseTo(Math.PI * 0.5, 5);

    // Fallback to hitWorldPosition when attackerPosition is unavailable
    expect(
      computeIncomingHitRelativeAngleRad({
        selfPosition: selfPos,
        selfGimbalWorldYawRad: 0,
        attackerPosition: null,
        hitWorldPosition: { x: 2, y: 3.3, z: 0.2 },
      }),
    ).toBeCloseTo(-Math.PI * 0.5, 5);
  });

  it('seeds menu-orbit outpost HP to 1000 matching 2027 rules', () => {
    const orbitFrame = buildMenuOrbitFrame('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 1.5, 1000, DEFAULT_RENDER_QUALITY);
    expect(orbitFrame.props.redOutpostHp).toBe(1000);
    expect(orbitFrame.props.blueOutpostHp).toBe(1000);
  });

  it('removes dimensions fluff, duplicate 3v3 ControlZoneStrip, and unused tactical-move legend from BigMapOverlay', () => {
    const snap3v3 = makeSnapshot({ arenaId: 'rmul2027_3v3' });
    const htmlNoTactical = renderToStaticMarkup(
      React.createElement(BigMapOverlay, {
        snapshot: snap3v3,
        viewerTeam: 'red',
        minimapVisibility: 2,
        robots: [],
      }),
    );
    expect(htmlNoTactical).not.toContain('12m × 8m');
    expect(htmlNoTactical).not.toContain('data-control-zone-strip');
    expect(htmlNoTactical).not.toContain('data-bigmap-zone');
    expect(htmlNoTactical).toContain('左键标点');
    expect(htmlNoTactical).not.toContain('战术路径');

    const htmlWithTactical = renderToStaticMarkup(
      React.createElement(BigMapOverlay, {
        snapshot: snap3v3,
        viewerTeam: 'red',
        minimapVisibility: 2,
        robots: [],
        onTacticalMove: () => {},
      }),
    );
    expect(htmlWithTactical).toContain('右键 / Shift+左键 战术路径');
  });

  it('renders SupplyExchangeModals confirm button with rounded-[4px] and no chamfer clipPath', () => {
    const snap = makeSnapshot();
    const html = renderToStaticMarkup(
      React.createElement(SupplyExchangeModals, {
        snapshot: snap,
        robot: snap.robots[0],
        viewerTeam: 'red',
        activeModal: 'ammo',
      }),
    );
    const confirmMatch = html.match(/<button[^>]*>确定<\/button>/);
    expect(confirmMatch?.[0]).toBeTruthy();
    expect(confirmMatch![0]).toContain('rounded-[4px]');
    expect(confirmMatch![0]).not.toContain('clip-path');
  });

  it('renders 3V3 MinimapOverlay as a clean static map with zero dynamic 3-zone capture overlays', () => {
    const fillRectStyles: string[] = [];
    const strokeRectStyles: string[] = [];
    const recorder = createRecordingCanvasContext();
    recorder.ctx.fillRect = vi.fn(() => {
      fillRectStyles.push(String(recorder.ctx.fillStyle));
    });
    recorder.ctx.strokeRect = vi.fn(() => {
      strokeRectStyles.push(String(recorder.ctx.strokeStyle));
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(recorder.ctx as never);

    const snap3v3 = makeSnapshot({
      arenaId: 'rmul2027_3v3',
      controlZones: [
        { id: 0, owner: 'red', redActive: true, blueActive: false, redCaptureProgressSeconds: 5, blueCaptureProgressSeconds: 0 },
        { id: 1, owner: 'blue', redActive: false, blueActive: true, redCaptureProgressSeconds: 0, blueCaptureProgressSeconds: 5 },
        { id: 2, owner: 'none', redActive: true, blueActive: true, redCaptureProgressSeconds: 3.2, blueCaptureProgressSeconds: 0 },
      ],
    });

    const map = mountElement(
      React.createElement(MinimapOverlay, {
        snapshot: snap3v3,
        viewerTeam: 'red',
        minimapVisibility: 2,
        robots: [
          { robotId: 3, team: 'red', x: 2, y: 0, yawRad: 0, isAlive: true, isLocalPlayer: true },
          { robotId: 103, team: 'blue', x: -2, y: 0, yawRad: Math.PI, isAlive: true },
        ],
        pings: [{ id: 1, x: 0, y: 0, team: 'red', createdAtMs: Date.now(), ttlMs: 3200 }],
      }),
    );

    // Only canvas backdrop + static fallback floor fillRect (NO 3V3 capture-zone overlay rects or progress bars)
    expect(fillRectStyles).toEqual(['rgba(13,19,26,0.84)', '#0D131A']);
    // Only the outer map frame strokeRect (NO red/blue/amber zone border strokeRects)
    expect(strokeRectStyles).toEqual(['rgba(130,150,174,0.34)']);
    expect(map.querySelectorAll('[data-minimap-ping] circle')).toHaveLength(2);
    const markers = Array.from(map.querySelectorAll('[data-minimap-robot]'));
    expect(markers.map(marker => marker.textContent)).toEqual(['3', '3']);
    expect(markers.at(-1)?.getAttribute('data-minimap-robot')).toBe('3');
  });

  it('draws a single dash (-) for 射击初速度 on HeatReticleCanvas when unfired or reset (muzzleSpeedMps <= 0)', () => {
    const recorder = createRecordingCanvasContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(recorder.ctx as never);
    Object.defineProperty(window, 'innerWidth', { value: 1920, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 1080, configurable: true });

    mountElement(
      React.createElement(HeatReticleCanvas, {
        robot: makeRobot({ ammoRemaining: 50, ammoReserve: 0 }),
        muzzleSpeedMps: 0,
        visible: true,
        showOuterArcs: true,
      }),
    );

    expect(recorder.texts.map((t) => t.text)).toEqual([
      '射击初速度',
      '-',
      '允许发弹量',
      '50',
    ]);
    expect(recorder.texts[1].fillStyle).toBe(RETICLE_VALUE_COLOR);
  });

  it('implements official Crosshair.UpdateSingleShooter overheat arc sweep, strict Q1/Q0 color thresholds, and Q1 > Q0-only 热量超限 banner', () => {
    // 1. Unit check exact boundary thresholds: > 0.75 red, > 0.50 & <= 0.75 yellow, <= 0.50 mint-white
    expect(computeHeatRingState(125, 100)).toEqual({
      sweepRatio: 1,
      tier: 'red',
      color: RETICLE_HEAT_HOT_COLOR,
      isHeatExceeded: true,
    });
    expect(computeHeatRingState(100, 100)).toEqual({
      sweepRatio: 1,
      tier: 'red',
      color: RETICLE_HEAT_HOT_COLOR,
      isHeatExceeded: false,
    });
    expect(computeHeatRingState(76, 100)).toEqual({
      sweepRatio: 0.76,
      tier: 'red',
      color: RETICLE_HEAT_HOT_COLOR,
      isHeatExceeded: false,
    });
    expect(computeHeatRingState(75, 100)).toEqual({
      sweepRatio: 0.75,
      tier: 'yellow',
      color: RETICLE_HEAT_WARM_COLOR,
      isHeatExceeded: false,
    });
    expect(computeHeatRingState(51, 100)).toEqual({
      sweepRatio: 0.51,
      tier: 'yellow',
      color: RETICLE_HEAT_WARM_COLOR,
      isHeatExceeded: false,
    });
    expect(computeHeatRingState(50, 100)).toEqual({
      sweepRatio: 0.5,
      tier: 'normal',
      color: RETICLE_HEAT_NORMAL_COLOR,
      isHeatExceeded: false,
    });
    expect(computeHeatRingState(0, 100)).toEqual({
      sweepRatio: 0,
      tier: 'normal',
      color: RETICLE_HEAT_NORMAL_COLOR,
      isHeatExceeded: false,
    });

    // 2. Canvas render parity across overheat & cooldown while referee isHeatLocked remains true
    const renderHeatSample = (overrides: Partial<MatchRobotSnapshot>) => {
      if (mountedRoot) {
        act(() => {
          mountedRoot!.unmount();
        });
        mountedRoot = null;
      }
      if (mountedContainer) {
        mountedContainer.remove();
        mountedContainer = null;
      }
      const recorder = createRecordingCanvasContext();
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(recorder.ctx as never);
      vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
      Object.defineProperty(window, 'innerWidth', { value: 1920, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: 1080, configurable: true });

      mountElement(
        React.createElement(HeatReticleCanvas, {
          robot: makeRobot(overrides),
          muzzleSpeedMps: 24,
          visible: true,
          showOuterArcs: false,
        }),
      );

      const coreHeatArc = recorder.draws.find(
        (d) =>
          d.op === 'stroke' &&
          d.lineWidth === 8 &&
          d.path.some((p) => p.kind === 'ellipse' && p.rx === 76 && p.ry === 76),
      );
      const ellipseOp = coreHeatArc?.path.find(
        (p): p is Extract<PathOp, { kind: 'ellipse' }> => p.kind === 'ellipse',
      );
      const sweepRatio = ellipseOp
        ? (ellipseOp.endAngle - ellipseOp.startAngle) / (Math.PI * 2)
        : 0;
      return {
        color: coreHeatArc?.style ?? null,
        sweepRatio,
        texts: recorder.texts.map((t) => t.text),
      };
    };

    // Q1 > Q0 (120 / 100, isHeatLocked=true): full 100% red arc + center 热量超限 banner
    const exceeded = renderHeatSample({ currentHeat: 120, heatLimit: 100, isHeatLocked: true });
    expect(exceeded.sweepRatio).toBeCloseTo(1.0, 5);
    expect(exceeded.color).toBe(RETICLE_HEAT_HOT_COLOR);
    expect(exceeded.texts).toContain('热量超限');

    // Q1 === Q0 (100 / 100, isHeatLocked=true): full 100% red arc, 热量超限 immediately HIDDEN
    const atLimit = renderHeatSample({ currentHeat: 100, heatLimit: 100, isHeatLocked: true });
    expect(atLimit.sweepRatio).toBeCloseTo(1.0, 5);
    expect(atLimit.color).toBe(RETICLE_HEAT_HOT_COLOR);
    expect(atLimit.texts).not.toContain('热量超限');

    // Cooldown Q1 = 80 / 100 while STILL isHeatLocked=true: smoothly shrinks to 0.80 (red), NO 热量超限
    const coolRed = renderHeatSample({ currentHeat: 80, heatLimit: 100, isHeatLocked: true });
    expect(coolRed.sweepRatio).toBeCloseTo(0.8, 5);
    expect(coolRed.color).toBe(RETICLE_HEAT_HOT_COLOR);
    expect(coolRed.texts).not.toContain('热量超限');

    // Cooldown Q1 = 65 / 100 while STILL isHeatLocked=true: smoothly shrinks to 0.65 (yellow), NO 热量超限
    const coolYellow = renderHeatSample({ currentHeat: 65, heatLimit: 100, isHeatLocked: true });
    expect(coolYellow.sweepRatio).toBeCloseTo(0.65, 5);
    expect(coolYellow.color).toBe(RETICLE_HEAT_WARM_COLOR);
    expect(coolYellow.texts).not.toContain('热量超限');

    // Cooldown Q1 = 35 / 100 while STILL isHeatLocked=true: smoothly shrinks to 0.35 (mint-white), NO 热量超限
    const coolNormal = renderHeatSample({ currentHeat: 35, heatLimit: 100, isHeatLocked: true });
    expect(coolNormal.sweepRatio).toBeCloseTo(0.35, 5);
    expect(coolNormal.color).toBe(RETICLE_HEAT_NORMAL_COLOR);
    expect(coolNormal.texts).not.toContain('热量超限');

    // Cooldown Q1 = 0 / 100: zero progress arc drawn, NO 热量超限
    const coolZero = renderHeatSample({ currentHeat: 0, heatLimit: 100, isHeatLocked: true });
    expect(coolZero.color).toBeNull();
    expect(coolZero.sweepRatio).toBe(0);
    expect(coolZero.texts).not.toContain('热量超限');

    // Fire-lock / permanent lock (fireLockRemainingSeconds > 0) stays intact once Q1 <= Q0
    const fireLocked = renderHeatSample({
      currentHeat: 40,
      heatLimit: 100,
      isHeatLocked: true,
      fireLockRemainingSeconds: 18,
    });
    expect(fireLocked.sweepRatio).toBeCloseTo(0.4, 5);
    expect(fireLocked.color).toBe(RETICLE_HEAT_NORMAL_COLOR);
    expect(fireLocked.texts).toContain('已超限，锁定 18s');
    expect(fireLocked.texts).not.toContain('热量超限');
  });

  it('suppresses fire-lock label (已超限，锁定 Xs) and outer r=90 lock arc for red-card ejected or dead robots', () => {
    expect(
      shouldShowReticleFireLock(makeRobot({ isAlive: true, isRedCardEjected: false, fireLockRemainingSeconds: 420 })),
    ).toBe(true);
    expect(
      shouldShowReticleFireLock(makeRobot({ isAlive: false, isRedCardEjected: true, fireLockRemainingSeconds: 420 })),
    ).toBe(false);
    expect(
      shouldShowReticleFireLock(makeRobot({ isAlive: true, isRedCardEjected: true, fireLockRemainingSeconds: 420 })),
    ).toBe(false);
    expect(
      shouldShowReticleFireLock(makeRobot({ isAlive: false, isRedCardEjected: false, fireLockRemainingSeconds: 25 })),
    ).toBe(false);

    const renderWithLockCheck = (overrides: Partial<MatchRobotSnapshot>) => {
      if (mountedRoot) {
        act(() => {
          mountedRoot!.unmount();
        });
        mountedRoot = null;
      }
      if (mountedContainer) {
        mountedContainer.remove();
        mountedContainer = null;
      }
      const recorder = createRecordingCanvasContext();
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(recorder.ctx as never);
      Object.defineProperty(window, 'innerWidth', { value: 1920, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: 1080, configurable: true });

      mountElement(
        React.createElement(HeatReticleCanvas, {
          robot: makeRobot(overrides),
          muzzleSpeedMps: 0,
          visible: true,
          showOuterArcs: false,
        }),
      );

      const hasFireLockArc = recorder.draws.some(
        (d) =>
          d.op === 'stroke' &&
          d.path.some((p) => p.kind === 'ellipse' && p.rx === 90 && p.ry === 90),
      );
      return {
        texts: recorder.texts.map((t) => t.text),
        hasFireLockArc,
      };
    };

    // Red-Card Ejected robot with fireLockRemainingSeconds = 420: NO 已超限，锁定 text or r=90 fire-lock arc
    const ejectedDead = renderWithLockCheck({
      hp: 0,
      isAlive: false,
      isRedCardEjected: true,
      fireLockRemainingSeconds: 420,
    });
    expect(ejectedDead.texts.some((t) => t.includes('已超限，锁定'))).toBe(false);
    expect(ejectedDead.hasFireLockArc).toBe(false);

    // Even if isAlive flag hasn't flipped yet while isRedCardEjected is true, suppress cleanly
    const ejectedFlagOnly = renderWithLockCheck({
      isAlive: true,
      isRedCardEjected: true,
      fireLockRemainingSeconds: 420,
    });
    expect(ejectedFlagOnly.texts.some((t) => t.includes('已超限，锁定'))).toBe(false);
    expect(ejectedFlagOnly.hasFireLockArc).toBe(false);

    // Dead robot (awaiting respawn) with stale fireLockRemainingSeconds > 0: suppress cleanly
    const deadRobot = renderWithLockCheck({
      hp: 0,
      isAlive: false,
      isRedCardEjected: false,
      fireLockRemainingSeconds: 30,
    });
    expect(deadRobot.texts.some((t) => t.includes('已超限，锁定'))).toBe(false);
    expect(deadRobot.hasFireLockArc).toBe(false);

    // Alive, non-ejected robot with active fire lock STILL renders 已超限，锁定 and r=90 arc
    const aliveLocked = renderWithLockCheck({
      isAlive: true,
      isRedCardEjected: false,
      fireLockRemainingSeconds: 18,
    });
    expect(aliveLocked.texts).toContain('已超限，锁定 18s');
    expect(aliveLocked.hasFireLockArc).toBe(true);
  });
});
