// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetLoadingOverlay } from '@/assets/AssetLoadingOverlay';
import { buildSensorToggleToast } from '@/app/sensorToggleFeedback';
import {
  MatchStage,
  formatFormationRobotLabel,
  type AssetLoadProgress,
  type MatchRobotSnapshot,
  type MatchSnapshot,
} from '@/contracts';
import {
  I18nProvider,
  createLanguageTranslator,
  formatKeybindActionLabel,
  formatRefereeNotice,
  localizeRuntimeError,
} from '@/i18n';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { useAppStore } from '@/store';
import { ControlLeaseBanner } from '@/ui/common/ControlLeaseBanner';
import { formatBackendShortLabel, GlobalTopChromeView } from '@/ui/arena/GlobalTopChromeView';
import { HudRoomPanel } from '@/ui/arena/HudRoomPanel';
import { PlayerSettingsPanelView } from '@/ui/arena/PlayerSettingsPanelView';
import { formatSerialBoardLabel } from '@/ui/arena/peripherals/SerialCard';
import { RoomPopoverHeader } from '@/ui/arena/room/RoomPanelChrome';
import { ArenaHudRoot } from '@/ui/hud/ArenaHudRoot';
import { BottomLeftStatusPanel } from '@/ui/hud/BottomLeftStatusPanel';
import { HeatReticleCanvas } from '@/ui/hud/HeatReticleCanvas';
import { SettlementOverlay } from '@/ui/hud/SettlementOverlay';
import { BigMapOverlay } from '@/ui/hud/overlays/BigMapOverlay';
import { F12ShortcutsHelpModal } from '@/ui/hud/overlays/F12ShortcutsHelpModal';
import { SupplyExchangeModals } from '@/ui/hud/overlays/SupplyExchangeModals';
import { TabMatchStatsModal } from '@/ui/hud/overlays/TabMatchStatsModal';
import { TildeDiagnosticsModal } from '@/ui/hud/overlays/TildeDiagnosticsModal';
import { RobotHoverPopup } from '@/ui/hud/scoreboard/RobotHoverPopup';
import { RobotPrecisionRefereeMenu } from '@/ui/hud/scoreboard/RobotPrecisionRefereeMenu';
import { IdentityModal } from '@/ui/panels/IdentityModal';
import { MenuNavigation } from '@/ui/panels/mainMenu/MenuNavigation';
import { OscilloscopeOverlay } from '@/ui/panels/OscilloscopeOverlay';
import { PositionIndicatorsOverlay } from '@/ui/panels/PositionIndicatorsOverlay';
import { Vt13Overlay } from '@/ui/panels/Vt13Overlay';
import { ArenaEscConfirmModal } from '@/ui/settings/ArenaEscConfirmModal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CJK_RE = /[\u4e00-\u9fff]/;

