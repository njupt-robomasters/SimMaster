// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MatchStage,
  type CameraMode,
  type MatchSnapshot,
  type PlayerActionKind,
  type RenderStats,
  type RoomMemberView,
  type SimPerformanceStats,
} from '@/contracts';
import { BUILTIN_FALLBACK_ZH, I18nProvider } from '@/i18n';
import {
  formatKeybindActionLabelZh,
  localizeRuntimeError,
} from '@/i18n/localizeRuntimeError';
import { decodePkcs8Pem, encodePkcs8Pem } from '@/identity/pemCodec';
import { InputAdapter } from '@/input';
import { useAppStore } from '@/store';
import { PlayerSettingsPanelView } from '@/ui/arena/PlayerSettingsPanelView';
import { QuickGraphicsPopover } from '@/ui/arena/QuickGraphicsPopover';
import { RoomMembersAndAdminsSection } from '@/ui/arena/room/RoomMembersAndAdminsSection';
import { DEFAULT_DESKTOP_RELEASES_URL } from '@/app/desktopHandoff';
import { ControlLeaseBanner } from '@/ui/common/ControlLeaseBanner';
import { DesktopClientActions } from '@/ui/common/DesktopClientActions';
import {
  DESKTOP_DOWNLOAD_COMING_SOON_MESSAGE,
  DesktopClientHoverTip,
} from '@/ui/common/DesktopClientHoverTip';
import { SystemPreferencesPage } from '@/ui/settings/SystemPreferencesPage';
import { HeatReticleCanvas } from '@/ui/hud/HeatReticleCanvas';
import { MinimapOverlay } from '@/ui/hud/MinimapOverlay';
import { TopScoreboardBar } from '@/ui/hud/TopScoreboardBar';
import { BigMapOverlay } from '@/ui/hud/overlays/BigMapOverlay';
import { OfficialAuxPanelsHost } from '@/ui/hud/overlays/OfficialAuxPanelsHost';
import { UnderGoldCaptureBanners } from '@/ui/hud/overlays/UnderGoldCaptureBanners';
import { IdentityModal } from '@/ui/panels/IdentityModal';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import { OscilloscopeOverlay } from '@/ui/panels/OscilloscopeOverlay';
import {
  DESKTOP_CLIENT_DOWNLOAD_TOAST,
  notifyDesktopClientDownload,
} from '@/ui/settings/graphicsPresetUtils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

const emptyDictionaryLoader = () => new Promise<Record<string, string>>(() => {});

function mount(node: React.ReactElement, language: 'zh-CN' | 'en-US' = 'zh-CN'): HTMLDivElement {
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  act(() => {
    root!.render(
      <I18nProvider language={language} loadDictionary={emptyDictionaryLoader}>
        {node}
      </I18nProvider>,
    );
  });
  return hostEl;
}

function rerender(node: React.ReactElement, language: 'zh-CN' | 'en-US' = 'zh-CN'): void {
  act(() => {
    root!.render(
      <I18nProvider language={language} loadDictionary={emptyDictionaryLoader}>
        {node}
      </I18nProvider>,
    );
  });
}

function click(el: Element | null): void {
  expect(el).not.toBeNull();
  act(() => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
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
    blueGold: 800,
    redBaseHp: 10000,
    blueBaseHp: 10000,
    redOutpostHp: 1000,
    blueOutpostHp: 1000,
    redScore: 0,
    blueScore: 0,
    redControl: 50,
    blueControl: 50,
    winnerTeam: 0,
    winReasonCode: 0,
    currentRound: 1,
    totalRounds: 3,
    robots: [],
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
    muzzleSpeedMps: 24,
    ...overrides,
  };
}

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

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  useAppStore.getState().resetStore();
  useAppStore.getState().setLanguage('zh-CN');
});

