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
  getFpsStatusColor,
  getMcuRtfColor,
  trBlChamferClipPath,
} from '../index';
import { AudioVolumeControls } from '@/ui/settings/AudioVolumeControls';
import { SettingsOverlay } from '@/ui/panels/SettingsOverlay';
import { OscilloscopeOverlay } from '@/ui/panels/OscilloscopeOverlay';
import { PositionIndicatorsOverlay } from '@/ui/panels/PositionIndicatorsOverlay';
import { Vt13Overlay } from '@/ui/panels/Vt13Overlay';
import { IdentityModal } from '@/ui/panels/IdentityModal';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import { SoloSetupPanel } from '@/ui/panels/SoloSetupPanel';
import { SplashView, shouldDisplaySplash } from '@/ui/panels/SplashView';
import { UnifiedMultiplayerLobby } from '@/ui/panels/UnifiedMultiplayerLobby';
import { SettlementOverlay } from '@/ui/hud/SettlementOverlay';
import { ControlHintStrip } from '@/ui/common/ControlHintStrip';
import {
  PageBreadcrumbBar,
  resolvePageBreadcrumbEyebrow,
} from '@/ui/common/PageBreadcrumbBar';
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

function renderWithI18n(
  node: React.ReactElement,
  language: 'zh-CN' | 'en-US' = 'zh-CN',
): string {
  return renderToStaticMarkup(
    React.createElement(I18nProvider, { language, children: node })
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
    expect(formatBackendShortLabel('render-shm')).toBe('光追渲染器');

    expect(formatConnectionPath('lan-direct').shortLabel).toBe('局域网直连');
    expect(formatConnectionPath('ipv6-direct').shortLabel).toBe('IPv6');
    expect(formatConnectionPath('ipv4-stun').shortLabel).toBe('IPv4打洞');
    expect(formatConnectionPath('turn-relay').shortLabel).toBe('TURN');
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
    expect(simHtml).toContain('实时示波器');
    expect(simHtml).toContain('3D 位置指示');
    expect(simHtml).not.toContain('完整设置');
    expect(simHtml).not.toContain('data-open-full-settings-btn');
    expect(simHtml).not.toContain('席位与切车');
    expect(simHtml).not.toContain('simmaster://');

    const audioHtml = renderWithI18n(
      React.createElement(AudioVolumeControls)
    );
    expect(audioHtml).toContain('音效音量');
    expect(audioHtml).not.toContain('完整设置');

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
    expect(gfxHtml).toContain('光追渲染器');
    expect(gfxHtml).not.toContain('Render ·');
    expect(gfxHtml).not.toContain('场地头顶血条');
    expect(gfxHtml).not.toContain('完整设置');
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
    expect(roomHtml).toContain('>参赛 1 / 观赛 0<');
    expect(roomHtml).toContain('共 1 人（参赛 1 / 观赛 0）');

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
    expect(verdictOpenHtml).toContain('判红方负');
    expect(verdictOpenHtml).toContain('判蓝方负');
    expect(verdictOpenHtml).toContain('中止比赛');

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
    expect(pPanelHtml).toContain('信道配置');
    expect(pPanelHtml).toContain('data-video-channel-row');
    expect(pPanelHtml).toContain('disabled=""');
    expect(pPanelHtml).not.toContain('链路状态');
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
    expect(systemPageHtml).toContain('资源缓存');
    expect(systemPageHtml).toContain('运行日志');
    expect(systemPageHtml).toContain('清空缓存');
    expect(systemPageHtml).not.toContain('离线资产');
    expect(systemPageHtml).not.toContain('离线日志');
    expect(systemPageHtml).not.toContain('清空资产');
    expect(systemPageHtml).not.toContain('清空全部网页缓存');
    expect(systemPageHtml).not.toContain('资产源地址');
    expect(systemPageHtml).not.toContain('simmaster://');

    const scopeHtml = renderWithI18n(
      React.createElement(OscilloscopeOverlay, { isOpen: true })
    );
    expect(scopeHtml).toContain('实时示波器');
    expect(scopeHtml).not.toContain('data-scope-tab');
    expect(scopeHtml).not.toContain('3D 位置指示');
    expect(scopeHtml).not.toContain('外设与链路');

    const posIndicatorsHtml = renderWithI18n(
      React.createElement(PositionIndicatorsOverlay, { isOpen: true })
    );
    expect(posIndicatorsHtml).toContain('data-position-indicators-view');
    expect(posIndicatorsHtml).toContain('3D 位置指示');
    expect(posIndicatorsHtml).toContain('机器人原点');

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
    expect(idProfileHtml).toContain('本机私钥');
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
    expect(mainMenuHtml).toContain('data-brand-tagline');
    expect(mainMenuHtml).toContain('机甲全栈模拟器');
    expect(mainMenuHtml).toContain('赛场对战 · 电控 · 算法一体化模拟');
    expect(mainMenuHtml).not.toContain('ROBOMASTER');
    expect(mainMenuHtml).toContain('SimMaster');
    expect(mainMenuHtml).not.toContain('emblem.png');
    expect(mainMenuHtml).not.toContain('开源机器人仿真平台');
    const mainMenuEnHtml = renderWithI18n(React.createElement(MainMenuPanel), 'en-US');
    expect(mainMenuEnHtml).toContain('Full-Stack RoboMaster Simulator');
    expect(mainMenuEnHtml).toContain('Arena Combat · MCU · Algorithm Simulation');
    expect(mainMenuEnHtml).not.toContain('ROBOMASTER');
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
    expect(soloHtml).toContain('data-page-breadcrumb-bar');
    expect(soloHtml).toContain('data-page-breadcrumb-eyebrow');
    expect(soloHtml).toContain('>SimMaster<');
    expect(soloHtml).not.toContain('SIMMASTER');
    expect(soloHtml).toContain('开始比赛');
    expect(soloHtml).not.toContain('SimMaster  /  开始比赛');
    expect(soloHtml).not.toContain('SIMMASTER / 开始比赛');
    expect(soloHtml).toContain('data-start-match-minimap-preview');
    expect(soloHtml).not.toContain('场馆环境');
    expect(soloHtml).not.toContain('初始战车与操控');

    const lobbyHtml = renderWithI18n(React.createElement(UnifiedMultiplayerLobby));
    expect(lobbyHtml).toContain('data-global-top-chrome');
    expect(lobbyHtml).toContain('data-page-breadcrumb-bar');
    expect(lobbyHtml).toContain('>SimMaster<');
    expect(lobbyHtml).not.toContain('SIMMASTER');
    expect(lobbyHtml).toContain('加入比赛');
    expect(lobbyHtml).not.toContain('主菜单');
    expect(lobbyHtml).not.toContain('返回主菜单');
    expect(lobbyHtml).not.toContain('6 位房间号快速加入');
    expect(lobbyHtml).not.toContain('分享码');
    expect(lobbyHtml).not.toContain('导入分享码');
    expect(lobbyHtml).not.toContain('创建房间');
    expect(lobbyHtml).toContain('刷新列表');

    const systemPrefsHtml = renderWithI18n(
      React.createElement(SettingsOverlay, { isOpen: true, mode: 'system-preferences' }),
    );
    expect(systemPrefsHtml).toContain('data-page-breadcrumb-bar');
    expect(systemPrefsHtml).toContain('>SimMaster<');
    expect(systemPrefsHtml).not.toContain('SIMMASTER');
    expect(systemPrefsHtml).toContain('系统设置');
    expect(systemPrefsHtml).not.toContain('SimMaster  /  系统设置');
    expect(systemPrefsHtml).not.toContain('SIMMASTER / 系统设置');

    // Pure eyebrow helper strips duplicate trailing page titles regardless of case/spacing and preserves SimMaster casing
    expect(resolvePageBreadcrumbEyebrow(undefined, '加入比赛')).toBe('SimMaster');
    expect(resolvePageBreadcrumbEyebrow('SimMaster  /  开始比赛', '开始比赛')).toBe('SimMaster');
    expect(resolvePageBreadcrumbEyebrow('SIMMASTER  /  START MATCH', 'Start Match')).toBe('SimMaster');
    expect(resolvePageBreadcrumbEyebrow('主菜单 / 加入比赛', '加入比赛')).toBe('主菜单');
    expect(resolvePageBreadcrumbEyebrow('SimMaster / System Settings', 'System Settings')).toBe('SimMaster');
    expect(resolvePageBreadcrumbEyebrow('SimMaster / 联机 / 加入比赛', '加入比赛')).toBe('SimMaster / 联机');
    const customBarHtml = renderWithI18n(
      React.createElement(PageBreadcrumbBar, {
        breadcrumbTrail: 'SimMaster / 开始比赛',
        pageTitle: '开始比赛',
        onBack: () => {},
      }),
    );
    expect(customBarHtml).toContain('>SimMaster<');
    expect(customBarHtml).not.toContain('SIMMASTER');
    const eyebrowTag = customBarHtml.match(/<[^>]*data-page-breadcrumb-eyebrow[^>]*>/)?.[0] ?? '';
    expect(eyebrowTag).not.toContain('uppercase');
    expect(customBarHtml).toContain('>开始比赛<');
    expect(customBarHtml).toContain('>返回<');
    expect(customBarHtml).not.toContain('返回主菜单');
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
          percent: 76,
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
    expect(coldSplashHtml).toContain('76%');
    expect(coldSplashHtml).toContain('3D 装配中');
    expect(coldSplashHtml).toContain('>63/63<');
    expect(coldSplashHtml).not.toContain('缓存命中');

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
    // Red Card ejection (including 3rd-yellow escalation) produces non-blocking grayscale `kind: 'red'` (NEVER a yellow vision shield).
    expect(
      derivePenaltyScreenState({ ...baseRobot, isRedCardEjected: true, screenBlockSeconds: 5.0 }),
    ).toMatchObject({ kind: 'red', remainingSeconds: 0, offenderLabel: 'R3' });
    expect(
      derivePenaltyScreenState({ ...baseRobot, yellowCards: 3, screenBlockSeconds: 5.0 }),
    ).toMatchObject({ kind: 'red', remainingSeconds: 0, offenderLabel: 'R3' });
  });

  it('hides F9 oscilloscope from ControlHintStrip, gates spectator 1/2 camera pills, shows MCU-only VT13 chip for logged-in drivers, and forwards VT13 state', () => {
    // Pre-arena menu must not show oscilloscope or VT13 chips
    const menuStripHtml = renderWithI18n(
      React.createElement(ControlHintStrip, { context: 'menu' }),
    );
    expect(menuStripHtml).not.toContain('data-hint-chip="oscilloscope"');
    expect(menuStripHtml).not.toContain('data-hint-chip="vt13"');

    // Direct-control arena player: NO F9 oscilloscope chip, NO VT13 chip
    const directPlayerHtml = renderWithI18n(
      React.createElement(ControlHintStrip, {
        context: 'arena',
        cameraMode: 1,
        isSpectator: false,
        isMcuMode: false,
        vt13Open: false,
      }),
    );
    expect(directPlayerHtml).toContain('h-[36px]');
    expect(directPlayerHtml).not.toContain('data-hint-chip="oscilloscope"');
    expect(directPlayerHtml).not.toContain('>F9<');
    expect(directPlayerHtml).not.toContain('示波器');
    expect(directPlayerHtml).not.toContain('data-hint-chip="vt13"');
    expect(directPlayerHtml).not.toContain('VT13 遥控器');

    // Direct-control arena spectator without followed target: NO oscilloscope chip, NO VT13 chip,
    // and camera pills 1 & 2 are visibly disabled while 3/4/5 remain active
    const directSpectatorHtml = renderWithI18n(
      React.createElement(ControlHintStrip, {
        context: 'arena',
        cameraMode: 3,
        isSpectator: true,
        hasSpectatorTarget: false,
        isMcuMode: false,
        onSelectCameraMode: () => {},
      }),
    );
    expect(directSpectatorHtml).not.toContain('data-hint-chip="oscilloscope"');
    expect(directSpectatorHtml).not.toContain('data-hint-chip="vt13"');
    expect(directSpectatorHtml).toMatch(/<span[^>]*data-hint-chip="camera-1"[^>]*pointer-events-none/);
    expect(directSpectatorHtml).toMatch(/<span[^>]*data-hint-chip="camera-2"[^>]*pointer-events-none/);
    expect(directSpectatorHtml).toMatch(/<button[^>]*data-hint-chip="camera-3"/);

    // Spectator WITH followed online robot: camera pills 1 & 2 become enabled clickable buttons
    const followingSpectatorHtml = renderWithI18n(
      React.createElement(ControlHintStrip, {
        context: 'arena',
        cameraMode: 1,
        isSpectator: true,
        hasSpectatorTarget: true,
        isMcuMode: false,
        onSelectCameraMode: () => {},
      }),
    );
    expect(followingSpectatorHtml).toMatch(/<button[^>]*data-hint-chip="camera-1"/);
    expect(followingSpectatorHtml).toMatch(/<button[^>]*data-hint-chip="camera-2"/);

    // MCU simulation arena mode (logged in): reveals [F10] VT13 遥控器, still NO F9 oscilloscope chip
    const mcuArenaHtml = renderWithI18n(
      React.createElement(ControlHintStrip, {
        context: 'arena',
        cameraMode: 1,
        isSpectator: false,
        isMcuMode: true,
        vt13Open: true,
      }),
    );
    expect(mcuArenaHtml).not.toContain('data-hint-chip="oscilloscope"');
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

  it('renders native 1:1 MCU QuickSimPopover (telemetry pill, McuBoardCard, 3-card AlgorithmPeripheralsSection) and GlobalTopChromeView phases/FPS accurately', () => {
    expect(getMcuRtfColor(1.0)).toBe(SM_THEME.greenBright);
    expect(getMcuRtfColor(0.95)).toBe(SM_THEME.greenBright);
    expect(getMcuRtfColor(0.94)).toBe(SM_THEME.gold);
    expect(getMcuRtfColor(0.6)).toBe(SM_THEME.gold);
    expect(getMcuRtfColor(0.59)).toBe(SM_THEME.red);
    expect(getMcuRtfColor(0)).toBe(SM_THEME.red);

    const mcuCaps = {
      localEngineConnected: true,
      availableMcuBackends: ['qemu' as const], canUseOpenOcd: true,
      canBridgeWslSensors: true,
    };
    const boards = [
      {
        boardId: 'up',
        boardName: '云台 C 板',
        role: 'stm32f407',
        firmwarePath: 'C:\\robots\\wheel_leg\\up.elf',
        running: true,
        simSpeedRatio: 0.78, // gold (0.60..0.95)
        mips: 45,
        gdbPort: 0,
        gdbConnected: false,
        gdbEnabled: false,
        canTxRateHz: 500,
        canRxRateHz: 500,
        uartTxBytes: 0,
        uartRxBytes: 0,
        uptimeUs: 65_000_000,
        userFirmware: false,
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
        gdbPort: 3333,
        gdbConnected: true,
        gdbEnabled: true,
        canTxRateHz: 0,
        canRxRateHz: 0,
        uartTxBytes: 0,
        uartRxBytes: 0,
        uptimeUs: 0,
        userFirmware: true,
        faultText: 'Invalid ELF32 header',
      },
    ];

    // 1. Starting phase: crisp starting banner + header 3-metric telemetry pill (no stale "未检测到" copy)
    const startingPopoverHtml = renderWithI18n(
      React.createElement(QuickSimPopover, {
        onClose: () => {},
        controlSourceOverride: 'mcu',
        capabilitiesOverride: mcuCaps,
        mcuRuntimeOverride: {
          phase: 'starting',
          rtf: 0,
          loadPct: -1,
          systemCpuPct: -1,
          error: null,
        },
        mcuBoardsOverride: [],
      }),
    );
    expect(startingPopoverHtml).toContain('data-mcu-telemetry-pill');
    expect(startingPopoverHtml).toContain('启动中…');
    expect(startingPopoverHtml).toContain('负载 --');
    expect(startingPopoverHtml).toContain('CPU --');
    expect(startingPopoverHtml).toContain('单片机仿真启动中…');
    expect(startingPopoverHtml).not.toContain('未检测到运行中的电控板卡');
    expect(startingPopoverHtml).not.toContain('将自动');

    // 2. Running phase: native 3-metric header pill, McuBoardCard (SWD · OpenOCD, no .elf/CAN Hz), 3-card 算法外设, clean MCU params
    const mcuPopoverHtml = renderWithI18n(
      React.createElement(QuickSimPopover, {
        onClose: () => {},
        controlSourceOverride: 'mcu',
        capabilitiesOverride: mcuCaps,
        mcuRuntimeOverride: {
          phase: 'running',
          rtf: 0.78,
          loadPct: 42.4,
          systemCpuPct: 68.2,
          error: null,
        },
        mcuBoardsOverride: boards,
      }),
    );
    // Header 3-metric native telemetry pill (replaces old "1 板在线")
    expect(mcuPopoverHtml).toContain('data-mcu-telemetry-pill');
    expect(mcuPopoverHtml).toContain('0.78×');
    expect(mcuPopoverHtml).toContain(`color:${SM_THEME.gold}`);
    expect(mcuPopoverHtml).toContain('负载 42%');
    expect(mcuPopoverHtml).toContain('CPU 68%');
    expect(mcuPopoverHtml).not.toContain('板在线');

    // McuBoardCard: SWD · OpenOCD switch, NO raw .elf filename / CAN Hz / GDB:3333 clutter
    expect(mcuPopoverHtml).toContain('SWD · OpenOCD');
    expect(mcuPopoverHtml).not.toContain('up.elf');
    expect(mcuPopoverHtml).not.toContain('down.elf');
    expect(mcuPopoverHtml).not.toContain('CAN 500/500Hz');
    expect(mcuPopoverHtml).not.toContain('GDB:0');
    expect(mcuPopoverHtml).not.toContain('GDB:3333');
    expect(mcuPopoverHtml).toContain('data-mcu-reset-btn="up"');
    expect(mcuPopoverHtml).toContain('data-mcu-flash-btn="up"');
    expect(mcuPopoverHtml).toContain('data-mcu-restore-btn="up"');
    expect(mcuPopoverHtml).toContain('data-mcu-clear-storage-btn="up"');
    expect(mcuPopoverHtml).toContain('data-mcu-board-fault="down"');
    expect(mcuPopoverHtml).toContain('Invalid ELF32 header');
    // McuBoardCard status semantics: running = green (#36D97C), stopped = neutral slate (#95ABC6)
    expect(mcuPopoverHtml).toContain('style="color:#36D97C" data-mcu-board-status="up">运行中');
    expect(mcuPopoverHtml).toContain('style="color:#95ABC6" data-mcu-board-status="down">已停核');

    // 3-card collapsible 算法外设 strictly ordered: USB 串口 -> 工业相机 -> MID-360 雷达
    expect(mcuPopoverHtml).toContain('算法外设');
    const serialCardIdx = mcuPopoverHtml.indexOf('data-sensor-card="serial"');
    const cameraCardIdx = mcuPopoverHtml.indexOf('data-sensor-card="camera"');
    const lidarCardIdx = mcuPopoverHtml.indexOf('data-sensor-card="lidar"');
    expect(serialCardIdx).toBeGreaterThan(-1);
    expect(cameraCardIdx).toBeGreaterThan(serialCardIdx);
    expect(lidarCardIdx).toBeGreaterThan(cameraCardIdx);
    expect(mcuPopoverHtml).toContain('USB 串口');
    expect(mcuPopoverHtml).toContain('工业相机');
    expect(mcuPopoverHtml).toContain('MID-360 雷达');

    // Native MCU parameter cards: 仿真参数设置, 底盘与能量 (no duplicate MIPS footer), 弹道散布 (no 弹丸初速)
    expect(mcuPopoverHtml).toContain('仿真参数设置');
    expect(mcuPopoverHtml).not.toContain('电控与弹道参数');
    expect(mcuPopoverHtml).toContain('data-sim-card="mcu-energy"');
    expect(mcuPopoverHtml).toContain('底盘与能量');
    expect(mcuPopoverHtml).toContain('供电电压');
    expect(mcuPopoverHtml).toContain('电池内阻');
    expect(mcuPopoverHtml).not.toContain('指令吞吐');
    expect(mcuPopoverHtml).toContain('data-sim-card="mcu-spread"');
    expect(mcuPopoverHtml).toContain('弹道散布');
    expect(mcuPopoverHtml).toContain('弹速极差');
    expect(mcuPopoverHtml).not.toContain('弹丸初速');

    // 3. GlobalTopChromeView phases, unmeasured FPS ("-- FPS"), and clean tooltip (no "算法外设" leak)
    const directChromeHtml = renderWithI18n(
      React.createElement(GlobalTopChromeView, {
        inline: true,
        controlSourceOverride: 'direct',
      }),
    );
    expect(directChromeHtml).toContain('title="战车与操控"');
    expect(directChromeHtml).not.toContain('算法外设');
    expect(directChromeHtml).toContain('style="color:#8DA5BF" data-top-chrome-fps="true">-- FPS');
    expect(directChromeHtml).not.toContain('60 FPS');

    const startingChromeHtml = renderWithI18n(
      React.createElement(GlobalTopChromeView, {
        inline: true,
        controlSourceOverride: 'mcu',
        mcuRuntimeOverride: {
          phase: 'starting',
          rtf: 0,
          loadPct: -1,
          systemCpuPct: -1,
          error: null,
        },
      }),
    );
    expect(startingChromeHtml).toContain('启动中…');
    expect(startingChromeHtml).toContain(`color:${SM_THEME.gold}`);

    const idleChromeHtml = renderWithI18n(
      React.createElement(GlobalTopChromeView, {
        inline: true,
        controlSourceOverride: 'mcu',
      }),
    );
    expect(idleChromeHtml).toContain('启动中…');
    expect(idleChromeHtml).toContain(`color:${SM_THEME.gold}`);

    const errorChromeHtml = renderWithI18n(
      React.createElement(GlobalTopChromeView, {
        inline: true,
        controlSourceOverride: 'mcu',
        mcuRuntimeOverride: {
          phase: 'error',
          rtf: 0,
          loadPct: -1,
          systemCpuPct: -1,
          error: 'QEMU crashed',
        },
      }),
    );
    expect(errorChromeHtml).toContain('异常');
    expect(errorChromeHtml).toContain(`color:${SM_THEME.red}`);

    const goldChromeHtml = renderWithI18n(
      React.createElement(GlobalTopChromeView, {
        inline: true,
        controlSourceOverride: 'mcu',
        mcuBoardsOverride: boards,
      }),
    );
    expect(goldChromeHtml).toContain('0.78×');
    expect(goldChromeHtml).toContain(`color:${SM_THEME.gold}`);

    const redChromeHtml = renderWithI18n(
      React.createElement(GlobalTopChromeView, {
        inline: true,
        controlSourceOverride: 'mcu',
        mcuBoardsOverride: boards,
        perfStatsOverride: {
          ...useAppStore.getState().perfStats,
          localRobotTimeScale: 0.45,
          isLocalSlowdownActive: true,
          engineBackend: 'local-native-mujoco',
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
      { mode: 'hw' as const, expectedDetail: '硬件光追（光追渲染器）', expectedPatch: { rayTracing: true, simulatedRayTracing: true, planarReflections: true } },
    ];
    for (const c of cases) {
      applyRayTracingMode(c.mode, useAppStore.getState().patchRenderQuality);
      useAppStore.getState().patchCapabilities({
        canUseNativeRender: c.mode === 'hw',
        localEngineConnected: c.mode === 'hw',
      });
      useAppStore
        .getState()
        .setActiveRenderBackendId(c.mode === 'hw' ? 'render-shm' : 'three-webgpu');
      const q = useAppStore.getState().renderQuality;
      expect(q).toMatchObject(c.expectedPatch);
      expect(getRayTracingMode(q)).toBe(c.mode);

      const html = renderWithI18n(
        React.createElement(QuickGraphicsPopover, {
          onClose: () => {},
          defaultRtDetailsOpen: true,
          renderQualityOverride: q,
          activeRenderBackendIdOverride: c.mode === 'hw' ? 'render-shm' : 'three-webgpu',
          capabilitiesOverride: {
            canUseNativeRender: c.mode === 'hw',
            localEngineConnected: c.mode === 'hw',
          },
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
      getSnapshot: () => ({ roomId: 'room-abc', status: 'connected', members: [] }),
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
      status: 'connected',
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
    expect(startArenaMock).toHaveBeenCalledWith(
      'rmul2027_3v3',
      'default_studio',
      'wheel_leg',
      3,
      expect.anything(),
      expect.anything(),
    );

    // 3. ArenaPropsDebugger renders cleanly without raw unstyled sliders in core tab
    const propsState = createInitialPropsConsoleState();
    propsState.activeProp = 'core';
    const coreHtml = renderWithI18n(
      React.createElement(ArenaPropsDebugger, {
        propsState,
        onSelectPropTab: () => {},
        onSelectTeam: () => {},
        onPropCommand: () => {},
        onLocateProp: () => {},
        onResetActiveProp: () => {},
        onResetAllProps: () => {},
      }),
    );
    expect(coreHtml).toContain('任务难度');
    expect(coreHtml).toContain('展开详细参数');
    // Native crisp Primary (#009EC0) & Amber (#EE9B52) action fills instead of muddy dark fills
    expect(coreHtml).toContain('#009EC0');
    expect(coreHtml).toContain('#EE9B52');
    expect(coreHtml).not.toContain('#12394A');
    expect(coreHtml).not.toContain('#4E3516');
    useAppStore.getState().resetStore();
  });

  it('evaluates FPS status color relative to active fpsLimit (crisp green at cap, never yellow) and restores native crisp console palette', () => {
    // 1. 30 FPS cap: 27..30 -> green, 20..26 -> amber, <=19 -> red
    expect(getFpsStatusColor(30, 30)).toBe(SM_THEME.greenBright);
    expect(getFpsStatusColor(29.4, 30)).toBe(SM_THEME.greenBright);
    expect(getFpsStatusColor(28, 30)).toBe(SM_THEME.greenBright);
    expect(getFpsStatusColor(24, 30)).toBe(SM_THEME.gold);
    expect(getFpsStatusColor(18, 30)).toBe(SM_THEME.red);

    // 2. 60 FPS cap: 54..60 -> green (NEVER yellow!), 39..53 -> amber, <=38 -> red
    expect(getFpsStatusColor(60, 60)).toBe(SM_THEME.greenBright);
    expect(getFpsStatusColor(59.6, 60)).toBe(SM_THEME.greenBright);
    expect(getFpsStatusColor(55, 60)).toBe(SM_THEME.greenBright);
    expect(getFpsStatusColor(45, 60)).toBe(SM_THEME.gold);
    expect(getFpsStatusColor(35, 60)).toBe(SM_THEME.red);

    // 3. 120 FPS cap: 108..120 -> green, 78..107 -> amber, <=77 -> red
    expect(getFpsStatusColor(120, 120)).toBe(SM_THEME.greenBright);
    expect(getFpsStatusColor(115, 120)).toBe(SM_THEME.greenBright);
    expect(getFpsStatusColor(108, 120)).toBe(SM_THEME.greenBright);
    expect(getFpsStatusColor(90, 120)).toBe(SM_THEME.gold);
    expect(getFpsStatusColor(60, 120)).toBe(SM_THEME.red);

    // 4. Unlimited (0): >=54 -> green, 30..53 -> amber, <30 -> red
    expect(getFpsStatusColor(144, 0)).toBe(SM_THEME.greenBright);
    expect(getFpsStatusColor(60, 0)).toBe(SM_THEME.greenBright);
    expect(getFpsStatusColor(55, 0)).toBe(SM_THEME.greenBright);
    expect(getFpsStatusColor(42, 0)).toBe(SM_THEME.gold);
    expect(getFpsStatusColor(30, 0)).toBe(SM_THEME.gold);
    expect(getFpsStatusColor(24, 0)).toBe(SM_THEME.red);

    // 5. GlobalTopChromeView renders crisp green (#36D97C) at 60/60 cap & 30/30 cap, amber on moderate drop, red on severe drop
    const baseStats = useAppStore.getState().renderStats;
    const green60Html = renderWithI18n(
      React.createElement(GlobalTopChromeView, {
        inline: true,
        renderQualityOverride: { ...DEFAULT_RENDER_QUALITY, maxFps: 60 },
        renderStatsOverride: { ...baseStats, fps: 59.6 },
      }),
    );
    expect(green60Html).toContain(`style="color:${SM_THEME.greenBright}" data-top-chrome-fps="true">60 FPS`);

    const green30Html = renderWithI18n(
      React.createElement(GlobalTopChromeView, {
        inline: true,
        renderQualityOverride: { ...DEFAULT_RENDER_QUALITY, maxFps: 30 },
        renderStatsOverride: { ...baseStats, fps: 29.2 },
      }),
    );
    expect(green30Html).toContain(`style="color:${SM_THEME.greenBright}" data-top-chrome-fps="true">29 FPS`);

    const yellowHtml = renderWithI18n(
      React.createElement(GlobalTopChromeView, {
        inline: true,
        renderQualityOverride: { ...DEFAULT_RENDER_QUALITY, maxFps: 60 },
        renderStatsOverride: { ...baseStats, fps: 46 },
      }),
    );
    expect(yellowHtml).toContain(`style="color:${SM_THEME.gold}" data-top-chrome-fps="true">46 FPS`);

    const redHtml = renderWithI18n(
      React.createElement(GlobalTopChromeView, {
        inline: true,
        renderQualityOverride: { ...DEFAULT_RENDER_QUALITY, maxFps: 60 },
        renderStatsOverride: { ...baseStats, fps: 28 },
      }),
    );
    expect(redHtml).toContain(`style="color:${SM_THEME.red}" data-top-chrome-fps="true">28 FPS`);

    // 6. RefereeActionGrid uses official RoboMaster Prep Stage colors (#55B59C, #EF3B31) & Props amber (#D69848)
    const refHtml = renderWithI18n(React.createElement(HudConsole, { defaultTab: 'referee' }));
    expect(refHtml).toContain('#55B59C');
    expect(refHtml).toContain('#EF3B31');

    const propsTabHtml = renderWithI18n(React.createElement(HudConsole, { defaultTab: 'props' }));
    expect(propsTabHtml).toContain('#D69848');
    expect(propsTabHtml).not.toContain('#C77B24');
    useAppStore.getState().resetStore();
  });
});