function stripHtmlTags(html: string): string {
  return html.replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function assertZeroCjk(text: string, label: string): void {
  const match = text.match(/[^\s]*[\u4e00-\u9fff][^\s]*/g);
  expect(match, `${label} leaked CJK tokens: ${JSON.stringify(match)}`).toBeNull();
  expect(CJK_RE.test(text), `${label} contained CJK`).toBe(false);
}

const noopLoadDict = () => new Promise<Record<string, string>>(() => {});

function renderEnMarkup(node: React.ReactElement): string {
  return renderToStaticMarkup(
    <I18nProvider language="en-US" loadDictionary={noopLoadDict}>
      {node}
    </I18nProvider>,
  );
}

function makeLiveSnapshot(): { snapshot: MatchSnapshot; hero: MatchRobotSnapshot; infantry: MatchRobotSnapshot } {
  const engine = new RefereeEngine2027('rmuc2027_7v7');
  const snapshot = engine.getSnapshot();
  snapshot.stage = MatchStage.InProgress;
  const hero = snapshot.robots.find((r) => r.robotId === 1)!;
  const infantry = snapshot.robots.find((r) => r.robotId === 3)!;
  infantry.isAlive = true;
  infantry.inSupplyZone = true;
  infantry.hp = 180;
  infantry.maxHp = 200;
  infantry.ammoRemaining = 40;
  infantry.currentHeat = 120;
  infantry.heatLimit = 100;
  infantry.isHeatLocked = true;
  infantry.fireLockRemainingSeconds = 10;
  hero.isAlive = true;
  hero.inSupplyZone = true;
  return { snapshot, hero, infantry };
}

describe('Issue #98 — Full Bilingual (en-US / zh-CN) Convergence Regression Audit', () => {
  const roots: Array<{ root: Root; host: HTMLDivElement }> = [];

  beforeEach(() => {
    useAppStore.getState().resetStore();
    useAppStore.getState().setLanguage('en-US');
  });

  afterEach(() => {
    for (const { root, host } of roots.splice(0)) {
      act(() => root.unmount());
      host.remove();
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useAppStore.getState().resetStore();
  });

  function mountEn(node: React.ReactElement): HTMLDivElement {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => {
      root.render(
        <I18nProvider language="en-US" loadDictionary={noopLoadDict}>
          {node}
        </I18nProvider>,
      );
    });
    roots.push({ root, host });
    return host;
  }

  it('removes all 7 desktop handheld/!onClose English gates with ZERO CJK in en-US', () => {
    const { snapshot, hero, infantry } = makeLiveSnapshot();

    // 1. ArenaEscConfirmModal (desktop)
    const escHtml = renderEnMarkup(
      <ArenaEscConfirmModal isHost hasOtherMembers onConfirm={() => {}} onCancel={() => {}} />,
    );
    assertZeroCjk(stripHtmlTags(escHtml), 'ArenaEscConfirmModal');
    expect(escHtml).toContain('Main menu');

    // 2. BigMapOverlay (desktop)
    const bigMapHtml = renderEnMarkup(
      <BigMapOverlay snapshot={snapshot} viewerTeam="red" robots={[]} onClose={() => {}} />,
    );
    assertZeroCjk(stripHtmlTags(bigMapHtml), 'BigMapOverlay');
    expect(bigMapHtml).toContain('Tactical map');

    // 3. SettlementOverlay (desktop)
    const settled: MatchSnapshot = { ...snapshot, stage: MatchStage.Settlement, winnerTeam: 1 };
    const settleHost = mountEn(<SettlementOverlay snapshot={settled} viewerTeam="red" stageOverride={2} />);
    assertZeroCjk(document.body.textContent ?? '', 'SettlementOverlay');
    expect(settleHost.textContent || document.body.textContent).toContain('Single-Unit Damage');

    // 4. SupplyExchangeModals (desktop ammo + remote + caliber error strings)
    const supplyHtml = renderEnMarkup(
      <SupplyExchangeModals snapshot={snapshot} robot={infantry} viewerTeam="red" activeModal="ammo" />,
    );
    assertZeroCjk(stripHtmlTags(supplyHtml), 'SupplyExchangeModals(ammo)');
    expect(supplyHtml).toContain('17mm Ammo Supply');

    const remoteHtml = renderEnMarkup(
      <SupplyExchangeModals snapshot={snapshot} robot={hero} viewerTeam="red" activeModal="hp" />,
    );
    assertZeroCjk(stripHtmlTags(remoteHtml), 'SupplyExchangeModals(hp)');
    expect(remoteHtml).toContain('42mm');
    expect(remoteHtml).toContain('Heavy only uses 42mm ammo');

    // 5. DeliveryCountdownBanner via ArenaHudRoot (desktop)
    const st = useAppStore.getState();
    const hudHtml = renderEnMarkup(
      <ArenaHudRoot
        snapshot={snapshot}
        viewerTeam="red"
        localRobotId={3}
        cameraMode={1}
        renderStats={st.renderStats}
        perf={st.perfStats}
        pendingDelivery={{ kind: 'ammo', amount: 50, remainingSeconds: 4.2, totalSeconds: 5 }}
      />,
    );
    assertZeroCjk(stripHtmlTags(hudHtml), 'ArenaHudRoot(pendingDelivery)');
    expect(hudHtml).toContain('Remote ammo');

    // 6. RoomPopoverHeader (desktop with onClose provided!)
    const chromeHtml = renderEnMarkup(
      <RoomPopoverHeader activeTab="members" onTabChange={() => {}} onClose={() => {}} />,
    );
    assertZeroCjk(stripHtmlTags(chromeHtml), 'RoomPopoverHeader(onClose)');
    expect(chromeHtml).toContain('Members');
    expect(chromeHtml).toContain('Settings');
    expect(chromeHtml).toContain('Formation');

    // 7. PlayerSettingsPanelView (desktop — all 4 columns + TransmissionBar)
    const psHtml = renderEnMarkup(<PlayerSettingsPanelView isOpen onClose={() => {}} />);
    assertZeroCjk(stripHtmlTags(psHtml), 'PlayerSettingsPanelView');
    expect(psHtml).toContain('Input Source');
    expect(psHtml).toContain('VTM Serial');
    expect(psHtml).toContain('Channel Mode');
  });

  it('unifies HeatReticleCanvas language resolution for language="auto" under English browser locale', () => {
    const { infantry } = makeLiveSnapshot();
    const fillTexts: string[] = [];
    const mockCtx = new Proxy(
      {
        fillText: (text: string) => {
          fillTexts.push(String(text));
        },
        measureText: (text: string) => ({ width: String(text).length * 7 }),
      } as Record<string, unknown>,
      {
        get(target, prop) {
          if (prop in target) return target[prop as string];
          return () => {};
        },
        set(target, prop, value) {
          target[prop as string] = value;
          return true;
        },
      },
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCtx as unknown as never);
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('en-US');
    useAppStore.getState().setLanguage('auto');

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => {
      root.render(
        <I18nProvider language="auto" loadDictionary={noopLoadDict}>
          <HeatReticleCanvas robot={infantry} muzzleSpeedMps={25.4} visible />
        </I18nProvider>,
      );
    });
    roots.push({ root, host });

    expect(fillTexts).toContain('SPEED');
    expect(fillTexts).toContain('AMMO');
    expect(fillTexts).toContain('OVERHEAT');
    expect(fillTexts).toContain('LOCK 10s');
    assertZeroCjk(fillTexts.join(' '), 'HeatReticleCanvas(auto->en-US)');
  });

  it('keeps GlobalTopChromeView EN Robot label visible at 1440x900 and MenuNavigation Clear Cache subtitle untruncated', () => {
    vi.stubGlobal('innerWidth', 1440);
    vi.stubGlobal('innerHeight', 900);
    useAppStore.getState().setScreen('arena');

    const chromeHost = mountEn(<GlobalTopChromeView showRobotPill />);
    const text = chromeHost.textContent ?? '';
    assertZeroCjk(text, 'GlobalTopChromeView(1440x900)');
    expect(text).toContain('Robot');
    expect(text).toContain('Graphics');
    expect(text).toContain('Audio');
    expect(formatBackendShortLabel('render-shm', undefined, 'en-US')).toBe('Ray Tracing Renderer');
    expect(formatBackendShortLabel('render-shm', undefined, 'zh-CN')).toBe('光追渲染器');

    const navHtml = renderEnMarkup(<MenuNavigation isDesktopApp={false} onOpenSettings={() => {}} />);
    assertZeroCjk(stripHtmlTags(navHtml), 'MenuNavigation');
    expect(navHtml).toContain('Clear Cache');
    expect(navHtml).toContain('keeps identity key');
    expect(navHtml).toContain('whitespace-normal');
  });

  it('renders all major popups, overlays, and modals in en-US with ZERO mixed CN/EN', () => {
    const { snapshot, infantry } = makeLiveSnapshot();
    const meta = {
      robotId: 3,
      team: 'red' as const,
      slotNumber: 3,
      shortCode: 'R3',
      roleLabel: 'Infantry',
      fullLabel: 'Red 3 Infantry',
      supportsLevel: true,
      iconUrl: '',
    };

    const hoverHtml = renderEnMarkup(
      <RobotHoverPopup
        hoverInfo={{ meta, pos: { left: 100, top: 80 } }}
        unit={infantry}
        member={{
          robotId: 3,
          uid: '123456789012',
          displayName: 'Alpha',
          isOnline: true,
          isHost: true,
          connectionPath: 'local-host',
          rttMs: 0,
        }}
        canInspectTelemetry
      />,
    );
    assertZeroCjk(stripHtmlTags(hoverHtml), 'RobotHoverPopup');

    const refMenuHtml = renderEnMarkup(
      <RobotPrecisionRefereeMenu
        ctxMenu={{ meta, pos: { left: 100, top: 80 } }}
        canManageRoom
        unit={infantry}
        member={{
          robotId: 3,
          uid: '123456789012',
          displayName: 'Alpha',
          isOnline: true,
          isAdmin: false,
          canTransferHost: true,
          canKick: true,
          connectionPath: 'local-host',
          rttMs: 18,
        }}
        onMemberAction={() => {}}
        onClose={() => {}}
      />,
    );
    assertZeroCjk(stripHtmlTags(refMenuHtml), 'RobotPrecisionRefereeMenu');
    expect(refMenuHtml).toContain('Chassis Power (W)');
    expect(refMenuHtml).toContain('Make Admin');
    expect(refMenuHtml).toContain('Kick Pilot');

    const f12Html = renderEnMarkup(<F12ShortcutsHelpModal arenaId="rmuc2027_7v7" />);
    assertZeroCjk(stripHtmlTags(f12Html), 'F12ShortcutsHelpModal');

    const tildeHtml = renderEnMarkup(<TildeDiagnosticsModal snapshot={snapshot} localRobot={infantry} />);
    assertZeroCjk(stripHtmlTags(tildeHtml), 'TildeDiagnosticsModal');

    const tabHtml = renderEnMarkup(<TabMatchStatsModal snapshot={snapshot} viewerTeam="red" />);
    assertZeroCjk(stripHtmlTags(tabHtml), 'TabMatchStatsModal');

    const statusHtml = renderEnMarkup(<BottomLeftStatusPanel snapshot={snapshot} robot={infantry} />);
    assertZeroCjk(stripHtmlTags(statusHtml), 'BottomLeftStatusPanel');

    useAppStore.setState({
      capabilities: { ...useAppStore.getState().capabilities, localEngineConnected: true },
      lease: {
        activeControllerClientId: 'other-client',
        activeControllerKind: 'electron',
        activeControllerLabel: 'Other Client',
        isSelfActiveController: false,
        connectedClientsCount: 2,
        leaseEpoch: 1,
      },
    });
    const leaseHtml = renderEnMarkup(<ControlLeaseBanner />);
    assertZeroCjk(stripHtmlTags(leaseHtml), 'ControlLeaseBanner');

    const idHtml = renderEnMarkup(<IdentityModal isOpen onClose={() => {}} defaultTab="create" identityOverride={null} />);
    assertZeroCjk(stripHtmlTags(idHtml), 'IdentityModal');

    const roomHtml = renderEnMarkup(<HudRoomPanel inline />);
    assertZeroCjk(stripHtmlTags(roomHtml), 'HudRoomPanel');

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const oscHost = mountEn(<OscilloscopeOverlay isOpen onClose={() => {}} />);
    assertZeroCjk(oscHost.textContent ?? '', 'OscilloscopeOverlay');

    const posHost = mountEn(<PositionIndicatorsOverlay isOpen onClose={() => {}} />);
    assertZeroCjk(posHost.textContent ?? '', 'PositionIndicatorsOverlay');

    const vt13Host = mountEn(<Vt13Overlay isOpen onClose={() => {}} />);
    assertZeroCjk(vt13Host.textContent ?? '', 'Vt13Overlay');
  });

  it('localizes headless/runtime helpers and AssetLoadingOverlay cleanly in en-US', () => {
    const tEn = createLanguageTranslator('en-US');

    // localizeRuntimeError translates raw Chinese error strings cleanly when language='en-US'
    const errEn = localizeRuntimeError(new Error('网络请求失败'), 'Fallback error', 'en-US');
    assertZeroCjk(errEn, 'localizeRuntimeError(en-US)');
    expect(errEn).not.toBe('');

    const keyLabel = formatKeybindActionLabel('openSupply', 'en-US');
    assertZeroCjk(keyLabel, 'formatKeybindActionLabel(en-US)');

    const sensorToast = buildSensorToggleToast('serial', true, null, new Error('Failed to fetch'), tEn, 'en-US');
    assertZeroCjk(sensorToast.message, 'buildSensorToggleToast(en-US)');

    const serialLabel = formatSerialBoardLabel('gimbal', 'USART1', tEn);
    assertZeroCjk(serialLabel, 'formatSerialBoardLabel(en-US)');
    expect(serialLabel).toBe('Upper Board USART1');

    const refNotice = formatRefereeNotice('set-level', 3, 5, { language: 'en-US' });
    expect(refNotice).not.toBeNull();
    assertZeroCjk(refNotice!.message, 'formatRefereeNotice(set-level, en-US)');
    expect(refNotice!.message).toContain('Lv.5');

    const powerNotice = formatRefereeNotice('set-power-limit', 3, 120, { language: 'en-US' });
    expect(powerNotice).not.toBeNull();
    assertZeroCjk(powerNotice!.message, 'formatRefereeNotice(set-power-limit, en-US)');
    expect(powerNotice!.message).toContain('120');

    const formationLabel = formatFormationRobotLabel(3, 'en-US');
    assertZeroCjk(formationLabel, 'formatFormationRobotLabel(en-US)');
    expect(formationLabel).toContain('Infantry');

    const progress: AssetLoadProgress = {
      bundleId: 'arena_rmuc2027_7v7',
      phaseLabel: 'Loading arena assets',
      currentFile: 'arenas/rmuc2027_7v7/field.glb',
      downloadedBytes: 512_000,
      totalBytes: 1_024_000,
      cachedFileCount: 2,
      updatedFileCount: 2,
      totalFileCount: 4,
      percent: 50,
      speedBytesPerSec: 256_000,
      isBlocking: true,
      canCancel: false,
      error: '网络请求失败',
    };
    const overlayHtml = renderEnMarkup(<AssetLoadingOverlay progress={progress} onRetry={() => {}} />);
    assertZeroCjk(stripHtmlTags(overlayHtml), 'AssetLoadingOverlay');
  });
});