afterEach(() => {
  vi.restoreAllMocks();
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

describe('1. localizeRuntimeError & formatKeybindActionLabelZh', () => {
  it('maps raw English runtime errors into concise objective Chinese while preserving Chinese messages unchanged', () => {
    expect(localizeRuntimeError('房间密码不正确')).toBe('房间密码不正确');
    expect(localizeRuntimeError(new Error('Failed to fetch'))).toContain('网络请求失败');
    expect(localizeRuntimeError(new Error('Request timed out after 5000ms'))).toContain('超时');
    expect(localizeRuntimeError(new Error('Directory is not writable (EACCES)'))).toContain('不可写');
    expect(localizeRuntimeError(new Error('SHA256 checksum mismatch'))).toContain('完整性校验失败');
    expect(localizeRuntimeError(new Error('WebSocket disconnected'))).toContain('连接已断开');
    expect(localizeRuntimeError(new Error('WebGPU requestAdapter returned null'))).toContain('WebGPU');
    expect(localizeRuntimeError(new Error('render.exe shared memory open failed'))).toContain('光追渲染器');
    expect(localizeRuntimeError(new Error('QEMU process exited unexpectedly'))).toContain('单片机仿真');
    expect(localizeRuntimeError(new Error('Invalid ELF32 firmware header'))).toContain('固件');
    expect(localizeRuntimeError(new Error('OpenOCD GDB port busy'))).toContain('调试服务');
    expect(localizeRuntimeError(new Error('pkexec must be setuid root'))).toContain('setuid root');
    expect(localizeRuntimeError(new Error('Error executing command as another user: Request dismissed'))).toBe('已取消系统权限授权');
    expect(localizeRuntimeError(new Error('sudo: a password is required'))).toContain('pkexec');
    expect(localizeRuntimeError(new Error('connect ECONNREFUSED 127.0.0.1:18080'))).toContain('无法连接');
    expect(localizeRuntimeError(new Error('Invalid PEM header'))).toContain('私钥格式无效');
    expect(localizeRuntimeError(new Error('404 Not Found'))).toContain('未找到');
    expect(localizeRuntimeError(new Error('Completely unknown opaque error xyz'))).toBe(
      '操作失败，请稍后重试',
    );
    expect(localizeRuntimeError(new Error('Opaque xyz'), '自定义兜底提示')).toBe('自定义兜底提示');
  });

  it('formats every keybind action into Chinese without leaking raw camelCase names', () => {
    expect(formatKeybindActionLabelZh('moveForward')).toBe('前进');
    expect(formatKeybindActionLabelZh('spinTopCcw')).toBe('逆时针小陀螺');
    expect(formatKeybindActionLabelZh('spinTopCw')).toBe('顺时针小陀螺');
    expect(formatKeybindActionLabelZh('uprightRobot')).toBe('一键扶正');
    expect(formatKeybindActionLabelZh('openOscilloscope')).toBe('实时示波器');
    expect(formatKeybindActionLabelZh('unknownCamelCaseKey')).toBe('该按键功能');
    expect(formatKeybindActionLabelZh('unknownCamelCaseKey')).not.toContain('CamelCase');
  });
});

describe('2. InputAdapter fairness enforcement (allowExtraCameras & allowRobotUpright)', () => {
  it('blocks camera modes 2/3/4/5 when allowExtraCameras=false for logged-in players and blocks upright when allowRobotUpright=false', () => {
    const camEvents: CameraMode[] = [];
    const actions: PlayerActionKind[] = [];
    const adapter = new InputAdapter({
      initialCameraMode: 1,
      isLoggedInPlayer: true,
      allowExtraCameras: false,
      allowRobotUpright: false,
      callbacks: {
        onCameraModeChange: (m) => camEvents.push(m),
        onAction: (a) => actions.push(a),
      },
    });

    // Digit 2/3/4/5 blocked while logged in and allowExtraCameras=false
    for (const code of ['Digit2', 'Digit3', 'Digit4', 'Digit5'] as const) {
      adapter.injectKeyDown(code, 10);
      adapter.injectKeyUp(code);
    }
    expect(adapter.getCameraMode()).toBe(1);
    expect(camEvents).toEqual([]);

    // Digit1 still allowed
    adapter.injectKeyDown('Digit1', 20);
    adapter.injectKeyUp('Digit1');
    expect(adapter.getCameraMode()).toBe(1);
    expect(camEvents).toEqual([1]);

    // cycleCameraMode stays clamped to 1
    expect(adapter.cycleCameraMode()).toBe(1);

    // KeyR upright blocked via keyboard & touch
    adapter.injectKeyDown('KeyR', 30);
    adapter.injectKeyUp('KeyR');
    adapter.triggerTouchAction('upright-robot');
    expect(actions).toEqual([]);

    // Re-enabling rules via setDriverContext unlocks both cameras and upright
    adapter.setDriverContext({ allowExtraCameras: true, allowRobotUpright: true });
    adapter.injectKeyDown('Digit3', 40);
    adapter.injectKeyUp('Digit3');
    adapter.injectKeyDown('KeyR', 50);
    adapter.injectKeyUp('KeyR');
    expect(adapter.getCameraMode()).toBe(3);
    expect(camEvents).toEqual([1, 3]);
    expect(actions).toEqual(['upright-robot']);
  });
});

describe('3. Stale HUD/Overlay State Across Arena Switch & Rematch', () => {
  it('MinimapOverlay & BigMapOverlay emit zero duplicate pings when controlled and clear local pings on arenaId change', () => {
    const snap7 = makeSnapshot({ arenaId: 'rmuc2027_7v7' });
    const snap3 = makeSnapshot({ arenaId: 'rmul2027_3v3' });

    // A. BigMapOverlay controlled mode: clicking invokes onMinimapPing ONLY (no private localPing duplicate)
    let parentPings = [] as Array<{ id: number; x: number; y: number; team: 'red'; createdAtMs: number; ttlMs: number }>;
    const onMinimapPing = vi.fn((x: number, y: number) => {
      parentPings = [{ id: 101, x, y, team: 'red', createdAtMs: Date.now(), ttlMs: 3200 }];
    });

    const container = mount(
      <BigMapOverlay
        snapshot={snap7}
        viewerTeam="red"
        minimapVisibility={2}
        robots={[]}
        pings={parentPings}
        onMinimapPing={onMinimapPing}
      />,
    );
    const svg = container.querySelector<SVGSVGElement>('[data-bigmap-surface]')!;
    act(() => {
      svg.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 300, clientY: 180 }));
    });
    expect(onMinimapPing).toHaveBeenCalledTimes(1);
    // Parent updates pings prop with the single ping -> strictly 1 ping rendered (NOT 2!)
    rerender(
      <BigMapOverlay
        snapshot={snap7}
        viewerTeam="red"
        minimapVisibility={2}
        robots={[]}
        pings={parentPings}
        onMinimapPing={onMinimapPing}
      />,
    );
    expect(container.querySelectorAll('[data-bigmap-ping]').length).toBe(1);

    // B. BigMapOverlay uncontrolled mode creates 1 local ping and clears it on arenaId switch
    rerender(
      <BigMapOverlay
        snapshot={snap7}
        viewerTeam="red"
        minimapVisibility={2}
        robots={[]}
      />,
    );
    act(() => {
      svg.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 300, clientY: 180 }));
    });
    expect(container.querySelectorAll('[data-bigmap-ping]').length).toBe(1);

    rerender(
      <BigMapOverlay
        snapshot={snap3}
        viewerTeam="red"
        minimapVisibility={2}
        robots={[]}
      />,
    );
    expect(container.querySelectorAll('[data-bigmap-ping]').length).toBe(0);

    // C. MinimapOverlay controlled mode draws each ping circle strictly once (not duplicated via localPings)
    let arcCalls = 0;
    const fakeCtx = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      arc: vi.fn(() => { arcCalls += 1; }),
      fillText: vi.fn(),
      drawImage: vi.fn(),
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
      font: '',
      textAlign: 'center',
      textBaseline: 'middle',
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(fakeCtx as never);

    const onPing = vi.fn();
    let controlledPings = [] as Array<{ id: number; x: number; y: number; team: 'red'; createdAtMs: number; ttlMs: number }>;
    onPing.mockImplementation((x: number, y: number) => {
      controlledPings = [{ id: 201, x, y, team: 'red', createdAtMs: Date.now(), ttlMs: 3200 }];
    });

    rerender(
      <MinimapOverlay
        snapshot={snap3}
        viewerTeam="red"
        minimapVisibility={2}
        robots={[]}
        pings={controlledPings}
        onPing={onPing}
      />,
    );
    const canvas = container.querySelector('canvas')!;
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 214));
    arcCalls = 0;
    act(() => {
      canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 200, clientY: 100 }));
    });
    expect(onPing).toHaveBeenCalledTimes(1);
    // Re-render with parent's single ping -> 2 arc calls total (outer ring + center dot for 1 ping, NOT 4!)
    arcCalls = 0;
    rerender(
      <MinimapOverlay
        snapshot={snap3}
        viewerTeam="red"
        minimapVisibility={2}
        robots={[]}
        pings={controlledPings}
        onPing={onPing}
      />,
    );
    expect(arcCalls).toBe(2);
  });

  it('TopScoreboardBar closes floating menus/editors when arenaId or resetSequence changes', () => {
    const snap7 = makeSnapshot({ arenaId: 'rmuc2027_7v7', resetSequence: 1 });
    const container = mount(
      <TopScoreboardBar
        snapshot={snap7}
        viewerTeam="spectator"
        renderStats={BASE_RENDER_STATS}
        perf={BASE_PERF}
        collapsed={false}
        onToggleCollapse={() => {}}
        canManageRoom
      />,
    );

    // Open robot context menu on 7V7
    const r3 = container.querySelector('[data-roster-card="3"]')!;
    act(() => {
      r3.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-robot-context-menu]')).not.toBeNull();

    // Switch arena to 3V3 -> floating menu MUST close immediately
    rerender(
      <TopScoreboardBar
        snapshot={makeSnapshot({ arenaId: 'rmul2027_3v3', resetSequence: 1 })}
        viewerTeam="spectator"
        renderStats={BASE_RENDER_STATS}
        perf={BASE_PERF}
        collapsed={false}
        onToggleCollapse={() => {}}
        canManageRoom
      />,
    );
    expect(container.querySelector('[data-robot-context-menu]')).toBeNull();

    // Reopen on 3V3 and trigger rematch (resetSequence 1 -> 2) -> closes immediately
    const r3Again = container.querySelector('[data-roster-card="3"]')!;
    act(() => {
      r3Again.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-robot-context-menu]')).not.toBeNull();

    rerender(
      <TopScoreboardBar
        snapshot={makeSnapshot({ arenaId: 'rmul2027_3v3', resetSequence: 2 })}
        viewerTeam="spectator"
        renderStats={BASE_RENDER_STATS}
        perf={BASE_PERF}
        collapsed={false}
        onToggleCollapse={() => {}}
        canManageRoom
      />,
    );
    expect(container.querySelector('[data-robot-context-menu]')).toBeNull();
  });

  it('OfficialAuxPanelsHost closes BigMap on arenaId change and never attaches a document.body MutationObserver', () => {
    const observeSpy = vi.spyOn(MutationObserver.prototype, 'observe');
    const snap7 = makeSnapshot({ arenaId: 'rmuc2027_7v7' });
    const container = mount(
      <OfficialAuxPanelsHost snapshot={snap7} localRobot={undefined} isSpectator />,
    );

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', code: 'KeyM', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-official-aux-panel="map"]')).not.toBeNull();
    expect(observeSpy).not.toHaveBeenCalled();

    // Switching arena closes BigMap cleanly
    rerender(
      <OfficialAuxPanelsHost
        snapshot={makeSnapshot({ arenaId: 'lab_flat' })}
        localRobot={undefined}
        isSpectator
      />,
    );
    expect(container.querySelector('[data-official-aux-panel="map"]')).toBeNull();
  });

  it('OscilloscopeOverlay resets paused state & samples on arenaId or resetSequence change', () => {
    useAppStore.getState().setArenaId('rmuc2027_7v7');
    useAppStore.getState().setMatchSnapshot(makeSnapshot({ arenaId: 'rmuc2027_7v7', resetSequence: 1 }));
    useAppStore.getState().pushOscilloscopeSample({
      timestampS: 15.0,
      values: { current_HP: 180 },
    });

    const container = mount(<OscilloscopeOverlay isOpen />);
    // Pause scope
    click(container.querySelector('[data-scope-toggle-pause]'));
    expect(container.querySelector('[data-scope-status="paused"]')).not.toBeNull();
    expect(useAppStore.getState().oscilloscopeSamples.length).toBe(1);

    // Rematch (resetSequence 1 -> 2) clears samples and resumes sampling
    act(() => {
      useAppStore.getState().setMatchSnapshot(makeSnapshot({ arenaId: 'rmuc2027_7v7', resetSequence: 2 }));
    });
    expect(useAppStore.getState().oscilloscopeSamples.length).toBe(0);
    expect(container.querySelector('[data-scope-status="sampling"]')).not.toBeNull();

    // Push sample then switch arenaId -> clears samples cleanly
    act(() => {
      useAppStore.getState().pushOscilloscopeSample({
        timestampS: 4.0,
        values: { current_HP: 190 },
      });
    });
    expect(useAppStore.getState().oscilloscopeSamples.length).toBe(1);

    act(() => {
      useAppStore.getState().setArenaId('rmul2027_3v3');
    });
    expect(useAppStore.getState().oscilloscopeSamples.length).toBe(0);
  });

  it('UnderGoldCaptureBanners resets smoothly across arenaId and resetSequence changes', () => {
    const html = renderToStaticMarkup(
      <UnderGoldCaptureBanners
        snapshot={makeSnapshot({ arenaId: 'rmuc2027_7v7', resetSequence: 2 })}
        focusRobotId={null}
      />,
    );
    expect(html).toBe('');
  });
});

