// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { patchUserPreferences } from '@/app/UserPreferencesStore';
import { SimMasterRuntime } from '@/app/SimMasterRuntime';
import { computeAutoAimProjection, DEG_TO_RAD } from '@/sim';
import { useAppStore } from '@/store';
import { TacticalNumberSlider } from '@/ui/common/TacticalNumberSlider';
import { HeatReticleCanvas } from '../HeatReticleCanvas';
import {
  AUTO_AIM_FOV_FRAME_STYLE,
  computeAutoAimFovFrameGeometry,
  drawAutoAimFovFrame,
  formatAutoAimFovFrameLabel,
  parseAutoAimFovInputValue,
} from '../utils/autoAimFovFrame';

beforeEach(() => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  return () => language.mockRestore();
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface MockCanvasLog {
  fillRects: Array<[number, number, number, number]>;
  strokeRects: Array<[number, number, number, number]>;
  fillTexts: Array<{ text: string; x: number; y: number }>;
  fillStyles: string[];
  strokeStyles: string[];
  lineWidths: number[];
}

function createMockCanvasContext(): { ctx: CanvasRenderingContext2D; log: MockCanvasLog } {
  const log: MockCanvasLog = {
    fillRects: [],
    strokeRects: [],
    fillTexts: [],
    fillStyles: [],
    strokeStyles: [],
    lineWidths: [],
  };
  let curFill = '';
  let curStroke = '';
  let curLineWidth = 1;

  const ctx = {
    set fillStyle(v: string) {
      curFill = v;
      log.fillStyles.push(v);
    },
    get fillStyle() {
      return curFill;
    },
    set strokeStyle(v: string) {
      curStroke = v;
      log.strokeStyles.push(v);
    },
    get strokeStyle() {
      return curStroke;
    },
    set lineWidth(v: number) {
      curLineWidth = v;
      log.lineWidths.push(v);
    },
    get lineWidth() {
      return curLineWidth;
    },
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    lineCap: 'butt',
    lineJoin: 'miter',
    shadowColor: '',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arcTo: vi.fn(),
    arc: vi.fn(),
    ellipse: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillRect: vi.fn((x: number, y: number, w: number, h: number) => {
      log.fillRects.push([x, y, w, h]);
    }),
    strokeRect: vi.fn((x: number, y: number, w: number, h: number) => {
      log.strokeRects.push([x, y, w, h]);
    }),
    fillText: vi.fn((text: string, x: number, y: number) => {
      log.fillTexts.push({ text, x, y });
    }),
    measureText: vi.fn((text: string) => ({ width: text.length * 8 })),
  } as unknown as CanvasRenderingContext2D;

  return { ctx, log };
}

function setInputNativeValue(input: HTMLInputElement, value: string): void {
  const proto = Object.getPrototypeOf(input) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) {
    setter.call(input, value);
  } else {
    input.value = value;
  }
}

