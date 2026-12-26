import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoomDirectoryEntry, RoomMemberView } from '@/contracts';
import {
  bindMultiplayerStoreSync,
  registerRuntimeCommands,
} from '@/app/runtime/RuntimeCommandRegistrar';
import { ArenaPropsDebugger } from '../console/ArenaPropsDebugger';
import { I18nProvider } from '@/i18n';
import { useAppStore } from '@/store';
import {
  ArenaChamferFrame,
  ConnectionPathBadge,
  DualSegmentUsageBar,
  GlobalTopChromeView,
  HudConsole,
  HudRoomPanel,
  OfficialMouseInputStrip,
  PROP_TABS,
  PlayerSettingsPanelView,
  QuickGraphicsPopover,
  QuickSimPopover,
  REFEREE_GRID_ACTIONS,
  SM_THEME,
  buildPropStatePatch,
  computeDualSegmentPercents,
  computeHudScale,
  createInitialPropsConsoleState,
  cycleRuneBladeState,
  deriveHostMigrationStatus,
  formatBackendShortLabel,
  formatConnectionPath,
  getMcuRtfColor,
  trBlChamferClipPath,
} from '../index';
import { SettingsOverlay } from '@/ui/panels/SettingsOverlay';
import { OscilloscopeOverlay } from '@/ui/panels/OscilloscopeOverlay';
import { Vt13Overlay } from '@/ui/panels/Vt13Overlay';
import { IdentityModal } from '@/ui/panels/IdentityModal';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import { SoloSetupPanel } from '@/ui/panels/SoloSetupPanel';
import { SplashView, shouldDisplaySplash } from '@/ui/panels/SplashView';
import { UnifiedMultiplayerLobby } from '@/ui/panels/UnifiedMultiplayerLobby';
import { SettlementOverlay } from '@/ui/hud/SettlementOverlay';
import { ControlHintStrip } from '@/ui/common/ControlHintStrip';
import {
  deriveCanManageRoom,
  derivePenaltyScreenState,
  resolveRobotInputCapabilities,
} from '@/ui/ArenaViewport';
import { APP_BUILD_VERSION } from '@/version';
import { InputAdapter } from '@/input';
import {
  DEFAULT_RENDER_QUALITY,
  exposureEvToMs,
  exposureMsToEv,
  MatchStage,
  type MatchRobotSnapshot,
  type MatchSnapshot,
} from '@/contracts';
import {
  computeImagingExposure,
  WEBGL_EMITTER_OUTPUT_FRAG,
} from '@/render/ThreeJsRenderBackend';
import {
  applyImagingDetailPatch,
  applyImagingPreset,
  applyManualExposure,
  applyQualityPreset,
  applyRayTracingMode,
  getRayTracingMode,
  getRayTracingOptions,
} from '@/ui/settings/graphicsPresetUtils';

function renderWithI18n(node: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(I18nProvider, { language: 'zh-CN', children: node })
  );
}

describe('Arena Theme, Scaling & DualSegmentUsageBar helpers', () => {
  it('generates exact TR+BL 45° chamfer clip-path matching native ChamferFrame.cs', () => {
    expect(trBlChamferClipPath(10)).toBe(
      'polygon(0 0, calc(100% - 10px) 0, 100% 10px, 100% 100%, 10px 100%, 0 calc(100% - 10px))'
    );
    expect(SM_THEME.obsidian).toBe('#070B12');
    expect(SM_THEME.blue).toBe('#00B4D8');
    expect(SM_THEME.red).toBe('#E63946');
    expect(SM_THEME.surface).toBe('rgba(15, 22, 34, 0.80)');
    expect(SM_THEME.surfacePopover).toBe('rgba(11, 18, 31, 0.95)');
  });

  it('computes 1920x1080 responsive HUD scale clamped to [0.5, 2.0]', () => {
    expect(computeHudScale(1920, 1080)).toBeCloseTo(1.0, 5);
    expect(computeHudScale(1280, 720)).toBeCloseTo(1280 / 1920, 5);
    expect(computeHudScale(640, 360)).toBe(0.5);
    expect(computeHudScale(5120, 2880)).toBe(2.0);
    expect(computeHudScale(0, 0)).toBe(1);
  });

  it('clamps DualSegmentUsageBar ratios and shows divider only when total > app', () => {
    const normal = computeDualSegmentPercents(0.35, 0.72);
    expect(normal.appPct).toBeCloseTo(35, 4);
    expect(normal.totalPct).toBeCloseTo(72, 4);
    expect(normal.showDivider).toBe(true);

    // When app > total, total automatically elevates to app
    const inverted = computeDualSegmentPercents(0.65, 0.4);
    expect(inverted.appPct).toBeCloseTo(65, 4);
    expect(inverted.totalPct).toBeCloseTo(65, 4);
    expect(inverted.showDivider).toBe(false);

    // Out-of-range clamping
    const clamped = computeDualSegmentPercents(1.5, -0.2);
    expect(clamped.appPct).toBe(100);
    expect(clamped.totalPct).toBe(100);
    expect(clamped.showDivider).toBe(false);
  });

  it('formats render backend pills and WebRTC connection path badges accurately', () => {
    expect(formatBackendShortLabel('three-webgpu')).toBe('WebGPU');
    expect(formatBackendShortLabel('three-webgl2')).toBe('WebGL2');
    expect(formatBackendShortLabel('simrender-shm')).toBe('本地渲染器');

    expect(formatConnectionPath('lan-direct').shortLabel).toBe('局域网直连');
    expect(formatConnectionPath('ipv6-direct').shortLabel).toBe('IPv6');
    expect(formatConnectionPath('ipv4-stun').shortLabel).toBe('IPv4打洞');
    expect(formatConnectionPath('turn-relay').shortLabel).toBe('TURN');
    expect(formatConnectionPath('offline-lan').shortLabel).toBe('离线LAN');
  });
});

describe('HudConsole 5-Prop Debugger & Referee Grid State Mapping', () => {
  it('defines exact 3x3 native referee actions and 5 official prop tabs', () => {
    expect(REFEREE_GRID_ACTIONS).toHaveLength(9);
    expect(REFEREE_GRID_ACTIONS.map((a) => a.label)).toEqual([
      '进入准备阶段',
      '15s 自检',
      '5s 倒计时',
      '官方暂停',
      '重置比赛',
      '判定胜负',
      '双方黄牌',
      '罚下所有',
      '复活所有',
    ]);
    expect(PROP_TABS.map((t) => t.value)).toEqual([
      'outpost',
      'base',
      'energy',
      'core',
      'station',
    ]);
  });

  it('maps all 5 props including 5-blade bitmasks and 6-DOF tech core joints into RenderPropState', () => {
    const state = createInitialPropsConsoleState();
    state.outpost.red.hp = 420;
    state.outpost.red.owner = 'blue';
    state.base.red.openingPct = 65;
    state.base.red.crownOffsetMm = 140;
    state.energy.team = 'blue';
    state.energy.isLarge = true;
    state.energy.blades = ['locked', 'lit', 'off', 'locked', 'off'];
    state.station.redDoorPct = 80;
    state.core.red.turnDeg = 35;
    state.core.red.shoulderDeg = -20;
    state.core.red.elbowDeg = 45;
    state.core.red.wristDeg = 12;
    state.core.red.yawDeg = -15;
    state.core.red.spinDeg = 90;
    state.core.red.rollDeg = 18;
    state.core.red.liftMm = 180;
    state.core.red.pitchDeg = 60;

    const patch = buildPropStatePatch(state);
    expect(patch.redOutpostHp).toBe(420);
    expect(patch.redOutpostOwner).toBe('blue');
    expect(patch.redBaseOpening).toBeCloseTo(0.65, 5);
    expect(patch.redBaseCrownOffsetMm).toBe(140);
    expect(patch.powerRuneTeam).toBe('blue');
    expect(patch.powerRuneLargeMode).toBe(true);
    // Blade 0 locked (bit 0), blade 1 lit (bit 1), blade 3 locked (bit 3) -> litMask = 0b01011 = 11, lockedMask = 0b01001 = 9
    expect(patch.powerRuneLitMask).toBe(0b01011);
    expect(patch.powerRuneLockedMask).toBe(0b01001);
    expect(patch.powerRuneProgress).toBe(2);
    expect(patch.stationDoorOpenRed).toBeCloseTo(0.8, 5);
    expect(patch.redCoreTurnDeg).toBe(35);
    expect(patch.redCoreJoints).toEqual({
      shoulder: -20,
      elbow: 45,
      wrist: 12,
      yaw: -15,
      spin: 90,
      roll: 18,
      lift: 180,
      pitch: 60,
    });
  });

  it('cycles power rune blades off -> lit -> locked -> off', () => {
    const b0 = createInitialPropsConsoleState().energy.blades;
    const b1 = cycleRuneBladeState(b0, 2); // off -> lit
    expect(b1[2]).toBe('lit');
    const b2 = cycleRuneBladeState(b1, 2); // lit -> locked
    expect(b2[2]).toBe('locked');
    const b3 = cycleRuneBladeState(b2, 2); // locked -> off
    expect(b3[2]).toBe('off');
  });
});