describe('4. PlayerSettingsPanelView, QuickGraphicsPopover, DesktopClientHoverTip & ControlLeaseBanner Fixes', () => {
  it.each(['rmuc2027_7v7', 'lab_flat'] as const)('keeps aerial seats visible and disabled in %s', (arenaId) => {
    const store = useAppStore.getState();
    store.setSelectedTeam('spectator');
    store.setArenaId(arenaId);
    const container = mount(<PlayerSettingsPanelView isOpen onClose={vi.fn()} />);
    const seats = container.querySelector<HTMLSelectElement>('[data-login-seat-select]')!;
    for (const id of ['6', '106']) {
      const option = seats.querySelector<HTMLOptionElement>(`option[value="${id}"]`);
      expect(option?.disabled).toBe(true);
      expect(option?.textContent).toContain('暂未开放');
      expect(seats.value).not.toBe(id);
      act(() => {
        seats.value = id;
        seats.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(container.querySelector<HTMLButtonElement>('[data-login-logout-btn]')?.disabled).toBe(true);
    }
  });

  it('PlayerSettingsPanelView enforces allowManualSentryControl=false, displays 不限 for maxFps=0, awaits async onApply, and drops undeclared vsync write', async () => {
    useAppStore.getState().patchLobbyRules({ allowManualSentryControl: false });
    useAppStore.getState().patchRenderQuality({ maxFps: 0 });
    useAppStore.getState().setSelectedTeam('spectator');
    useAppStore.getState().setSelectedRobotId(0);

    let rejectNext!: (err: Error) => void;
    const asyncApply = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectNext = reject;
        }),
    );
    const onClose = vi.fn();

    const container = mount(
      <PlayerSettingsPanelView isOpen onClose={onClose} onApply={asyncApply} />,
    );

    // 1. Sentry #7 / #107 options are disabled & muted hint is shown
    const seatSelect = container.querySelector<HTMLSelectElement>('[data-login-seat-select]')!;
    const opt7 = Array.from(seatSelect.options).find((o) => o.value === '7');
    const opt107 = Array.from(seatSelect.options).find((o) => o.value === '107');
    expect(opt7?.disabled).toBe(true);
    expect(opt107?.disabled).toBe(true);
    expect(container.querySelector('[data-sentry-disabled-hint]')?.textContent).toContain(
      '房间已关闭手动操作哨兵',
    );

    // 2. maxFps === 0 shows '不限' instead of '60 FPS'
    const fpsSelect = container.querySelector<HTMLSelectElement>('select[aria-label="帧率设置"]')!;
    expect(fpsSelect.value).toBe('0');
    expect(fpsSelect.selectedOptions[0]?.textContent).toBe('不限');

    // 3. Zero hollow VSync dropdown exists on PlayerSettingsPanelView and renderQuality has no undeclared vsync
    expect(container.querySelector('select[aria-label="垂直同步"]')).toBeNull();
    expect('vsync' in useAppStore.getState().renderQuality).toBe(false);

    // 4. Real wired imaging/quality controls replace hollow decode/channel copy
    expect(container.innerHTML).toContain('图传成像');
    expect(container.innerHTML).not.toContain('系统将自动选择信道');

    // 5. Async login awaits before success toast; rejection shows localized error & does NOT emit success or close
    click(container.querySelector('[data-login-logout-btn]'));
    expect(asyncApply).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(useAppStore.getState().toastNotifications.some((t) => t.message.includes('已登录成功'))).toBe(false);

    await act(async () => {
      rejectNext(new Error('Request timed out'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(useAppStore.getState().toastNotifications.some((t) => t.kind === 'error' && t.message.includes('超时'))).toBe(true);
    expect(useAppStore.getState().toastNotifications.some((t) => t.message.includes('已登录成功'))).toBe(false);

    // Now resolve cleanly -> emits '已登录成功' and closes
    const resolveApply = vi.fn().mockResolvedValue(undefined);
    rerender(<PlayerSettingsPanelView isOpen onClose={onClose} onApply={resolveApply} />);
    await act(async () => {
      container.querySelector('[data-login-logout-btn]')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().toastNotifications.some((t) => t.kind === 'success' && t.message.includes('已登录成功'))).toBe(true);
  });

  it('DesktopClientHoverTip & notifyDesktopClientDownload invoke commands.openDesktopDownload first and remove dead coming-soon copy', () => {
    expect(DESKTOP_CLIENT_DOWNLOAD_TOAST).not.toContain('即将上线');
    expect(DESKTOP_DOWNLOAD_COMING_SOON_MESSAGE).not.toContain('即将上线');

    const openDownloadSpy = vi.fn();
    useAppStore.getState().registerCommands({ openDesktopDownload: openDownloadSpy });

    notifyDesktopClientDownload(useAppStore.getState().pushToast);
    expect(openDownloadSpy).toHaveBeenCalledTimes(1);

    openDownloadSpy.mockClear();
    const container = mount(
      <DesktopClientHoverTip defaultOpen featureLabel="光追渲染器">
        <button type="button" disabled>光追渲染器</button>
      </DesktopClientHoverTip>,
    );
    const dlBtn =
      document.body.querySelector('[data-desktop-action="download"]') ??
      container.querySelector('[data-desktop-action="download"]');
    click(dlBtn);
    expect(openDownloadSpy).toHaveBeenCalledTimes(1);
  });

  it('QuickGraphicsPopover switches to render-shm on 硬件光追 click and only displays 硬件光追（光追渲染器） when backend is render-shm', () => {
    const switchBackendSpy = vi.fn((id) => {
      useAppStore.getState().setActiveRenderBackendId(id);
    });
    useAppStore.getState().patchCapabilities({ canUseNativeRender: true, localEngineConnected: true });
    useAppStore.getState().setActiveRenderBackendId('three-webgpu');
    useAppStore.getState().registerCommands({ switchRenderBackend: switchBackendSpy });

    const container = mount(<QuickGraphicsPopover onClose={() => {}} defaultRtDetailsOpen />);

    // Even if rayTracing=true while backend is still three-webgpu, badge MUST NOT falsely claim 硬件光追（光追渲染器）
    act(() => {
      useAppStore.getState().patchRenderQuality({ rayTracing: true, simulatedRayTracing: true, planarReflections: true });
    });
    expect(container.querySelector('[data-rt-details-panel]')?.textContent).not.toContain(
      '硬件光追（光追渲染器）',
    );

    // Reset RT to off, click 硬件光追 -> switches backend to render-shm & now shows 硬件光追（光追渲染器）
    act(() => {
      useAppStore.getState().patchRenderQuality({ rayTracing: false, simulatedRayTracing: false, planarReflections: false });
    });
    const hwTab = Array.from(container.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '硬件光追',
    )!;
    click(hwTab);
    expect(switchBackendSpy).toHaveBeenCalledWith('render-shm');
    expect(useAppStore.getState().activeRenderBackendId).toBe('render-shm');
    expect(container.querySelector('[data-rt-details-panel]')?.textContent).toContain(
      '硬件光追（光追渲染器）',
    );
  });

  it('ControlLeaseBanner localizes client kind labels, localizes errors, and never emits a duplicate unconditional success toast', async () => {
    const takeoverSpy = vi.fn().mockResolvedValue(undefined);
    useAppStore.getState().patchCapabilities({ localEngineConnected: true });
    useAppStore.getState().setLease({
      activeControllerClientId: 'client-1',
      activeControllerKind: 'electron',
      activeControllerLabel: 'Unknown',
      isSelfActiveController: false,
      connectedClientsCount: 2,
      leaseEpoch: 1,
    });
    useAppStore.getState().registerCommands({ requestControlTakeover: takeoverSpy });

    const container = mount(<ControlLeaseBanner />);
    expect(container.textContent).toContain('桌面端');
    expect(container.textContent).toContain('其他客户端');
    expect(container.textContent).not.toContain('Electron');
    expect(container.textContent).not.toContain('Unknown');

    // Click takeover -> calls requestControlTakeover WITHOUT emitting duplicate unconditional success toast
    await act(async () => {
      container.querySelector('button')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(takeoverSpy).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().toastNotifications.filter((t) => t.kind === 'success')).toHaveLength(0);

    // Browser label localization + localized error toast on rejection
    const failingTakeover = vi.fn().mockRejectedValue(new Error('WebSocket disconnected'));
    act(() => {
      useAppStore.getState().setLease({
        activeControllerClientId: 'client-2',
        activeControllerKind: 'browser',
        activeControllerLabel: 'Chrome-2',
        isSelfActiveController: false,
        connectedClientsCount: 2,
        leaseEpoch: 2,
      });
      useAppStore.getState().registerCommands({ requestControlTakeover: failingTakeover });
    });
    rerender(<ControlLeaseBanner />);
    expect(container.textContent).toContain('网页端');
    expect(container.textContent).not.toContain('Browser');

    await act(async () => {
      container.querySelector('button')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      useAppStore.getState().toastNotifications.some((t) => t.kind === 'error' && t.message.includes('连接已断开')),
    ).toBe(true);
  });
});

describe('5. Remaining Copy Sweeps (HeatReticleCanvas, RoomMembersAndAdminsSection, IdentityModal, pemCodec, fallbackDictionary)', () => {
  it('localizes HeatReticleCanvas aimbot badge in zh-CN and preserves English in en-US', () => {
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

    mount(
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
    rerender(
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

  it('removes 房主与管理员 from RoomMembersAndAdminsSection tooltips, 您的私钥 from IdentityModal, English errors from pemCodec, and 分享码/算法外设 from fallbackDictionary', () => {
    const members: RoomMemberView[] = [
      {
        peerId: 'p1',
        publicPlayerId: '1000-0000-0001',
        displayName: 'Host',
        role: 0,
        robotId: 3,
        profileId: 'wheel_leg',
        isReady: true,
        isOwner: true,
        isAdmin: true,
        isOnline: true,
        isVerifiedIdentity: true,
        connectionPath: 'local-host',
        rttMs: 0,
        hasLocalEngine: false,
      },
    ];
    const roomHtml = renderToStaticMarkup(
      <RoomMembersAndAdminsSection
        members={members}
        selfPeerId="p1"
        isLocalHost
        isLocalAdmin
        linkBadges={{}}
        remarkDraft=""
        onRemarkDraftChange={() => {}}
        onSaveRemark={() => {}}
        selectedPeerId={null}
        hoveredPeerId={null}
        onSelectPeer={() => {}}
        onHoverPeer={() => {}}
        onToggleAdmin={() => {}}
        onTransferHost={() => {}}
        onKickMember={() => {}}
      />,
    );
    expect(roomHtml).toContain('title="仅移除普通观众"');
    expect(roomHtml).toContain('title="仅移除普通成员"');
    expect(roomHtml).not.toContain('房主与管理员');

    const idHtml = renderToStaticMarkup(
      <I18nProvider language="zh-CN">
        <IdentityModal
          isOpen
          defaultTab="profile"
          identityOverride={{
            version: 1,
            algorithm: 'Ed25519',
            publicPlayerId: '4829-1034-7261',
            displayName: 'PemPilot',
            publicKeyB64: 'pub',
            privateKeyB64: 'priv',
            identityCode:
              '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA==\n-----END PRIVATE KEY-----',
            createdAtIso: '2026-12-25T00:00:00.000Z',
          }}
        />
      </I18nProvider>,
    );
    expect(idHtml).toContain('本机私钥');
    expect(idHtml).not.toContain('您的');

    expect(() =>
      decodePkcs8Pem('-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAAA\n-----END ENCRYPTED PRIVATE KEY-----'),
    ).toThrow(/仅支持未加密的 PKCS#8 私钥/);
    expect(() =>
      decodePkcs8Pem('-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----'),
    ).toThrow(/本机私钥/);
    expect(() => encodePkcs8Pem(new Uint8Array(0))).toThrow(/无法编码空的 PKCS#8 DER/);

    expect(BUILTIN_FALLBACK_ZH['web.lease.subtitle']).not.toContain('算法外设');
    expect(BUILTIN_FALLBACK_ZH['web.lobby.importShareCode']).toBeUndefined();
    expect(BUILTIN_FALLBACK_ZH['web.lobby.shareCodePlaceholder']).toBeUndefined();
    expect(BUILTIN_FALLBACK_ZH['web.room.copyShareCode']).toBeUndefined();
    expect(Object.values(BUILTIN_FALLBACK_ZH).join('\n')).not.toContain('分享码');
  });

  it('DesktopClientActions hides inside Electron shell, opens Releases URL in pure Web, and SystemPreferencesPage localizes cleanly in en-US', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const container = mount(<DesktopClientActions />);
    expect(container.querySelector('[data-web-desktop-actions]')).not.toBeNull();
    expect(container.textContent).toContain('连接本地引擎');
    expect(container.textContent).toContain('下载桌面端');

    click(container.querySelector('[data-desktop-action="download"]'));
    expect(openSpy).toHaveBeenCalledWith(
      DEFAULT_DESKTOP_RELEASES_URL,
      '_blank',
      'noopener,noreferrer',
    );
    expect(
      useAppStore.getState().toastNotifications.some((t) => t.message === DESKTOP_CLIENT_DOWNLOAD_TOAST),
    ).toBe(true);

    // Electron Desktop shell MUST hide DesktopClientActions AND omit browser stamp in MainMenuPanel
    act(() => {
      useAppStore.getState().patchCapabilities({ isElectronShell: true });
    });
    rerender(<DesktopClientActions />);
    expect(container.querySelector('[data-web-desktop-actions]')).toBeNull();

    rerender(<MainMenuPanel />);
    expect(container.querySelector('[data-app-version]')).not.toBeNull();
    expect(container.querySelector('[data-app-browser]')).toBeNull();
    expect(container.querySelector('[data-app-version]')?.textContent).not.toContain('浏览器');
    expect(container.querySelector('[data-web-desktop-actions]')).toBeNull();

    // Pure Web English localization sweep across SystemPreferencesPage General & Network tabs
    act(() => {
      useAppStore.getState().patchCapabilities({ isElectronShell: false });
    });
    rerender(<SystemPreferencesPage onClose={() => {}} defaultTab="general" />, 'en-US');
    expect(container.textContent).toContain('General & Cache');
    expect(container.textContent).toContain('Runtime Logs');
    expect(container.textContent).toContain('Resource Cache');
    expect(container.textContent).toContain('Retention');
    expect(container.textContent).toContain('Size Limit');
    expect(container.textContent).toContain('Clear Cache');

    click(container.querySelector('[data-system-tab="network"]'));
    expect(container.textContent).toContain('Signaling Servers');
    expect(container.textContent).toContain('TURN Relay');
    expect(container.querySelector('[data-system-lan-share-section]')).toBeNull();
    expect(container.querySelector('[data-system-network-status-section]')).toBeNull();
  });
});
