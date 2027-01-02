// @vitest-environment jsdom
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MatchStage,
  type ArenaId,
  type MatchRobotSnapshot,
  type MatchSnapshot,
} from '@/contracts';
import { isCameraModeAllowed, shouldShowOverheadHealthBars } from '@/contracts/CameraPermissions';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { useAppStore } from '@/store';
import { createUiTestRoot } from '@/ui/__tests__/uiTestRoot';
import { HudRoomPanel } from '@/ui/arena/HudRoomPanel';
import { PlayerSettingsPanelView } from '@/ui/arena/PlayerSettingsPanelView';
import { QuickSimPopover } from '@/ui/arena/QuickSimPopover';
import { ControlHintStrip } from '@/ui/common/ControlHintStrip';
import { handleScoreEdit } from '@/ui/viewport/arenaCommands';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { BottomLeftStatusPanel } from '../BottomLeftStatusPanel';
import { ControlZoneStrip } from '../ControlZoneStrip';
import { SettlementOverlay } from '../SettlementOverlay';
import { TopScoreboardBar } from '../TopScoreboardBar';
import { F12ShortcutsHelpModal } from '../overlays/F12ShortcutsHelpModal';
import { TabMatchStatsModal } from '../overlays/TabMatchStatsModal';
import { computeDiagnosticModules } from '../overlays/TildeDiagnosticsModal';
import { UnderGoldCaptureBanners } from '../overlays/UnderGoldCaptureBanners';
import { computeFireLockProgress, drawHeatRing } from '../reticle/drawReticle';
import { RobotPenaltyActions } from '../scoreboard/RobotPenaltyActions';
import { SettlementBreakdown } from '../settlement/SettlementBreakdown';
import { derive3v3ControlZones, formatOfficialBuffItems, getRosterForArena } from '../hudUtils';
import { computeModuleStatus11 } from '../utils/robotRosterMeta';
import { formatOfficialRefereeEvent } from '../utils/officialBattleMessageFormatter';

beforeEach(() => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  return () => language.mockRestore();
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { mount, unmount } = createUiTestRoot();

const BASE_RENDER_STATS = {
  backendId: 'three-webgpu' as const,
  backendBadge: 'WebGPU',
  gpuName: 'Test GPU',
  fps: 60,
  frameTimeMs: 16.6,
  drawCalls: 12,
  triangles: 5000,
  activeArenaId: 'rmuc2027_7v7' as const,
};

const BASE_PERF = {
  worldTimeScale: 1,
  localRobotTimeScale: 1,
  physicsStepMs: 2,
  physicsHz: 200,
  isLocalSlowdownActive: false,
  engineBackend: 'mujoco-wasm' as const,
};

function makeSnapshot(arenaId: ArenaId = 'rmuc2027_7v7', overrides: Partial<MatchSnapshot> = {}): MatchSnapshot {
  const base = new RefereeEngine2027(arenaId, () => 0.5).getSnapshot();
  return {
    ...base,
    stage: MatchStage.InProgress,
    redGold: 880,
    blueGold: 640,
    robots: base.robots.map((r) => ({ ...r, isOnline: true, hasParticipated: true })),
    ...overrides,
  };
}

function makeRobot(overrides: Partial<MatchRobotSnapshot> = {}): MatchRobotSnapshot {
  const base = new RefereeEngine2027('rmuc2027_7v7', () => 0.5).getSnapshot().robots.find((r) => r.robotId === 3)!;
  return { ...base, isOnline: true, hasParticipated: true, ...overrides };
}

beforeEach(() => {
  useAppStore.getState().resetStore();
});

afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
  useAppStore.getState().resetStore();
});