describe('Native Auto-Aim FOV Reference Frame (AutoAimProjection.cs + MainWindow.AimPreview.cs)', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1920 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1080 });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    host.remove();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('computes exact 4:3 projection ratios, pixel bounds, clamping, and zh/en caption labels', () => {
    const geom = computeAutoAimFovFrameGeometry(1920, 1080, 45, 68);
    const proj = computeAutoAimProjection(45, 68, 1920 / 1080);

    const aimX = Math.tan(22.5 * DEG_TO_RAD);
    const aimY = 0.75 * aimX;
    const screenY = Math.tan(34 * DEG_TO_RAD);
    const screenX = screenY * (16 / 9);

    expect(geom.projection.widthRatio).toBeCloseTo(aimX / screenX, 6);
    expect(geom.projection.heightRatio).toBeCloseTo(aimY / screenY, 6);
    expect(geom.boxW).toBeCloseTo(1920 * proj.widthRatio, 4);
    expect(geom.boxH).toBeCloseTo(1080 * proj.heightRatio, 4);
    expect(geom.boxW / geom.boxH).toBeCloseTo(4 / 3, 4);
    expect(geom.boxX).toBeCloseTo((1920 - geom.boxW) * 0.5, 4);
    expect(geom.boxY).toBeCloseTo((1080 - geom.boxH) * 0.5, 4);
    expect(geom.captionTopY).toBeCloseTo(geom.boxY - 30, 4);
    expect(geom.widthPct).toBe(Math.round((aimX / screenX) * 100));
    expect(geom.heightPct).toBe(Math.round((aimY / screenY) * 100));

    expect(formatAutoAimFovFrameLabel(geom, false)).toBe(
      `自瞄视场角 45° · ${geom.widthPct}% × ${geom.heightPct}%`,
    );
    expect(formatAutoAimFovFrameLabel(geom, true)).toBe(
      `Auto-aim FOV 45° · ${geom.widthPct}% × ${geom.heightPct}%`,
    );

    const full = computeAutoAimFovFrameGeometry(1920, 1080, 120, 68);
    expect(full.boxW).toBeCloseTo(1920, 4);
    expect(full.boxH).toBeCloseTo(1080, 4);
    expect(full.widthPct).toBe(100);
    expect(full.heightPct).toBe(100);
    expect(full.captionTopY).toBe(6);

    expect(parseAutoAimFovInputValue('45,5')).toBe(45.5);
    expect(parseAutoAimFovInputValue('5')).toBe(10);
    expect(parseAutoAimFovInputValue('180')).toBe(120);
    expect(parseAutoAimFovInputValue('')).toBeNull();
  });

  it('draws exact native cyan fill, 1px border, 18px/3px corner brackets, and top caption pill without LOCK diamond', () => {
    const { ctx, log } = createMockCanvasContext();
    const geom = drawAutoAimFovFrame(ctx, {
      viewportWidth: 1280,
      viewportHeight: 720,
      autoAimFovDeg: 45,
      cameraVerticalFovDeg: 68,
      isEn: false,
    });

    expect(log.fillRects).toHaveLength(1);
    expect(log.fillRects[0][0]).toBeCloseTo(geom.boxX, 4);
    expect(log.fillRects[0][2]).toBeCloseTo(geom.boxW, 4);
    expect(log.fillRects[0][3]).toBeCloseTo(geom.boxH, 4);
    expect(log.fillStyles).toContain(AUTO_AIM_FOV_FRAME_STYLE.fillStyle);
    expect(log.fillStyles).toContain(AUTO_AIM_FOV_FRAME_STYLE.captionFillStyle);
    expect(log.fillStyles).toContain(AUTO_AIM_FOV_FRAME_STYLE.captionTextColor);
    expect(log.strokeStyles).toContain(AUTO_AIM_FOV_FRAME_STYLE.borderStrokeStyle);
    expect(log.strokeStyles).toContain(AUTO_AIM_FOV_FRAME_STYLE.bracketStrokeStyle);
    expect(log.lineWidths).toContain(AUTO_AIM_FOV_FRAME_STYLE.bracketThicknessPx);
    expect(log.fillTexts).toHaveLength(1);
    expect(log.fillTexts[0].text).toContain('自瞄视场角 45°');
    expect(log.fillTexts[0].text).not.toMatch(/LOCK/i);
  });

  it('shows and updates the native FOV preview box in HeatReticleCanvas during slider drag, keyboard adjustment, and text editing, and hides cleanly on release/blur/unmount', async () => {
    const mockCtx = createMockCanvasContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      (() => mockCtx.ctx) as unknown as typeof HTMLCanvasElement.prototype.getContext,
    );

    function Harness() {
      const [fov, setFov] = useState(45);
      const [showPopover, setShowPopover] = useState(true);
      const setAutoAimFovPreviewDeg = useAppStore((s) => s.setAutoAimFovPreviewDeg);
      return (
        <div>
          <HeatReticleCanvas
            robot={undefined}
            muzzleSpeedMps={24}
            visible={false}
            cameraVerticalFovDeg={68}
          />
          {showPopover && (
            <div data-sim-card="aim">
              <TacticalNumberSlider
                label="自瞄视场"
                min={10}
                max={120}
                step={1}
                precision={0}
                unit="°"
                value={fov}
                onChange={setFov}
                onPreviewChange={setAutoAimFovPreviewDeg}
              />
              <button type="button" onClick={() => setShowPopover(false)}>
                close
              </button>
            </div>
          )}
        </div>
      );
    }

    root = createRoot(host);
    act(() => {
      root!.render(<Harness />);
    });

    expect(host.querySelector('canvas')).toBeNull();

    const slider = host.querySelector('input[aria-label="自瞄视场"]') as HTMLInputElement;
    const textInput = host.querySelector('input[aria-label="自瞄视场 数值"]') as HTMLInputElement;
    const closeBtn = host.querySelector('button') as HTMLButtonElement;

    // 1. Pointer down on slider -> preview appears immediately with 45°
    act(() => {
      slider.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(host.querySelector('canvas')?.getAttribute('data-autoaim-fov-preview')).toBe('45');

    // 2. Drag slider to 72° -> preview updates live
    act(() => {
      setInputNativeValue(slider, '72');
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('canvas')?.getAttribute('data-autoaim-fov-preview')).toBe('72');
    expect(mockCtx.log.fillTexts.some((t) => t.text.includes('自瞄视场角 72°'))).toBe(true);

    // 3. Release pointer -> preview hides cleanly
    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    expect(host.querySelector('canvas')).toBeNull();

    // 4. Focus text input -> preview shows; typing 30 updates live; Escape dismisses
    act(() => {
      textInput.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    expect(host.querySelector('canvas')?.getAttribute('data-autoaim-fov-preview')).toBe('72');

    act(() => {
      setInputNativeValue(textInput, '30');
      textInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('canvas')?.getAttribute('data-autoaim-fov-preview')).toBe('30');

    act(() => {
      textInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(host.querySelector('canvas')).toBeNull();

    // 5. Keyboard arrow on slider -> shows on keydown (Escape above cancelled draft back to 72), hides on keyup
    act(() => {
      slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(host.querySelector('canvas')?.getAttribute('data-autoaim-fov-preview')).toBe('72');
    act(() => {
      slider.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true }));
    });
    expect(host.querySelector('canvas')).toBeNull();

    // 6. Unmounting popover while text input is focused dismisses preview cleanly
    act(() => {
      textInput.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    expect(host.querySelector('canvas')).not.toBeNull();
    act(() => {
      closeBtn.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(host.querySelector('canvas')).toBeNull();
  });

  it('hydrates persisted directControlParams.autoAimFovDeg into WebLocalSession at SimMasterRuntime boot', () => {
    patchUserPreferences({
      directControlParams: { autoAimFovDeg: 22, autoAimMode: 'both' },
    });
    const rt = new SimMasterRuntime({ enableWasmWorker: false, registerGlobalDiag: false });
    try {
      expect(rt.session.getRobotParameters().autoAimFovDeg).toBe(22);
      expect(rt.session.getRobotParameters().autoAimMode).toBe('both');
      expect(rt.session.getAutoAimTelemetry().fovDeg).toBe(22);
    } finally {
      rt.session.dispose();
    }
  });
});
