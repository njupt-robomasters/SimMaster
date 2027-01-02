// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BottomLeftStatusPanel } from '@/ui/hud/BottomLeftStatusPanel';
import { formatReticleTelemetry, HeatReticleCanvas } from '@/ui/hud/HeatReticleCanvas';
import { RM_17MM_SPEED_LIMIT_MPS, RM_42MM_SPEED_LIMIT_MPS } from '@/ui/hud/hudUtils';
import {
  createUiTestRoot,
  makeRobot,
  makeSnapshot,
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

describe('Reticle telemetry and bottom-left robot status panel', () => {
  it('flags 42mm Hero overspeed above 16.5 m/s and 17mm Infantry overspeed above 25.0 m/s', () => {
    expect(RM_42MM_SPEED_LIMIT_MPS).toBe(16.5);
    expect(RM_17MM_SPEED_LIMIT_MPS).toBe(25.0);

    expect(formatReticleTelemetry({ robotId: 1, ammoRemaining: 10 }, 16.5).overspeed).toBe(false);
    expect(formatReticleTelemetry({ robotId: 1, ammoRemaining: 10 }, 16.6).overspeed).toBe(true);
    expect(formatReticleTelemetry({ robotId: 101, ammoRemaining: 10 }, 17.0).overspeed).toBe(true);

    expect(formatReticleTelemetry({ robotId: 3, ammoRemaining: 50 }, 24.9).overspeed).toBe(false);
    expect(formatReticleTelemetry({ robotId: 3, ammoRemaining: 50 }, 25.0).overspeed).toBe(false);
    expect(formatReticleTelemetry({ robotId: 103, ammoRemaining: 50 }, 25.1).overspeed).toBe(true);
  });

  it('draws no industrial-camera text badge on HeatReticleCanvas in zh-CN or en-US', async () => {
    const drawnTexts: string[] = [];
    const fakeCtx = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      scale: vi.fn(),
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      measureText: vi.fn(() => ({ width: 220 })),
      fillText: vi.fn((text: string) => drawnTexts.push(text)),
      font: '',
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      textAlign: 'center',
      textBaseline: 'middle',
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(fakeCtx as never);

    await mount(
      <HeatReticleCanvas
        robot={undefined}
        muzzleSpeedMps={24}
        visible={false}
        previewAimbotCamera
        aimbotExposureMs={1.5}
      />,
      'zh-CN',
    );
    expect(drawnTexts.some((t) => t.includes('海康低曝光'))).toBe(false);

    drawnTexts.length = 0;
    await mount(
      <HeatReticleCanvas
        robot={undefined}
        muzzleSpeedMps={24}
        visible={false}
        previewAimbotCamera
        aimbotExposureMs={1.5}
      />,
      'en-US',
    );
    expect(drawnTexts.some((t) => t.includes('HIKVISION LOW-EXP'))).toBe(false);
  });

  it('renders BottomLeftStatusPanel buff icons, combat countdown, yellow-card badge, power/energy readouts, and negative vulnerability', () => {
    const robot = makeRobot({
      robotId: 3,
      chassisPowerWatts: 40,
      chassisPowerLimitWatts: 45,
      yellowCards: 1,
      buffs: [
        { kind: 0, value: 0.5, remainingSeconds: 10, totalSeconds: 20 },
        { kind: 2, value: 3, remainingSeconds: 10, totalSeconds: 20 },
      ],
    });
    const html = renderWithI18n(
      <BottomLeftStatusPanel
        robot={robot}
        snapshot={makeSnapshot({ robots: [robot] })}
        outOfCombatSeconds={4.2}
      />,
    );

    expect(html).toContain('data-combat-crossed-swords');
    expect(html).toContain('5s 后脱战');
    expect(html).toContain('data-portrait-yellow-card-badge');
    expect(html).toContain('X1');
    expect(html).toContain('#F4C461');
    expect(html).toContain('<svg');
    expect(html).toContain('40 W');
    expect(html).toContain('2000 J');
    expect(html).toContain('底盘功率上限 45 W');

    const vulnRobot = makeRobot({
      robotId: 3,
      buffs: [{ kind: 5, value: 0.15, remainingSeconds: 6, totalSeconds: 10 }],
    });
    const vulnHtml = renderWithI18n(
      <BottomLeftStatusPanel
        robot={vulnRobot}
        snapshot={makeSnapshot({ robots: [vulnRobot] })}
      />,
    );
    expect(vulnHtml).toContain('>-15%<');
  });
});