describe('HudRoomPanel Host Migration Derivation', () => {
  const sampleRoom: RoomDirectoryEntry = {
    roomId: 'room-1',
    roomCode: '654321',
    roomName: '华南测试房',
    hostName: 'OriginalHost',
    arenaId: 'rmuc2027_7v7',
    venueId: 'default_studio',
    format: '7V7',
    memberCount: 2,
    maxMembers: 14,
    hasPassword: false,
    allowDirectControl: true,
    source: 'webrtc-public',
    lastSeenMs: Date.now(),
  };

  it('reports healthy original host when owner is online', () => {
    const members: RoomMemberView[] = [
      {
        peerId: 'p1',
        publicPlayerId: '1000-2000-3001',
        displayName: 'OriginalHost',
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
        hasLocalEngine: true,
      },
    ];
    const status = deriveHostMigrationStatus(members, sampleRoom);
    expect(status.isMigrated).toBe(false);
    expect(status.originalHostOnline).toBe(true);
  });

  it('detects acting-host migration when original host goes offline', () => {
    const members: RoomMemberView[] = [
      {
        peerId: 'p1',
        publicPlayerId: '1000-2000-3001',
        displayName: 'OriginalHost',
        role: 0,
        robotId: 3,
        profileId: 'wheel_leg',
        isReady: true,
        isOwner: true,
        isAdmin: true,
        isOnline: false,
        isVerifiedIdentity: true,
        connectionPath: 'turn-relay',
        rttMs: 120,
        hasLocalEngine: true,
      },
      {
        peerId: 'p2',
        publicPlayerId: '1000-2000-3002',
        displayName: 'DeputyAdmin',
        role: 0,
        robotId: 103,
        profileId: 'tunnel_sentry',
        isReady: true,
        isOwner: false,
        isAdmin: true,
        isOnline: true,
        isVerifiedIdentity: true,
        connectionPath: 'lan-direct',
        rttMs: 8,
        hasLocalEngine: false,
      },
    ];
    const status = deriveHostMigrationStatus(members, sampleRoom);
    expect(status.isMigrated).toBe(true);
    expect(status.originalHostOnline).toBe(false);
    expect(status.actingHostName).toBe('DeputyAdmin');
  });
});