describe('Issue #95 — Single assistInfoEnhanced Switch & Role Vision Iron Law', () => {
  it('enforces 3D overhead health bars and camera permissions strictly by role', () => {
    // Spectators ignore assistInfoEnhanced=false and ALWAYS keep 3D overhead health bars + free cameras
    expect(shouldShowOverheadHealthBars({ isSpectator: true, renderQualityEnabled: true, assistInfoEnhanced: false })).toBe(true);
    expect(shouldShowOverheadHealthBars({ isSpectator: true, renderQualityEnabled: true, assistInfoEnhanced: true })).toBe(true);
    expect(shouldShowOverheadHealthBars({ isSpectator: true, renderQualityEnabled: false, assistInfoEnhanced: true })).toBe(false);

    // Seated players (including seated host/admin) strictly obey assistInfoEnhanced
    expect(shouldShowOverheadHealthBars({ isSpectator: false, renderQualityEnabled: true, assistInfoEnhanced: false })).toBe(false);
    expect(shouldShowOverheadHealthBars({ isSpectator: false, renderQualityEnabled: true, assistInfoEnhanced: true })).toBe(true);

    // Camera restriction: seated player FPV-only when OFF; spectator unrestricted
    expect(isCameraModeAllowed(1, { isSpectator: false, hasSpectatorTarget: false, allowExtraCameras: false })).toBe(true);
    expect(isCameraModeAllowed(2, { isSpectator: false, hasSpectatorTarget: false, allowExtraCameras: false })).toBe(false);
    expect(isCameraModeAllowed(5, { isSpectator: false, hasSpectatorTarget: false, allowExtraCameras: false })).toBe(false);
    expect(isCameraModeAllowed(2, { isSpectator: false, hasSpectatorTarget: false, allowExtraCameras: true })).toBe(true);
    expect(isCameraModeAllowed(5, { isSpectator: true, hasSpectatorTarget: false, allowExtraCameras: false })).toBe(true);
  });

  it('removes seated host/admin wallhack in TopScoreboardBar and hides enemy gold in Tab while preserving both teams robot stats', async () => {
    const snapshot = makeSnapshot('rmuc2027_7v7');

    // 1. Seated HOST (`canManageRoom: true`) with `assistInfoEnhanced: false` MUST NOT get hidden wallhack
    const hostEl = await mount(
      <TopScoreboardBar
        snapshot={snapshot}
        viewerTeam="red"
        localRobotId={3}
        isSpectator={false}
        canManageRoom
        assistInfoEnhanced={false}
        renderStats={BASE_RENDER_STATS}
        perf={BASE_PERF}
        collapsed={false}
        onToggleCollapse={() => {}}
      />,
    );
    expect(hostEl.querySelector('[data-hidden-gold-eye="blue"]')).not.toBeNull();
    const enemyCard = hostEl.querySelector<HTMLButtonElement>('[data-roster-card="103"]')!;
    act(() => {
      enemyCard.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(hostEl.querySelector('[data-hover-referee-telemetry]')).toBeNull();
    await unmount();

    // 2. Spectator with `assistInfoEnhanced: false` STILL has full vision (enemy gold + hover telemetry)
    const specEl = await mount(
      <TopScoreboardBar
        snapshot={snapshot}
        viewerTeam="spectator"
        localRobotId={null}
        isSpectator
        canManageRoom={false}
        assistInfoEnhanced={false}
        renderStats={BASE_RENDER_STATS}
        perf={BASE_PERF}
        collapsed={false}
        onToggleCollapse={() => {}}
      />,
    );
    expect(specEl.querySelector('[data-hidden-gold-eye="blue"]')).toBeNull();
    const specCard = specEl.querySelector<HTMLButtonElement>('[data-roster-card="103"]')!;
    act(() => {
      specCard.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(specEl.querySelector('[data-hover-referee-telemetry="true"]')).not.toBeNull();
    await unmount();

    // 3. TabMatchStatsModal: OFF hides enemy team gold header while preserving both teams' official robot stats
    const tabOffHtml = renderToStaticMarkup(
      <TabMatchStatsModal snapshot={snapshot} viewerTeam="red" isSpectator={false} assistInfoEnhanced={false} />,
    );
    expect(tabOffHtml).toContain('data-tab-gold="red"');
    expect(tabOffHtml).not.toContain('data-tab-gold="blue"');
    expect(tabOffHtml).toContain('data-tab-robot-row="3"');
    expect(tabOffHtml).toContain('data-tab-robot-row="103"');

    // TabMatchStatsModal: Spectator ignores switch and sees both teams' gold; lab_flat hides 控制度
    const tabSpecHtml = renderToStaticMarkup(
      <TabMatchStatsModal snapshot={snapshot} viewerTeam="spectator" isSpectator assistInfoEnhanced={false} />,
    );
    expect(tabSpecHtml).toContain('data-tab-gold="red"');
    expect(tabSpecHtml).toContain('data-tab-gold="blue"');

    const labTabHtml = renderToStaticMarkup(
      <TabMatchStatsModal snapshot={makeSnapshot('lab_flat')} viewerTeam="red" isSpectator={false} assistInfoEnhanced />,
    );
    expect(labTabHtml).not.toContain('控制度');
  });
});

describe('Issue #95 — Settlement REA Alignment & Level-Less Arena Shields', () => {
  it('adds desktop top-right × close button while preserving ESC dismissal and official 比赛用时 copy', async () => {
    const onClose = vi.fn();
    const snapshot = makeSnapshot('rmuc2027_7v7', { stage: MatchStage.Settlement, winnerTeam: 1 });
    await mount(
      <SettlementOverlay snapshot={snapshot} viewerTeam="red" stageOverride={2} onClose={onClose} />,
    );
    const closeBtn = document.body.querySelector<HTMLButtonElement>('[data-settlement-close-btn]');
    expect(closeBtn).not.toBeNull();
    expect(document.body.textContent).toContain('比赛用时');
    expect(document.body.textContent).toContain('按下 ESC 关闭该面板');
    act(() => {
      closeBtn!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[data-settlement-overlay]')).toBeNull();
  });

  it('omits level shields in 3V3 / 1V1 / lab_flat and on non-level 7V7 units (6/7)', () => {
    const html7v7 = renderToStaticMarkup(<SettlementBreakdown snapshot={makeSnapshot('rmuc2027_7v7')} />);
    expect(html7v7).toContain('data-settlement-level-shield="3"');
    expect(html7v7).toContain('data-settlement-level-shield="1"');
    expect(html7v7).not.toContain('data-settlement-level-shield="6"');
    expect(html7v7).not.toContain('data-settlement-level-shield="7"');

    for (const arenaId of ['rmul2027_3v3', 'rmul2027_1v1', 'lab_flat'] as const) {
      const html = renderToStaticMarkup(<SettlementBreakdown snapshot={makeSnapshot(arenaId)} />);
      expect(html, arenaId).not.toContain('data-settlement-level-shield=');
    }
  });
});

describe('Issue #95 — Bottom-Left Status, Module Light Bar & Unadapted Feature Hiding', () => {
  it('keeps real 65535 W cap + supercap bar (no ∞), hides heavy assembly level, and wires VT13 radio + warning state', () => {
    const heavy = makeRobot({ robotId: 1, chassisPowerLimitWatts: 65535, superCapEnergyRatio: 0.8 });
    const html = renderToStaticMarkup(
      <BottomLeftStatusPanel
        robot={heavy}
        snapshot={makeSnapshot('rmuc2027_7v7', { robots: [heavy], redAssemblyLevel: 2 })}
        moduleLinks={{ radio: false }}
      />,
    );
    expect(html).toContain('底盘功率上限 65535 W');
    expect(html).not.toContain('∞');
    expect(html).toContain('data-supercap-bar');
    expect(html).toContain('自定义客户端');
    expect(html).not.toContain('自定义控制器');
    expect(html).not.toContain('装配');
    expect(html).toMatch(/data-module-item="radio"[^>]*data-module-state="offline"/);

    const items = computeModuleStatus11(
      makeRobot({ isOnline: true }),
      { arenaId: 'rmuc2027_7v7', customUiGraphics: [] },
      { radio: false, customClient: true, video: true, videoWarning: true },
    );
    expect(items.find((i) => i.key === 'radio')?.state).toBe('offline');
    expect(items.find((i) => i.key === 'customClient')?.label).toBe('自定义客户端');
    expect(items.find((i) => i.key === 'video')?.state).toBe('warning');
  });

  it('hides unadapted dart launch copy in F12ShortcutsHelpModal and fixes TildeDiagnosticsModal superCap check', () => {
    const f12Html = renderToStaticMarkup(<F12ShortcutsHelpModal arenaId="rmuc2027_7v7" />);
    expect(f12Html).not.toContain('飞镖');

    const zeroCapModules = computeDiagnosticModules(makeRobot({ superCapEnergyRatio: 0 }));
    expect(zeroCapModules.find((m) => m.key === 'superCap')?.online).toBe(false);
    const healthyCapModules = computeDiagnosticModules(makeRobot({ superCapEnergyRatio: 0.5 }));
    expect(healthyCapModules.find((m) => m.key === 'superCap')?.online).toBe(true);
  });
});

describe('Issue #95 — ControlHintStrip, PlayerSettingsColumns & QuickSimPopover Fixes', () => {
  it('dynamically hides ineligible supply/exchange chips, shows heavy I supply, reflects live keyBindings, and emits zero fake KeyboardEvents', async () => {
    const fakeKeySpy = vi.fn();
    window.addEventListener('keydown', fakeKeySpy);
    try {
      const onOpenSupply = vi.fn();
      const onOpenExchange = vi.fn();
      const onToggleBigMap = vi.fn();

      // Custom keyBindings reflected live + Heavy launcher (#1 in 7V7) shows I supply
      const st = useAppStore.getState();
      st.setKeyBinding('moveForward', 'KeyT');
      st.setKeyBinding('moveLeft', 'KeyF');
      st.setKeyBinding('moveBackward', 'KeyG');
      st.setKeyBinding('moveRight', 'KeyH');
      st.setKeyBinding('jump', 'KeyN');
      st.setKeyBinding('fold', 'KeyK');
      st.setKeyBinding('unfold', 'KeyL');
      st.setKeyBinding('legLow', 'KeyU');
      st.setKeyBinding('legMiddle', 'KeyJ');
      st.setKeyBinding('legHigh', 'KeyM');
      st.setSelectedTeam('red');
      st.setSelectedRobotId(1);
      st.setMatchSnapshot(makeSnapshot('rmuc2027_7v7'));

      const heavyStrip = await mount(
        <ControlHintStrip
          context="arena"
          cameraMode={1}
          isSpectator={false}
          hasLegs
          canJump
          hasFold
          onOpenSupply={onOpenSupply}
          onOpenExchange={onOpenExchange}
          onToggleBigMap={onToggleBigMap}
        />,
      );
      const supplyBtn = heavyStrip.querySelector<HTMLButtonElement>('[data-hint-chip="supply"]')!;
      expect(supplyBtn.textContent).toContain('I');
      expect(supplyBtn.textContent).toContain('42mm');
      expect(heavyStrip.textContent).toContain('TFGH');
      expect(heavyStrip.textContent).toContain('U低腿');
      expect(heavyStrip.textContent).toContain('J中腿');
      expect(heavyStrip.textContent).toContain('M高腿');
      expect(heavyStrip.textContent).toContain('N');

      act(() => {
        supplyBtn.click();
        heavyStrip.querySelector<HTMLButtonElement>('[data-hint-chip="exchange"]')!.click();
        heavyStrip.querySelector<HTMLButtonElement>('[data-hint-chip="bigmap"]')!.click();
      });
      expect(onOpenSupply).toHaveBeenCalledTimes(1);
      expect(onOpenExchange).toHaveBeenCalledTimes(1);
      expect(onToggleBigMap).toHaveBeenCalledTimes(1);
      expect(fakeKeySpy).not.toHaveBeenCalled();
      await unmount();

      // Sentry (#7) & 1V1/lab_flat: ineligible supply & exchange hidden
      act(() => {
        useAppStore.getState().setSelectedRobotId(7);
      });
      const sentryStrip = await mount(
        <ControlHintStrip context="arena" cameraMode={1} isSpectator={false} />,
      );
      expect(sentryStrip.querySelector('[data-hint-chip="supply"]')).toBeNull();
      expect(sentryStrip.querySelector('[data-hint-chip="exchange"]')).toBeNull();
      await unmount();

      act(() => {
        useAppStore.getState().setSelectedRobotId(3);
        useAppStore.getState().setMatchSnapshot(makeSnapshot('rmul2027_1v1'));
      });
      const duelStrip = await mount(
        <ControlHintStrip context="arena" cameraMode={1} isSpectator={false} />,
      );
      expect(duelStrip.querySelector('[data-hint-chip="supply"]')).toBeNull();
      expect(duelStrip.querySelector('[data-hint-chip="exchange"]')).toBeNull();
    } finally {
      window.removeEventListener('keydown', fakeKeySpy);
    }
  });

  it('keeps PlayerSettingsPanelView fullscreen dropdown in sync with document fullscreenchange events', async () => {
    let fsElement: Element | null = null;
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => fsElement,
    });
    const el = await mount(<PlayerSettingsPanelView isOpen onClose={() => {}} />);
    const displaySelect = el.querySelector<HTMLSelectElement>('select[aria-label="显示设置"]')!;
    expect(displaySelect.value).toBe('windowed');

    fsElement = document.documentElement;
    act(() => {
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    expect(displaySelect.value).toBe('fullscreen');

    fsElement = null;
    act(() => {
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    expect(displaySelect.value).toBe('windowed');
  });

  it('removes duplicate consecutive dividers in QuickSimPopover', () => {
    const html = renderToStaticMarkup(<QuickSimPopover onClose={() => {}} controlSourceOverride="direct" />);
    expect(html).not.toMatch(/bg-\[#223045\]\/70[^>]*><\/div>\s*<div[^>]*bg-\[#223045\]\/70/);
  });
});

describe('Issue #95 — Reticle Fire-Lock, Penalty Actions, Score Edit Routing, Buffs & Consolidated 3V3 Zones', () => {
  it('draws permanent fire lock red text independently of overheat branch and fixes lock progress ring math for >= 2s', () => {
    expect(computeFireLockProgress(2, 2)).toBeCloseTo(1, 4);
    expect(computeFireLockProgress(1, 2)).toBeCloseTo(0.5, 4);
    expect(computeFireLockProgress(7.5, 15)).toBeCloseTo(0.5, 4);
    expect(computeFireLockProgress(15, 15)).toBeCloseTo(1, 4);
    expect(computeFireLockProgress(420, 420)).toBe(1);
    expect(computeFireLockProgress(0, 15)).toBe(0);

    const texts: string[] = [];
    const ctx = {
      lineCap: 'butt',
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      font: '',
      textAlign: 'center',
      textBaseline: 'middle',
      beginPath: vi.fn(),
      arc: vi.fn(),
      ellipse: vi.fn(),
      stroke: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      fill: vi.fn(),
      fillText: vi.fn((text: string) => texts.push(text)),
    } as unknown as CanvasRenderingContext2D;

    drawHeatRing(
      ctx,
      { sweepRatio: 1, tier: 'red', color: '#FF3B42', isHeatExceeded: true },
      { locked: true, seconds: 420, tenths: 4200, durationSeconds: 420 },
      1000,
    );
    expect(texts).toContain('热量超限');
    expect(texts).toContain('已超限，锁定 420s');
  });

  it('triggers yellow card on left-click ONLY (ignores right-click)', async () => {
    const onRefereeAction = vi.fn();
    const meta = getRosterForArena('rmuc2027_7v7', 'red').find((m) => m.robotId === 3)!;
    const el = await mount(
      <RobotPenaltyActions
        meta={meta}
        ejected={false}
        yellowCards={0}
        onRefereeAction={onRefereeAction}
        onClose={() => {}}
      />,
    );
    const yellowBtn = el.querySelector<HTMLButtonElement>('[data-action="yellow-card"]')!;
    act(() => {
      yellowBtn.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(onRefereeAction).not.toHaveBeenCalled();

    act(() => {
      yellowBtn.click();
    });
    expect(onRefereeAction).toHaveBeenCalledExactlyOnceWith('yellow-card', 3);
  });

  it('routes handleScoreEdit through handleRefereeAction to mutate session when editScoreboardField is absent', () => {
    const applySpy = vi.spyOn(simMasterRuntime.session, 'applyRefereeCommand').mockImplementation(() => {});
    const snapSpy = vi.spyOn(simMasterRuntime.session, 'getLatestMatchSnapshot').mockReturnValue(
      makeSnapshot('rmuc2027_7v7', { redBaseHp: 3200 }),
    );
    handleScoreEdit('red-base-hp', 3200);
    expect(applySpy).toHaveBeenCalledWith('set-red-base-hp', undefined, 3200);
    expect(snapSpy).toHaveBeenCalled();
  });

  it('counts down invincible circular buff ring over true 10s duration and formats remote-heal log with base-HP λ discount', () => {
    const invulnItems = formatOfficialBuffItems(makeRobot({ invulnerableSeconds: 7 }));
    const invuln = invulnItems.find((b) => b.id === 'invincible')!;
    expect(invuln.durationSeconds).toBe(10);
    expect(invuln.remainingSeconds).toBe(7);

    // Base damaged -> λ < 1.0 -> remote-heal log reports actual discounted % (not hardcoded 60%)
    const notices = formatOfficialRefereeEvent(
      {
        seq: 1,
        timestampSec: 120,
        code: 'remote_heal_start',
        message: '红方 3 号发起远程兑换 36% 血量，消耗 50 金币',
        tone: 'info',
        targetTeam: 1,
      },
      {
        viewerTeam: 'red',
        localRobotId: 3,
        arenaId: 'rmuc2027_7v7',
        stage: MatchStage.InProgress,
        matchRemainingSeconds: 300,
      },
    );
    expect(notices[0]?.message).toContain('36%');
    expect(notices[0]?.message).not.toContain('60%');
  });

  it('renders the single consolidated 3V3 ControlZoneStrip in both TopScoreboardBar and UnderGoldCaptureBanners', () => {
    const snap3v3 = makeSnapshot('rmul2027_3v3', {
      controlZones: [
        { id: 0, owner: 'red', redActive: true, blueActive: false, redCaptureProgressSeconds: 5, blueCaptureProgressSeconds: 0 },
        { id: 1, owner: 'none', redActive: true, blueActive: true, redCaptureProgressSeconds: 2.5, blueCaptureProgressSeconds: 1 },
        { id: 2, owner: 'blue', redActive: false, blueActive: true, redCaptureProgressSeconds: 0, blueCaptureProgressSeconds: 5 },
      ],
    });
    const stripHtml = renderToStaticMarkup(<ControlZoneStrip zones={derive3v3ControlZones(snap3v3)} />);
    const bannerHtml = renderToStaticMarkup(
      <UnderGoldCaptureBanners snapshot={snap3v3} focusRobotId={3} showControlZones />,
    );
    expect(stripHtml).toContain('data-control-zone-strip="true"');
    expect(bannerHtml).toContain('data-control-zone-strip="true"');
    expect(bannerHtml).toContain('data-control-zone-card="0"');
    expect(bannerHtml).toContain('data-control-zone-card="1"');
    expect(bannerHtml).toContain('data-control-zone-card="2"');
  });

  it('ejects a seated sentry back to spectator with a warning toast when allowManualSentryControl is disabled', async () => {
    const selectSeatSpy = vi.fn().mockResolvedValue(true);
    const st = useAppStore.getState();
    st.setScreen('arena');
    st.setSelectedTeam('red');
    st.setSelectedRobotId(7);
    st.patchLobbyRules({ allowManualSentryControl: true });
    st.registerCommands({ selectSeat: selectSeatSpy });

    await mount(<HudRoomPanel inline defaultExpanded defaultTab="settings" />);
    const popover = document.body.querySelector('[data-room-popover]')!;
    const switches = Array.from(popover.querySelectorAll<HTMLButtonElement>('[data-room-fairness-section] button[role="switch"]'));
    // Switch order in fairnessRules: allowDirectControl (0), allowManualSentryControl (1), allowRobotUpright (2), assistInfoEnhanced (3)
    const sentrySwitch = switches[1];
    expect(sentrySwitch).toBeDefined();
    act(() => {
      sentrySwitch.click();
    });
    expect(useAppStore.getState().lobbyRules.allowManualSentryControl).toBe(false);
    expect(selectSeatSpy).toHaveBeenCalledWith(0, 1);
    expect(useAppStore.getState().toastNotifications.at(-1)?.kind).toBe('warning');
  });
});