describe('SSR Smoke Rendering of Arena Consoles, Popovers, P-Key & Overlays', () => {
  beforeEach(() => {
    useAppStore.getState().resetStore();
  });

  it('renders GlobalTopChromeView, QuickGraphicsPopover and QuickSimPopover cleanly', () => {
    const chromeHtml = renderWithI18n(
      React.createElement(GlobalTopChromeView, { activePopover: 'graphics', inline: true })
    );
    expect(chromeHtml).toContain('战车与操控');
    expect(chromeHtml).toContain('画质');
    expect(chromeHtml).toContain('音频');
    expect(chromeHtml).not.toContain('预览自瞄画面（海康视角）');

    const simHtml = renderWithI18n(
      React.createElement(QuickSimPopover, { onClose: () => {} })
    );
    // Direct control mode: 算法外设 is strictly hidden, parameters categorized into 3 cards,
    // and robot selector omits parenthetical capability tags (可跳跃 / 可折叠).
    expect(simHtml).not.toContain('算法外设');
    expect(simHtml).not.toContain('(可跳跃)');
    expect(simHtml).not.toContain('(可折叠)');
    expect(simHtml).toContain('data-sim-card="drive"');
    expect(simHtml).toContain('直控运动');
    expect(simHtml).toContain('data-sim-card="launcher"');
    expect(simHtml).toContain('发射机构');
    expect(simHtml).toContain('data-sim-card="aim"');
    expect(simHtml).toContain('瞄准设置');
    expect(simHtml).toContain('单片机仿真');
    expect(simHtml).toContain('一键扶正');
    expect(simHtml).not.toContain('simmaster://');

    const gfxHtml = renderWithI18n(
      React.createElement(QuickGraphicsPopover, { onClose: () => {} })
    );
    // Collapsed 成像预设 renders all 4 native presets and ZERO exposure sliders outside 成像细节
    expect(gfxHtml).toContain('直播');
    expect(gfxHtml).toContain('图传');
    expect(gfxHtml).toContain('海康');
    expect(gfxHtml).toContain('自定义');
    expect(gfxHtml).toContain('▸ 成像细节');
    expect(gfxHtml).not.toContain('data-imaging-details-panel');
    expect(gfxHtml).not.toContain('主视角曝光');
    expect(gfxHtml).not.toContain('自瞄曝光');
    expect(gfxHtml).not.toContain('曝光时间');
    expect(gfxHtml).not.toContain('曝光补偿');
    expect(gfxHtml).toContain('本地渲染器');
    expect(gfxHtml).not.toContain('SimRender');
    expect(gfxHtml).not.toContain('场地头顶血条');
    expect(gfxHtml).not.toContain('simmaster://');

    // Expanded 成像细节 for 直播 (clean) shows 自动曝光 + 曝光补偿 (EV) + 色彩 + 灯条辉光
    const liveDetailsHtml = renderWithI18n(
      React.createElement(QuickGraphicsPopover, { onClose: () => {}, defaultImagingDetailsOpen: true })
    );
    expect(liveDetailsHtml).toContain('▾ 成像细节');
    expect(liveDetailsHtml).toContain('data-imaging-details-panel');
    expect(liveDetailsHtml).toContain('自动曝光');
    expect(liveDetailsHtml).toContain('曝光补偿');
    expect(liveDetailsHtml).toContain('EV');
    expect(liveDetailsHtml).toContain('伽玛');
    expect(liveDetailsHtml).toContain('对比度');
    expect(liveDetailsHtml).toContain('饱和度');
    expect(liveDetailsHtml).toContain('色温微调');
    expect(liveDetailsHtml).toContain('色调偏移');
    expect(liveDetailsHtml).toContain('泛光强度');
    expect(liveDetailsHtml).toContain('泛光阈值');
    expect(liveDetailsHtml).not.toContain('曝光时间');
    expect(liveDetailsHtml).not.toContain('>增益<');

    // Switch to 图传 (fpv-link): exact calibrated preset + still shows 曝光补偿 (EV)
    applyImagingPreset(
      'fpv-link',
      useAppStore.getState().renderQuality,
      useAppStore.getState().patchRenderQuality
    );
    expect(useAppStore.getState().renderQuality.mainImaging).toMatchObject({
      ispProfile: 'fpv-link',
      autoExposure: true,
      exposureEv: 0.31,
      temperature: 0.047,
      tint: 0.021,
      gamma: 1.09,
      contrast: 1.045,
      saturation: 1.35,
      bloomStrength: 0.115,
      bloomThreshold: 2.28,
    });
    const fpvDetailsHtml = renderWithI18n(
      React.createElement(QuickGraphicsPopover, {
        onClose: () => {},
        defaultImagingDetailsOpen: true,
        renderQualityOverride: useAppStore.getState().renderQuality,
      })
    );
    expect(fpvDetailsHtml).toContain('自动曝光');
    expect(fpvDetailsHtml).toContain('曝光补偿');
    expect(fpvDetailsHtml).toContain('EV');
    expect(fpvDetailsHtml).not.toContain('曝光时间');

    // Switch to 海康 (hikvision-low-exp): hides 自动曝光, reveals 曝光时间 (0.1–30.0 ms) + 增益 (0–24.0 dB)
    applyImagingPreset(
      'hikvision-low-exp',
      useAppStore.getState().renderQuality,
      useAppStore.getState().patchRenderQuality
    );
    expect(useAppStore.getState().renderQuality.mainImaging).toMatchObject({
      ispProfile: 'hikvision-low-exp',
      autoExposure: false,
      exposureMs: 2.0,
      gainDb: 0.0,
      exposureEv: -3.0,
      temperature: 0.0,
      tint: 0.0,
      gamma: 1.0,
      contrast: 1.0,
      saturation: 1.0,
      bloomStrength: 0.035,
      bloomThreshold: 2.55,
    });
    const hikDetailsHtml = renderWithI18n(
      React.createElement(QuickGraphicsPopover, {
        onClose: () => {},
        defaultImagingDetailsOpen: true,
        renderQualityOverride: useAppStore.getState().renderQuality,
      })
    );
    expect(hikDetailsHtml).not.toContain('自动曝光');
    expect(hikDetailsHtml).not.toContain('曝光补偿');
    expect(hikDetailsHtml).toContain('曝光时间');
    expect(hikDetailsHtml).toContain('min="0.1"');
    expect(hikDetailsHtml).toContain('max="30"');
    expect(hikDetailsHtml).toContain('ms');
    expect(hikDetailsHtml).toContain('增益');
    expect(hikDetailsHtml).toContain('min="0"');
    expect(hikDetailsHtml).toContain('max="24"');
    expect(hikDetailsHtml).toContain('dB');

    // Editing exposureMs / gainDb while in 海康 preserves ispProfile === 'hikvision-low-exp' & syncs aimbotImaging
    applyManualExposure(
      { exposureMs: 4.0, gainDb: 6.0 },
      useAppStore.getState().renderQuality,
      useAppStore.getState().patchRenderQuality
    );
    expect(useAppStore.getState().renderQuality.mainImaging.ispProfile).toBe('hikvision-low-exp');
    expect(useAppStore.getState().renderQuality.mainImaging.exposureMs).toBe(4.0);
    expect(useAppStore.getState().renderQuality.mainImaging.gainDb).toBe(6.0);
    expect(useAppStore.getState().renderQuality.aimbotImaging.exposureMs).toBe(4.0);
    expect(useAppStore.getState().renderQuality.aimbotImaging.gainDb).toBe(6.0);
    expect(useAppStore.getState().renderQuality.aimbotExposureMs).toBe(4.0);

    // Editing color/bloom detail flips ispProfile to 'custom'
    applyImagingDetailPatch(
      { saturation: 1.25 },
      useAppStore.getState().renderQuality,
      useAppStore.getState().patchRenderQuality
    );
    expect(useAppStore.getState().renderQuality.mainImaging.ispProfile).toBe('custom');
    expect(useAppStore.getState().renderQuality.mainImaging.saturation).toBe(1.25);

    // Verify exposure conversion & unified WebGL2/WebGPU ISP shader alignment
    expect(exposureMsToEv(2.0, 0)).toBe(-3);
    expect(exposureEvToMs(-3.0)).toBe(2);
    expect(exposureEvToMs(-20.0)).toBe(0.1);
    expect(exposureEvToMs(10.0)).toBe(30);
    expect(computeImagingExposure(DEFAULT_RENDER_QUALITY.mainImaging)).toBeCloseTo(1.0, 5);
    expect(computeImagingExposure(DEFAULT_RENDER_QUALITY.aimbotImaging)).toBeCloseTo(0.125, 5);
    expect(WEBGL_EMITTER_OUTPUT_FRAG).toContain('uniform float uTemperature;');
    expect(WEBGL_EMITTER_OUTPUT_FRAG).toContain('uniform float uTint;');
    expect(WEBGL_EMITTER_OUTPUT_FRAG).toContain('uniform float uExposure;');
    expect(WEBGL_EMITTER_OUTPUT_FRAG).toContain('uniform float uGamma;');
    expect(WEBGL_EMITTER_OUTPUT_FRAG).toContain('uniform float uSaturation;');
    expect(WEBGL_EMITTER_OUTPUT_FRAG).toContain('uniform float uContrast;');
    useAppStore.getState().resetStore();
  });

  it('renders HudRoomPanel, HudConsole, OfficialMouseInputStrip & PlayerSettingsPanelView', () => {
    const roomHtml = renderWithI18n(React.createElement(HudRoomPanel, { inline: true }));
    expect(roomHtml).toContain('单机 ·');
    expect(roomHtml).toContain('参战 1 / 观战 0');

    const refConsoleHtml = renderWithI18n(
      React.createElement(HudConsole, { defaultTab: 'referee' })
    );
    expect(refConsoleHtml).toContain('裁判操作');
    expect(refConsoleHtml).toContain('进入准备阶段');
    expect(refConsoleHtml).toContain('15s 自检');
    expect(refConsoleHtml).toContain('5s 倒计时');
    expect(refConsoleHtml).toContain('官方暂停');
    expect(refConsoleHtml).toContain('重置比赛');
    expect(refConsoleHtml).toContain('判定胜负');
    expect(refConsoleHtml).toContain('双方黄牌');
    expect(refConsoleHtml).toContain('罚下所有');
    expect(refConsoleHtml).toContain('复活所有');
    expect(refConsoleHtml).not.toContain('data-verdict-menu');

    const verdictOpenHtml = renderWithI18n(
      React.createElement(HudConsole, { defaultTab: 'referee', defaultVerdictOpen: true })
    );
    expect(verdictOpenHtml).toContain('data-verdict-menu');
    expect(verdictOpenHtml).toContain('判红胜');
    expect(verdictOpenHtml).toContain('判蓝胜');
    expect(verdictOpenHtml).toContain('判平局');

    const propsConsoleHtml = renderWithI18n(
      React.createElement(HudConsole, { defaultTab: 'props' })
    );
    expect(propsConsoleHtml).toContain('前哨站');
    expect(propsConsoleHtml).toContain('科技核心');
    expect(propsConsoleHtml).toContain('飞镖站');

    const collapsedHtml = renderWithI18n(
      React.createElement(HudConsole, { defaultCollapsed: true })
    );
    expect(collapsedHtml).toContain('«');

    const mouseHtml = renderWithI18n(
      React.createElement(OfficialMouseInputStrip, {
        leftHeld: true,
        rightHeld: true,
        pointerCaptured: true,
        autoAimLocked: true,
        autoAimTargetLabel: 'R3',
      })
    );
    expect(mouseHtml).toContain('视角已捕获');
    expect(mouseHtml).toContain('锁定 R3');

    const pPanelHtml = renderWithI18n(
      React.createElement(PlayerSettingsPanelView, { isOpen: true, onClose: () => {} })
    );
    expect(pPanelHtml).toContain('设置面板');
    expect(pPanelHtml).toContain('一键重置');
    expect(pPanelHtml).toContain('P键关闭面板');
    expect(pPanelHtml).toContain('data-login-seat-select');
    expect(pPanelHtml).toContain('data-login-logout-btn');
    expect(pPanelHtml).toContain('性能设置');
    expect(pPanelHtml).toContain('图传解码方式');
    expect(pPanelHtml).toContain('硬件设置/图形设置');
    expect(pPanelHtml).toContain('UI 设置/操作设置');
    expect(pPanelHtml).toContain('键鼠控制指令来源');
    expect(pPanelHtml).toContain('图传USB口');
    expect(pPanelHtml).not.toContain('阵营与席位');
    expect(pPanelHtml).not.toContain('战车机型');
    expect(pPanelHtml).not.toContain('simmaster://');
  });

  it('renders lean Arena ESC confirm, standalone System page, 2-tab OscilloscopeOverlay, Vt13Overlay & IdentityModal', () => {
    const escHtml = renderWithI18n(
      React.createElement(SettingsOverlay, { isOpen: true, screen: 'arena' })
    );
    expect(escHtml).toContain('返回主菜单');
    expect(escHtml).toContain('确认返回');
    expect(escHtml).not.toContain('继续仿真');
    expect(escHtml).not.toContain('实时示波器');
    expect(escHtml).not.toContain('VT13 遥控器');

    const systemPageHtml = renderWithI18n(
      React.createElement(SettingsOverlay, { isOpen: true, screen: 'menu' })
    );
    expect(systemPageHtml).toContain('界面语言');
    expect(systemPageHtml).toContain('跟随系统');
    expect(systemPageHtml).toContain('简体中文');
    expect(systemPageHtml).toContain('English');
    expect(systemPageHtml).toContain('离线资产');
    expect(systemPageHtml).toContain('清空全部网页缓存');
    expect(systemPageHtml).not.toContain('资产源地址');
    expect(systemPageHtml).not.toContain('simmaster://');

    const scopeHtml = renderWithI18n(
      React.createElement(OscilloscopeOverlay, { isOpen: true })
    );
    expect(scopeHtml).toContain('实时波形');
    expect(scopeHtml).toContain('3D 位置指示');
    expect(scopeHtml).not.toContain('外设与链路');

    const vt13Html = renderWithI18n(React.createElement(Vt13Overlay, { isOpen: true }));
    expect(vt13Html).toContain('VT13 遥控器');
    expect(vt13Html).toContain('data-vt13-svg');
    expect(vt13Html).toContain('viewBox="0 0 432 288"');
    expect(vt13Html).toContain('data-vt13-control="stick_left"');
    expect(vt13Html).toContain('data-vt13-control="stick_right"');
    expect(vt13Html).toContain('data-vt13-control="wheel_track"');
    expect(vt13Html).toContain('data-vt13-control="btn_Trigger"');
    expect(vt13Html).toContain('data-vt13-control="btn_Fn1"');
    expect(vt13Html).toContain('data-vt13-control="btn_Fn2"');
    expect(vt13Html).toContain('data-vt13-control="btn_Pause"');
    expect(vt13Html).toContain('data-vt13-control="btn_power"');
    expect(vt13Html).toContain('data-vt13-control="mode_C"');
    expect(vt13Html).toContain('data-vt13-control="mode_N"');
    expect(vt13Html).toContain('data-vt13-control="mode_S"');
    // Pure hardware remote body: zero virtual WASD keycap grid and zero numeric channel/scale footer
    expect(vt13Html).not.toContain('key_W');
    expect(vt13Html).not.toContain('>Shift<');
    expect(vt13Html).not.toContain('>Ctrl<');
    expect(vt13Html).not.toContain('L: 0.00');
    expect(vt13Html).not.toContain('R: 0.00');
    expect(vt13Html).not.toContain('拨轮:');
    expect(vt13Html).not.toContain('挡位:');

    const idHtml = renderWithI18n(React.createElement(IdentityModal, { isOpen: true }));
    expect(idHtml).toContain('data-identity-modal');

    const idImportHtml = renderWithI18n(
      React.createElement(IdentityModal, { isOpen: true, defaultTab: 'import' })
    );
    expect(idImportHtml).toContain('选择 .pem 文件');
    expect(idImportHtml).toContain('data-pem-dropzone');
    expect(idImportHtml).not.toContain('旧版');
    expect(idImportHtml).not.toContain('SMID-1');

    const idProfileHtml = renderWithI18n(
      React.createElement(IdentityModal, {
        isOpen: true,
        defaultTab: 'profile',
        identityOverride: {
          version: 1,
          algorithm: 'Ed25519',
          publicPlayerId: '4829-1034-7261',
          displayName: 'PemPilot',
          publicKeyB64: 'pub',
          privateKeyB64: 'priv',
          identityCode:
            '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA==\n-----END PRIVATE KEY-----',
          createdAtIso: '2026-12-25T00:00:00.000Z',
        },
      })
    );
    expect(idProfileHtml).toContain('4829-1034-7261');
    expect(idProfileHtml).toContain('复制 PEM 私钥');
    expect(idProfileHtml).toContain('下载 .pem 备份');
    expect(idProfileHtml).toContain('该文件/文本为您的');
    expect(idProfileHtml).toContain('私钥');
    expect(idProfileHtml).toContain('删除本机身份');

    const barHtml = renderWithI18n(
      React.createElement(
        ArenaChamferFrame,
        { showBrackets: true },
        React.createElement(DualSegmentUsageBar, { appRatio: 0.4, totalRatio: 0.8, label: 'CPU' }),
        React.createElement(ConnectionPathBadge, { path: 'ipv6-direct' })
      )
    );
    expect(barHtml).toContain('CPU');
    expect(barHtml).toContain('IPv6 直连');
  });

  it('renders MainMenuPanel, SoloSetupPanel & UnifiedMultiplayerLobby with GlobalTopChromeView and clean native copy', () => {
    const mainMenuHtml = renderWithI18n(React.createElement(MainMenuPanel));
    expect(mainMenuHtml).toContain('data-global-top-chrome');
    expect(mainMenuHtml).toContain('ROBOMASTER');
    expect(mainMenuHtml).toContain('开始比赛');
    expect(mainMenuHtml).toContain('加入比赛');
    expect(mainMenuHtml).toContain('系统设置');
    expect(mainMenuHtml).not.toContain('战车与操控');
    expect(mainMenuHtml).not.toContain('导入战车');
    expect(mainMenuHtml).not.toContain('语言切换');
    expect(mainMenuHtml).not.toContain('simmaster://');
    const escapedVer = APP_BUILD_VERSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect(mainMenuHtml.match(new RegExp(escapedVer, 'g'))).toHaveLength(1);
    // Left scrim must never apply backdrop-blur onto the live 3D arena canvas
    const scrimMatch = mainMenuHtml.match(/<div[^>]*data-main-menu-scrim[^>]*>/);
    expect(scrimMatch?.[0]).toBeTruthy();
    expect(scrimMatch?.[0]).not.toContain('backdrop-blur');

    // Even when local engine is connected, version string appears strictly once (bottom-left)
    useAppStore.getState().patchCapabilities({ localEngineConnected: true });
    const connectedMenuHtml = renderWithI18n(React.createElement(MainMenuPanel));
    expect(connectedMenuHtml.match(new RegExp(escapedVer, 'g'))).toHaveLength(1);
    useAppStore.getState().resetStore();

    const soloHtml = renderWithI18n(React.createElement(SoloSetupPanel));
    expect(soloHtml).toContain('data-global-top-chrome');
    expect(soloHtml).toContain('开始比赛');
    expect(soloHtml).toContain('data-start-match-minimap-preview');
    expect(soloHtml).not.toContain('场馆环境');
    expect(soloHtml).not.toContain('初始战车与操控');

    const lobbyHtml = renderWithI18n(React.createElement(UnifiedMultiplayerLobby));
    expect(lobbyHtml).toContain('data-global-top-chrome');
    expect(lobbyHtml).toContain('加入比赛');
    expect(lobbyHtml).toContain('主菜单');
    expect(lobbyHtml).not.toContain('返回主菜单');
    expect(lobbyHtml).not.toContain('6 位房间号快速加入');
    expect(lobbyHtml.match(/创建房间/g)).toHaveLength(1);
    expect(lobbyHtml.match(/刷新列表/g)).toHaveLength(1);
  });

  it('renders SplashView telemetry on cold boot, suppresses on skipSplash, and renders SettlementOverlay at z-[95]', () => {
    const coldSplashHtml = renderWithI18n(
      React.createElement(SplashView, {
        bootDecision: {
          mode: 'cold-boot',
          skipSplash: false,
          reason: 'no-prior-state',
          fallbackScreen: 'menu',
          manifestHash: 'mf2-abc',
        },
        progress: {
          phaseLabel: '正在装配 3D 赛场...',
          bundleId: 'arena_rmuc2027_7v7',
          currentFile: 'arenas/rmuc2027_7v7/field.glb',
          downloadedBytes: 28 * 1024 * 1024,
          totalBytes: 28 * 1024 * 1024,
          percent: 96,
          speedBytesPerSec: 0,
          cachedFileCount: 63,
          totalFileCount: 63,
          updatedFileCount: 0,
          isBlocking: true,
          canCancel: false,
          error: null,
        },
      }),
    );
    expect(coldSplashHtml).toContain('正在装配 3D 赛场...');
    expect(coldSplashHtml).toContain('96%');
    expect(coldSplashHtml).toContain('3D 装配中');
    expect(coldSplashHtml).toContain('缓存命中 63/63');

    // Zero-splash instant-restore MUST never render SplashView
    expect(
      shouldDisplaySplash(
        {
          mode: 'instant-restore',
          skipSplash: true,
          targetState: {
            schemaVersion: 2,
            appVersion: '0.13.0',
            manifestHash: 'mf2-abc',
            savedAtMs: Date.now(),
            screen: 'menu',
            arenaId: 'rmuc2027_7v7',
            venueId: 'default_studio',
            selectedProfileId: 'wheel_leg',
            selectedTeam: 'red',
            selectedRobotId: 3,
            controlSource: 'direct',
            cameraMode: 3,
            hadCompletedInitialLoad: true,
          },
          manifestHash: 'mf2-abc',
        },
        {
          phaseLabel: '加载核心资源',
          bundleId: 'core',
          currentFile: '',
          downloadedBytes: 0,
          totalBytes: 0,
          percent: 50,
          speedBytesPerSec: 0,
          cachedFileCount: 0,
          totalFileCount: 1,
          updatedFileCount: 0,
          isBlocking: true,
          canCancel: false,
          error: null,
        },
      ),
    ).toBe(false);

    // SettlementOverlay sits at z-[95] (strictly above TopChrome z-35 & ToastStack z-[90])
    const settlementSnap: MatchSnapshot = {
      sequence: 1,
      resetSequence: 0,
      arenaId: 'rmuc2027_7v7',
      stage: MatchStage.Settlement,
      phaseRemainingSeconds: 0,
      elapsedSeconds: 120,
      redGold: 500,
      blueGold: 400,
      redBaseHp: 5000,
      blueBaseHp: 0,
      redOutpostHp: 1500,
      blueOutpostHp: 0,
      redScore: 1,
      blueScore: 0,
      redControl: 60,
      blueControl: 40,
      winnerTeam: 1,
      winReasonCode: 1,
      currentRound: 1,
      totalRounds: 1,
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
      muzzleSpeedMps: 25,
    };
    const settlementHtml = renderWithI18n(
      React.createElement(SettlementOverlay, {
        snapshot: settlementSnap,
        viewerTeam: 'red',
        stageOverride: 2,
      }),
    );
    expect(settlementHtml).toContain('z-[95]');
    expect(settlementHtml).toContain('data-settlement-overlay');
  });

  it('wires robot capabilities to InputAdapter (no fold leak on wheel_leg, clean fold/unfold on tunnel_sentry) and derives Yellow/Red penalty states', () => {
    const catalog = useAppStore.getState().robotCatalog;
    const wheelCaps = resolveRobotInputCapabilities(catalog, 'wheel_leg');
    const tunnelCaps = resolveRobotInputCapabilities(catalog, 'tunnel_sentry');
    expect(wheelCaps).toEqual({ canJump: true, hasFold: false, hasLegs: true });
    expect(tunnelCaps).toEqual({ canJump: false, hasFold: true, hasLegs: false });

    const foldEvents: boolean[] = [];
    const adapter = new InputAdapter({
      initialCameraMode: 1,
      isLoggedInPlayer: true,
      robotActiveOnline: true,
      allowDirectDrive: true,
      robotCapabilities: wheelCaps,
      callbacks: { onFoldChange: (v) => foldEvents.push(v) },
    });

    // On wheel_leg, KeyE triggers jump and MUST NOT latch wantFold or fire onFoldChange
    adapter.injectKeyDown('KeyE');
    const wheelPoll = adapter.poll(1 / 60);
    expect(wheelPoll.jump).toBe(true);
    expect(wheelPoll.wantFold).toBe(false);
    expect(adapter.getWantFold()).toBe(false);
    expect(foldEvents).toEqual([]);
    adapter.injectKeyUp('KeyE');

    // Switch to tunnel_sentry + reset latched state -> KeyE folds, KeyQ unfolds cleanly
    adapter.setRobotCapabilities(tunnelCaps);
    adapter.setWantFold(false);
    adapter.injectKeyDown('KeyE');
    expect(adapter.getWantFold()).toBe(true);
    expect(foldEvents).toEqual([true]);
    adapter.injectKeyUp('KeyE');
    adapter.injectKeyDown('KeyQ');
    expect(adapter.getWantFold()).toBe(false);
    expect(foldEvents).toEqual([true, false]);

    // Yellow Card 5s block and Red Card ejection derivation
    const baseRobot: MatchRobotSnapshot = {
      robotId: 3,
      team: 'red',
      profileId: 'wheel_leg',
      hp: 170,
      maxHp: 200,
      level: 1,
      experience: 0,
      ammoRemaining: 20,
      ammoReserve: 100,
      currentHeat: 0,
      heatLimit: 100,
      coolingRate: 20,
      chassisPowerWatts: 0,
      chassisPowerLimitWatts: 50,
      superCapEnergyRatio: 1,
      chassisCutSeconds: 0,
      overpowerRemainingSeconds: 0,
      respawnRemainingSeconds: 0,
      respawnTotalSeconds: 0,
      invulnerableSeconds: 0,
      weaknessRemainingSeconds: 0,
      fireLockRemainingSeconds: 0,
      isAlive: true,
      isOnline: true,
      isDisabled: false,
      isHeatLocked: false,
      isRedCardEjected: false,
      yellowCards: 1,
      inSupplyZone: false,
      damageDealt: 0,
      kills: 0,
      rfidMask1: 0,
      rfidMask2: 0,
      buffs: [],
    };
    expect(derivePenaltyScreenState(baseRobot)).toBeNull();
    expect(
      derivePenaltyScreenState({ ...baseRobot, screenBlockSeconds: 5.0 }),
    ).toMatchObject({ kind: 'yellow', penaltyPercent: 15, remainingSeconds: 5.0, offenderLabel: 'R3' });
    expect(
      derivePenaltyScreenState({ ...baseRobot, isRedCardEjected: true }),
    ).toMatchObject({ kind: 'red', penaltyPercent: 100, offenderLabel: 'R3' });
  });

  it('renders persistent arena oscilloscope chip and MCU-only VT13 chip in ControlHintStrip while forwarding VT13 state', () => {
    // Pre-arena menu must not show oscilloscope or VT13 chips
    const menuStripHtml = renderWithI18n(
      React.createElement(ControlHintStrip, { context: 'menu' }),
    );
    expect(menuStripHtml).not.toContain('data-hint-chip="oscilloscope"');
    expect(menuStripHtml).not.toContain('data-hint-chip="vt13"');

    // Direct-control arena player: shows [F9] 示波器, hides [F10] VT13 遥控器
    const directPlayerHtml = renderWithI18n(
      React.createElement(ControlHintStrip, {
        context: 'arena',
        cameraMode: 1,
        isSpectator: false,
        isMcuMode: false,
        oscilloscopeOpen: false,
        vt13Open: false,
      }),
    );
    expect(directPlayerHtml).toContain('h-[36px]');
    expect(directPlayerHtml).toContain('data-hint-chip="oscilloscope"');
    expect(directPlayerHtml).toContain('F9');
    expect(directPlayerHtml).toContain('示波器');
    expect(directPlayerHtml).not.toContain('data-hint-chip="vt13"');
    expect(directPlayerHtml).not.toContain('VT13 遥控器');

    // Direct-control arena spectator: still shows [F9] 示波器, hides VT13
    const directSpectatorHtml = renderWithI18n(
      React.createElement(ControlHintStrip, {
        context: 'arena',
        cameraMode: 3,
        isSpectator: true,
        isMcuMode: false,
      }),
    );
    expect(directSpectatorHtml).toContain('data-hint-chip="oscilloscope"');
    expect(directSpectatorHtml).not.toContain('data-hint-chip="vt13"');

    // MCU simulation arena mode: reveals [F10] VT13 遥控器 alongside [F9] 示波器
    const mcuArenaHtml = renderWithI18n(
      React.createElement(ControlHintStrip, {
        context: 'arena',
        cameraMode: 1,
        isSpectator: false,
        isMcuMode: true,
        oscilloscopeOpen: true,
        vt13Open: true,
      }),
    );
    expect(mcuArenaHtml).toContain('data-hint-chip="oscilloscope"');
    expect(mcuArenaHtml).toContain('data-hint-chip="vt13"');
    expect(mcuArenaHtml).toContain('F10');
    expect(mcuArenaHtml).toContain('VT13 遥控器');

    // Verify Vt13 state updates forward cleanly into commands.onVt13Input
    let forwardedMode: string | null = null;
    let forwardedLeftX = 0;
    useAppStore.getState().registerCommands({
      onVt13Input: (st) => {
        forwardedMode = st.modeSwitch;
        forwardedLeftX = st.leftX;
      },
    });
    useAppStore.getState().patchVt13State({ modeSwitch: 'S', leftX: 0.75 });
    expect(forwardedMode).toBe('S');
    expect(forwardedLeftX).toBe(0.75);
  });

  it('fixes P0-2/P0-3/P0-4/P0-6: data-driven fold capability, room management gating, real camera rate fallback, and adaptive hints', () => {
    // 1. P0-2: QuickSimPopover renders native "游戏直控", spinTopCw, separate fold/unfold for tunnel_sentry, and leg stances for wheel_leg
    const tunnelPopoverHtml = renderWithI18n(
      React.createElement(QuickSimPopover, {
        onClose: () => {},
        profileIdOverride: 'tunnel_sentry',
      }),
    );
    expect(tunnelPopoverHtml).toContain('游戏直控');
    expect(tunnelPopoverHtml).not.toContain('键鼠直控');
    expect(tunnelPopoverHtml).toContain('逆时针小陀螺');
    expect(tunnelPopoverHtml).toContain('顺时针小陀螺');
    expect(tunnelPopoverHtml).toContain('data-keybind-cap="spinTopCw"');
    expect(tunnelPopoverHtml).toContain('data-keybind-cap="fold"');
    expect(tunnelPopoverHtml).toContain('data-keybind-cap="unfold"');
    expect(tunnelPopoverHtml).not.toContain('>跳跃<');
    expect(tunnelPopoverHtml).not.toContain('低腿姿');

    const wheelPopoverHtml = renderWithI18n(
      React.createElement(QuickSimPopover, {
        onClose: () => {},
        profileIdOverride: 'wheel_leg',
      }),
    );
    expect(wheelPopoverHtml).toContain('>跳跃<');
    expect(wheelPopoverHtml).toContain('低腿姿');
    expect(wheelPopoverHtml).toContain('中腿姿');
    expect(wheelPopoverHtml).toContain('高腿姿');
    expect(wheelPopoverHtml).toContain('data-keybind-cap="legLow"');
    expect(wheelPopoverHtml).toContain('data-keybind-cap="legMiddle"');
    expect(wheelPopoverHtml).toContain('data-keybind-cap="legHigh"');
    expect(wheelPopoverHtml).not.toContain('data-keybind-cap="fold"');

    // PlayerSettingsPanelView matches native 1:1 (no misplaced vehicle-type cards) and NO fake 24.0 Mbps when idle
    const pPanelIdleHtml = renderWithI18n(
      React.createElement(PlayerSettingsPanelView, { isOpen: true, onClose: () => {} }),
    );
    expect(pPanelIdleHtml).toContain('data-login-seat-select');
    expect(pPanelIdleHtml).not.toContain('24.0 Mbps');
    expect(pPanelIdleHtml).toContain('>-<');

    const liveSensors = {
      ...useAppStore.getState().sensorsStatus,
      enabled: true,
      cameraBandwidthMbps: 18.4,
    };
    const pPanelLiveHtml = renderWithI18n(
      React.createElement(PlayerSettingsPanelView, {
        isOpen: true,
        onClose: () => {},
        sensorsStatusOverride: liveSensors,
      }),
    );
    expect(pPanelLiveHtml).toContain('18.4 Mbps');

    // 2. P0-3: deriveCanManageRoom enforces solo=true, host/actingHost=true, guest=false
    const room: RoomDirectoryEntry = {
      roomId: 'r-1',
      roomCode: '123456',
      roomName: 'Test Room',
      hostName: 'Host',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      format: '7V7',
      memberCount: 2,
      maxMembers: 14,
      hasPassword: false,
      allowDirectControl: true,
      source: 'webrtc-public',
      lastSeenMs: Date.now(),
    };
    const members: RoomMemberView[] = [
      {
        peerId: 'p-host',
        publicPlayerId: '1111-2222-3333',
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
        isActingHost: true,
      },
      {
        peerId: 'p-guest',
        publicPlayerId: '4444-5555-6666',
        displayName: 'Guest',
        role: 0,
        robotId: 103,
        profileId: 'tunnel_sentry',
        isReady: true,
        isOwner: false,
        isAdmin: false,
        isOnline: true,
        isVerifiedIdentity: true,
        connectionPath: 'ipv4-stun',
        rttMs: 22,
        hasLocalEngine: false,
        isActingHost: false,
      },
    ];

    expect(
      deriveCanManageRoom({
        currentRoom: null,
        roomMembers: [],
        hostMigration: null,
        localPublicPlayerId: null,
      }),
    ).toBe(true);
    expect(
      deriveCanManageRoom({
        currentRoom: room,
        roomMembers: members,
        hostMigration: null,
        localPublicPlayerId: '1111-2222-3333',
      }),
    ).toBe(true);
    expect(
      deriveCanManageRoom({
        currentRoom: room,
        roomMembers: members,
        hostMigration: null,
        localPublicPlayerId: '4444-5555-6666',
      }),
    ).toBe(false);
    expect(
      deriveCanManageRoom({
        currentRoom: room,
        roomMembers: members,
        hostMigration: {
          originalHostPublicId: '1111-2222-3333',
          originalHostPeerId: 'p-host',
          actingHostPeerId: 'p-guest',
          actingHostPublicId: '4444-5555-6666',
          authorityEpoch: 2,
          status: 'migrated',
          unreachablePeerIds: [],
          lastEventMessage: null,
          lastTransitionAtMs: Date.now(),
        },
        localPublicPlayerId: '4444-5555-6666',
      }),
    ).toBe(true);

    // 3. P0-6: Splash ControlHintStrip removes dead [R], Arena strip adapts to robot capabilities
    const splashStripHtml = renderWithI18n(
      React.createElement(ControlHintStrip, { context: 'splash' }),
    );
    expect(splashStripHtml).not.toContain('就绪后接入赛场');

    const wheelStripHtml = renderWithI18n(
      React.createElement(ControlHintStrip, {
        context: 'arena',
        cameraMode: 1,
        isSpectator: false,
        canJump: true,
        hasFold: false,
        hasLegs: true,
      }),
    );
    expect(wheelStripHtml).toContain('跳跃');
    expect(wheelStripHtml).toContain('腿高');
    expect(wheelStripHtml).not.toContain('折叠');
    expect(wheelStripHtml).not.toContain('展开');

    const tunnelStripHtml = renderWithI18n(
      React.createElement(ControlHintStrip, {
        context: 'arena',
        cameraMode: 1,
        isSpectator: false,
        canJump: false,
        hasFold: true,
        hasLegs: false,
      }),
    );
    expect(tunnelStripHtml).toContain('折叠');
    expect(tunnelStripHtml).toContain('展开');
    expect(tunnelStripHtml).not.toContain('跳跃');
    expect(tunnelStripHtml).not.toContain('腿高');
  });

  it('renders MCU QuickSimPopover sensors/firmware/faults/online-count/GDB and GlobalTopChromeView RTF color thresholds accurately', () => {
    expect(getMcuRtfColor(1.0)).toBe(SM_THEME.greenBright);
    expect(getMcuRtfColor(0.95)).toBe(SM_THEME.greenBright);
    expect(getMcuRtfColor(0.94)).toBe(SM_THEME.amber);
    expect(getMcuRtfColor(0.6)).toBe(SM_THEME.amber);
    expect(getMcuRtfColor(0.59)).toBe(SM_THEME.red);
    expect(getMcuRtfColor(0)).toBe(SM_THEME.red);

    const mcuCaps = {
      localEngineConnected: true,
      canRunRenodeMcu: true,
      canBridgeWslSensors: true,
    };
    const boards = [
      {
        boardId: 'up',
        boardName: '云台 C 板',
        role: 'stm32f407',
        firmwarePath: 'C:\\robots\\wheel_leg\\up.elf',
        running: true,
        simSpeedRatio: 0.78, // amber (0.60..0.95)
        mips: 45,
        gdbPort: 0, // disabled -> MUST hide ":0"
        gdbConnected: false,
        canTxRateHz: 500,
        canRxRateHz: 500,
        uartTxBytes: 0,
        uartRxBytes: 0,
        faultText: null,
      },
      {
        boardId: 'down',
        boardName: '底盘 C 板',
        role: 'stm32f407',
        firmwarePath: 'C:\\robots\\wheel_leg\\down.elf',
        running: false,
        simSpeedRatio: 0.42, // red (< 0.60)
        mips: 45,
        gdbPort: 3333, // enabled -> shows GDB:3333
        gdbConnected: true,
        canTxRateHz: 0,
        canRxRateHz: 0,
        uartTxBytes: 0,
        uartRxBytes: 0,
        faultText: 'Invalid ELF32 header',
      },
    ];

    const mcuPopoverHtml = renderWithI18n(
      React.createElement(QuickSimPopover, {
        onClose: () => {},
        controlSourceOverride: 'mcu',
        capabilitiesOverride: mcuCaps,
        mcuBoardsOverride: boards,
      }),
    );
    // 算法外设 visible ONLY in MCU mode + categorized MCU parameter cards with protocol-backed Supply Voltage (no fake battery resistance slider)
    expect(mcuPopoverHtml).toContain('算法外设');
    expect(mcuPopoverHtml).toContain('data-sim-card="mcu-energy"');
    expect(mcuPopoverHtml).toContain('底盘与能源');
    expect(mcuPopoverHtml).toContain('供电电压');
    expect(mcuPopoverHtml).not.toContain('电池内阻');
    expect(mcuPopoverHtml).toContain('data-sim-card="mcu-spread"');
    expect(mcuPopoverHtml).toContain('弹道散布');
    // Online boards counted via boards.filter(b => b.running).length (1 of 2 running)
    expect(mcuPopoverHtml).toContain('1 板在线');
    expect(mcuPopoverHtml).not.toContain('2 板在线');
    // GDB hides ":0" when port <= 0, shows GDB:3333 when active
    expect(mcuPopoverHtml).not.toContain('GDB:0');
    expect(mcuPopoverHtml).toContain('GDB:3333');
    // Firmware actions & fault text displayed clearly
    expect(mcuPopoverHtml).toContain('data-mcu-flash-btn="up"');
    expect(mcuPopoverHtml).toContain('data-mcu-restore-btn="up"');
    expect(mcuPopoverHtml).toContain('data-mcu-clear-storage-btn="up"');
    expect(mcuPopoverHtml).toContain('data-mcu-board-fault="down"');
    expect(mcuPopoverHtml).toContain('Invalid ELF32 header');
    // RTF colors applied accurately (0.78 -> amber, 0.42 -> red)
    expect(mcuPopoverHtml).toContain(SM_THEME.amber);
    expect(mcuPopoverHtml).toContain(SM_THEME.red);

    // GlobalTopChromeView RTF badge reflects live threshold color
    const amberChromeHtml = renderWithI18n(
      React.createElement(GlobalTopChromeView, {
        inline: true,
        controlSourceOverride: 'mcu',
        mcuBoardsOverride: boards,
      }),
    );
    expect(amberChromeHtml).toContain('0.78×');
    expect(amberChromeHtml).toContain(`color:${SM_THEME.amber}`);

    const redChromeHtml = renderWithI18n(
      React.createElement(GlobalTopChromeView, {
        inline: true,
        controlSourceOverride: 'mcu',
        mcuBoardsOverride: boards,
        perfStatsOverride: {
          ...useAppStore.getState().perfStats,
          localRobotTimeScale: 0.45,
          isLocalSlowdownActive: true,
          engineBackend: 'local-dotnet-mujoco',
        },
      }),
    );
    expect(redChromeHtml).toContain('0.45×');
    expect(redChromeHtml).toContain(`color:${SM_THEME.red}`);
  });

  it('supports 4-mode Ray Tracing selector (关闭 | 平面反射 | 模拟光追 | 硬件光追) with compact layout, legacy migration & 光追细节 copy', () => {
    const webOpts = getRayTracingOptions(false);
    expect(webOpts.map((o) => [o.value, o.label])).toEqual([
      ['off', '关闭'],
      ['planar', '平面反射'],
      ['sim', '模拟光追'],
      ['hw', '硬件光追'],
    ]);
    expect(webOpts[0].disabled).toBeUndefined();
    expect(webOpts[1].disabled).toBeUndefined();
    expect(webOpts[2].disabled).toBeUndefined();
    expect(webOpts[3].disabled).toBe(true);
    expect(webOpts[3].requiresDesktopClient).toBe(true);

    const nativeOpts = getRayTracingOptions(true);
    expect(nativeOpts[3].disabled).toBe(false);
    expect(nativeOpts[3].requiresDesktopClient).toBe(false);

    // Default quality ('high') resolves to 'planar'; legacy saved config lacking simulatedRayTracing also migrates cleanly to 'planar'
    expect(getRayTracingMode(DEFAULT_RENDER_QUALITY)).toBe('planar');
    const legacySaved = { ...DEFAULT_RENDER_QUALITY };
    delete legacySaved.simulatedRayTracing;
    expect(getRayTracingMode(legacySaved)).toBe('planar');

    // Preset patches: 'ultra' enables simulatedRayTracing, 'high' keeps lightweight planarReflections
    applyQualityPreset('ultra', useAppStore.getState().patchRenderQuality);
    expect(getRayTracingMode(useAppStore.getState().renderQuality)).toBe('sim');
    expect(useAppStore.getState().renderQuality.simulatedRayTracing).toBe(true);
    expect(useAppStore.getState().renderQuality.planarReflections).toBe(true);

    applyQualityPreset('high', useAppStore.getState().patchRenderQuality);
    expect(getRayTracingMode(useAppStore.getState().renderQuality)).toBe('planar');
    expect(useAppStore.getState().renderQuality.simulatedRayTracing).toBe(false);
    expect(useAppStore.getState().renderQuality.planarReflections).toBe(true);

    // 4-mode transitions & SSR rendering of QuickGraphicsPopover + 光追细节
    const cases = [
      { mode: 'off' as const, expectedDetail: '标准光栅化', expectedPatch: { rayTracing: false, simulatedRayTracing: false, planarReflections: false } },
      { mode: 'planar' as const, expectedDetail: '平面反射 + PBR', expectedPatch: { rayTracing: false, simulatedRayTracing: false, planarReflections: true } },
      { mode: 'sim' as const, expectedDetail: '模拟光追（柔化平面反射 + 菲涅尔高光 + 软阴影 GI）', expectedPatch: { rayTracing: false, simulatedRayTracing: true, planarReflections: true } },
      { mode: 'hw' as const, expectedDetail: '硬件光追（本地渲染器）', expectedPatch: { rayTracing: true, simulatedRayTracing: true, planarReflections: true } },
    ];
    for (const c of cases) {
      applyRayTracingMode(c.mode, useAppStore.getState().patchRenderQuality);
      const q = useAppStore.getState().renderQuality;
      expect(q).toMatchObject(c.expectedPatch);
      expect(getRayTracingMode(q)).toBe(c.mode);

      const html = renderWithI18n(
        React.createElement(QuickGraphicsPopover, {
          onClose: () => {},
          defaultRtDetailsOpen: true,
          renderQualityOverride: q,
        }),
      );
      expect(html).toContain('关闭');
      expect(html).toContain('平面反射');
      expect(html).toContain('模拟光追');
      expect(html).toContain('硬件光追');
      expect(html).toContain('px-1.5 text-[11px]');
      expect(html).toContain('data-rt-details-panel');
      expect(html).toContain(c.expectedDetail);
    }
    useAppStore.getState().resetStore();
  });

  it('cleans up active room on leaveToMenu, syncs remote peer startArena on host map switch, and renders TacticalNumberSlider in ArenaPropsDebugger', async () => {
    useAppStore.getState().resetStore();

    // 1. leaveToMenu cleanly leaves active room and clears currentRoom before returning to menu
    const leaveRoomMock = vi.fn().mockResolvedValue(undefined);
    const startArenaMock = vi.fn().mockResolvedValue(undefined);
    const listeners: Array<(snap: unknown) => void> = [];
    const fakeMp = {
      leaveRoom: leaveRoomMock,
      getSnapshot: () => ({ roomId: 'room-abc', status: 'joined' }),
      subscribe: (cb: (snap: unknown) => void) => {
        listeners.push(cb);
        return () => {};
      },
      onHostMigrationEvent: () => () => {},
    };
    const fakeSession = {
      startArena: startArenaMock,
      getLatestMatchSnapshot: () => ({ arenaId: 'rmul2027_3v3' }),
    };

    registerRuntimeCommands({
      session: fakeSession as never,
      assets: {} as never,
      multiplayer: fakeMp as never,
      turnResolver: {} as never,
      engineBridge: {} as never,
      registerCustomPackage: () => {},
      switchArenaPreview: async () => {},
      startSoloSession: async () => {},
      joinRoomByCode: async () => {},
    });

    useAppStore.getState().setCurrentRoom({
      roomId: 'room-abc',
      roomCode: '123456',
      roomName: 'Room',
      hostName: 'Host',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      format: '7V7',
      memberCount: 2,
      maxMembers: 14,
      hasPassword: false,
      allowDirectControl: true,
      source: 'webrtc-public',
      lastSeenMs: Date.now(),
    });
    useAppStore.getState().setScreen('arena');

    await useAppStore.getState().commands.leaveToMenu?.();
    expect(leaveRoomMock).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().currentRoom).toBeNull();
    expect(useAppStore.getState().screen).toBe('menu');

    // 2. bindMultiplayerStoreSync triggers session.startArena when host switches arena in-match
    const switchPreviewMock = vi.fn().mockResolvedValue(undefined);
    useAppStore.getState().setArenaId('rmuc2027_7v7');
    useAppStore.getState().setSelectedTeam('red');
    useAppStore.getState().setSelectedRobotId(3);
    useAppStore.getState().setScreen('arena');

    bindMultiplayerStoreSync(fakeMp as never, switchPreviewMock, fakeSession as never);
    listeners[0]({
      roomId: 'room-abc',
      roomCode: '123456',
      roomName: 'Room',
      status: 'joined',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      format: '3V3',
      maxMembers: 6,
      hasPassword: false,
      transportKind: 'webrtc',
      localConnectionPath: 'ipv4-stun',
      directory: [],
      members: [],
      rules: useAppStore.getState().lobbyRules,
      hostMigration: null,
      lastError: null,
    });
    expect(switchPreviewMock).toHaveBeenCalledWith('rmul2027_3v3', 'default_studio');
    expect(startArenaMock).toHaveBeenCalledWith('rmul2027_3v3', 'default_studio', 'wheel_leg', 3);

    // 3. ArenaPropsDebugger renders cleanly without raw unstyled sliders in core tab
    const propsState = createInitialPropsConsoleState();
    propsState.activeProp = 'core';
    const coreHtml = renderWithI18n(
      React.createElement(ArenaPropsDebugger, {
        propsState,
        onSelectPropTab: () => {},
        onSelectTeam: () => {},
        onPropCommand: () => {},
        onSetDartTarget: () => {},
        onLocateProp: () => {},
        onResetActiveProp: () => {},
        onResetAllProps: () => {},
        onLaunchDart: () => {},
      }),
    );
    expect(coreHtml).toContain('任务难度');
    expect(coreHtml).toContain('展开详细参数');
    useAppStore.getState().resetStore();
  });
});
