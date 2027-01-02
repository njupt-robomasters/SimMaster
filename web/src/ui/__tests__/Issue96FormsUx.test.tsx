// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatchStage, type MatchSnapshot, type PlayerIdentityRecord, type RelayEndpointConfig, type SensorsBridgeStatus } from '@/contracts';
import { LOG_RETENTION_DAYS_STORAGE_KEY, offlineLogger } from '@/logging';
import { LogPolicy } from '@/logging/LogPolicy';
import * as probes from '@/net/MqttProbe';
import { useAppStore } from '@/store';
import { DEFAULT_SENSORS_STATUS } from '@/store/catalog';
import { AlgorithmPeripheralsSection } from '@/ui/arena/AlgorithmPeripheralsSection';
import { GlobalTopChromeView } from '@/ui/arena/GlobalTopChromeView';
import { useControlMode } from '@/ui/arena/quickSim/useSimSelection';
import { RoomCapsuleTrigger } from '@/ui/arena/room/RoomCapsuleTrigger';
import { RoomMembersAndAdminsSection } from '@/ui/arena/room/RoomMembersAndAdminsSection';
import { TacticalToggleSwitch } from '@/ui/arena/arenaTheme';
import { copyTextToClipboard } from '@/ui/common/clipboard';
import { ConnectedEnginePanel } from '@/ui/common/ConnectedEnginePanel';
import { DesktopHandoffOverlay } from '@/ui/common/DesktopHandoffOverlay';
import { EngineConnectionPanel } from '@/ui/common/EngineConnectionPanel';
import { PlayerNameUidPopover } from '@/ui/common/PlayerNameUidPopover';
import { RoundEditorPopup, ValueEditorPopup } from '@/ui/hud/scoreboard/ScoreboardInlineEditors';
import { useScoreboardPopovers } from '@/ui/hud/scoreboard/bar/useScoreboardPopovers';
import { AssetCacheTree } from '@/ui/panels/assetsCache/AssetCacheTree';
import { IdentityModal } from '@/ui/panels/IdentityModal';
import { DirectJoinCard } from '@/ui/panels/lobby/browser/DirectJoinCard';
import { SiteStatsBadge, useSiteStatsHeartbeat } from '@/ui/panels/mainMenu/SiteStatsBadge';
import { OscilloscopeOverlay } from '@/ui/panels/OscilloscopeOverlay';
import { Oscilloscope3dMarkerTab } from '@/ui/panels/oscilloscope/Oscilloscope3dMarkerTab';
import { OscilloscopeChannelSidebar } from '@/ui/panels/oscilloscope/OscilloscopeChannelSidebar';
import {
  ROBOT_ORIGIN_MARKER_ID,
  clearMarkers,
  getSelectedMarkerIds,
  getShowRobotOrigin,
  toggleRobotOrigin,
} from '@/ui/panels/oscilloscope/markerSelectionStore';
import { SoloSetupPanel } from '@/ui/panels/SoloSetupPanel';
import { UnifiedMultiplayerLobby } from '@/ui/panels/UnifiedMultiplayerLobby';
import { SystemGeneralAndCacheTab } from '@/ui/settings/SystemGeneralAndCacheTab';
import { SystemNetworkAndToolsTab } from '@/ui/settings/SystemNetworkAndToolsTab';
import { click, createUiTestRoot } from './uiTestRoot';

const { mount, unmount } = createUiTestRoot();

function setInput(input: HTMLInputElement | null, value: string) {
  expect(input).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input!.dispatchEvent(new Event('input', { bubbles: true }));
    input!.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function makeSnapshot(overrides: Partial<MatchSnapshot> = {}): MatchSnapshot {
  return {
    sequence: 1,
    resetSequence: 0,
    arenaId: 'rmuc2027_7v7',
    stage: MatchStage.NotStarted,
    phaseRemainingSeconds: 420,
    elapsedSeconds: 0,
    redGold: 200,
    blueGold: 200,
    redBaseHp: 5000,
    blueBaseHp: 5000,
    redOutpostHp: 1500,
    blueOutpostHp: 1500,
    redScore: 0,
    blueScore: 0,
    redControl: 0,
    blueControl: 0,
    winnerTeam: 0,
    winReasonCode: 0,
    currentRound: 2,
    totalRounds: 3,
    robots: [],
    territories: [],
    rune: {
      angleRad: 0, direction: 1, redStage: 0, blueStage: 0,
      redLitMask: 0, blueLitMask: 0, redRemainingSec: 0, blueRemainingSec: 0,
      isLarge: false, isStopped: false,
    },
    customUiGraphics: [],
    muzzleSpeedMps: 25,
    ...overrides,
  };
}

const SAMPLE_IDENTITY: PlayerIdentityRecord = {
  version: 1,
  algorithm: 'Ed25519',
  publicPlayerId: '1234-5678-9012',
  displayName: 'PilotOne',
  publicKeyB64: 'pub',
  privateKeyB64: 'priv',
  identityCode: 'pem',
  createdAtIso: '2027-01-01T00:00:00.000Z',
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  sessionStorage.clear();
  clearMarkers();
  useAppStore.getState().resetStore();
});

afterEach(async () => {
  await unmount();
  clearMarkers();
  localStorage.clear();
  sessionStorage.clear();
  useAppStore.getState().resetStore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('Issue #96 — RoomCapsuleTrigger, PlayerNameUidPopover & Lobby copy feedback', () => {
  it('renders RoomCapsuleTrigger with sibling buttons (zero nesting), keyboard copy without toggling, and structured connectionStatus colors', async () => {
    const onToggle = vi.fn();
    const onCopyCode = vi.fn();
    const host = await mount(
      <RoomCapsuleTrigger
        expanded={false}
        canManageRoom
        hasRoom
        connectionStatus="error"
        capsuleTitle="Alpha Room"
        roomCode="654321"
        copiedKey={null}
        playerCount={2}
        specCount={1}
        roleBadgeText="Disconnected"
        onToggle={onToggle}
        onCopyCode={onCopyCode}
      />,
    );

    const trigger = host.querySelector<HTMLButtonElement>('[data-room-capsule-trigger]')!;
    const copyBtn = host.querySelector<HTMLButtonElement>('[data-capsule-room-code]')!;
    expect(trigger.tagName).toBe('BUTTON');
    expect(copyBtn.tagName).toBe('BUTTON');
    expect(trigger.contains(copyBtn)).toBe(false);
    expect(trigger.querySelector('button, [role="button"]')).toBeNull();

    // Error status uses structured prop (red dot + error text color), independent of English copy
    expect(trigger.querySelector('span')?.style.backgroundColor).toBe('rgb(230, 57, 70)');
    expect(trigger.querySelector<HTMLElement>('[data-capsule-role-badge]')?.style.color).toBe('rgb(252, 165, 165)');

    // Focusing room-code button and activating copies without bubbling to onToggle
    copyBtn.focus();
    await click(copyBtn);
    expect(onCopyCode).toHaveBeenCalledTimes(1);
    expect(onToggle).not.toHaveBeenCalled();

    // Connecting status renders blue dot & bright blue badge even with localized English label
    await mount(
      <RoomCapsuleTrigger
        expanded={false}
        canManageRoom
        hasRoom
        connectionStatus="connecting"
        capsuleTitle="Alpha Room"
        roomCode="654321"
        copiedKey="capsule"
        playerCount={1}
        specCount={0}
        roleBadgeText="Connecting..."
        onToggle={onToggle}
        onCopyCode={onCopyCode}
      />,
    );
    expect(host.querySelector('[data-room-capsule-trigger] span')?.getAttribute('style')).toContain('rgb(0, 180, 216)');
  });

  it('closes PlayerNameUidPopover on card mouseLeave, portals into open <dialog>, clears top bar, and stops Escape propagation', async () => {
    vi.useFakeTimers();
    const parentEscSpy = vi.fn();
    window.addEventListener('keydown', parentEscSpy);
    try {
      const host = await mount(
        <dialog open>
          <PlayerNameUidPopover uid="1234-5678-9012">DialogPilot</PlayerNameUidPopover>
        </dialog>,
      );
      const dialog = host.querySelector('dialog')!;
      const anchor = host.querySelector<HTMLElement>('[data-member-name="1234-5678-9012"]')!;

      // Mock anchor near the fixed y = 8..40px top bar -> popover must flip below (top >= 44px)
      vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(80, 48, 90, 20));
      act(() => { anchor.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });

      const popup = dialog.querySelector<HTMLElement>('[data-member-uid-popover="1234-5678-9012"]')!;
      expect(popup).not.toBeNull();
      expect(popup.parentElement).toBe(dialog);

      // Force offsetHeight = 36 and trigger resize so 48 - 36 = 12 < 44 flips below anchor
      Object.defineProperty(popup, 'offsetHeight', { configurable: true, value: 36 });
      act(() => { window.dispatchEvent(new Event('resize')); });
      expect(popup.style.transform).toBe('');
      expect(Number.parseFloat(popup.style.top)).toBeGreaterThanOrEqual(44);

      // Escape closes only the popover and does NOT bubble to parent modal listeners
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(dialog.querySelector('[data-member-uid-popover]')).toBeNull();
      expect(parentEscSpy).not.toHaveBeenCalled();

      // Re-open, move mouse onto popup card, then leave popup card -> closes cleanly after grace timer
      act(() => { anchor.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
      const popup2 = dialog.querySelector<HTMLElement>('[data-member-uid-popover="1234-5678-9012"]')!;
      act(() => {
        anchor.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: popup2 }));
        popup2.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      expect(popup2.isConnected).toBe(true);
      act(() => {
        popup2.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
        vi.advanceTimersByTime(260);
      });
      expect(dialog.querySelector('[data-member-uid-popover]')).toBeNull();
    } finally {
      window.removeEventListener('keydown', parentEscSpy);
    }
  });

  it('wires LobbyIdentityBar copy feedback and cleans up UnifiedMultiplayerLobby timer on unmount', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { language: 'zh-CN', clipboard: { writeText } });
    useAppStore.setState({ screen: 'lobby', identity: SAMPLE_IDENTITY });

    const host = await mount(<UnifiedMultiplayerLobby />);
    const input = host.querySelector<HTMLInputElement>('[data-lobby-nickname-input]')!;
    await click(input);
    const copyBtn = document.querySelector<HTMLButtonElement>('[data-copy-member-uid="1234-5678-9012"]')!;
    expect(copyBtn).not.toBeNull();
    await act(async () => {
      copyBtn.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith('1234-5678-9012');
    expect(copyBtn.textContent).toContain('已复制');

    // Unmounting before 1500ms timer expires must not throw or warn
    await unmount();
    act(() => { vi.advanceTimersByTime(2000); });
  });
});

describe('Issue #96 — Form Validation Boundaries', () => {
  it('clamps LogPolicy.setRetention days to [1, 365] and allows retrying failed SystemGeneralAndCacheTab saves without Enter+blur double submit', async () => {
    const policy = new LogPolicy({ persistLevel: true, retentionDays: 0 });
    expect(policy.retentionDays).toBe(1);
    policy.setRetention(1024, 0);
    expect(policy.retentionDays).toBe(1);
    expect(localStorage.getItem(LOG_RETENTION_DAYS_STORAGE_KEY)).toBe('1');
    policy.setRetention(1024, 999);
    expect(policy.retentionDays).toBe(365);

    // Retry after failed save + zero double-submit on Enter followed by sync blur
    const setRetentionSpy = vi.spyOn(offlineLogger, 'setRetentionDays')
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce(0);
    vi.spyOn(offlineLogger, 'getStats').mockResolvedValue({
      totalRecords: 0,
      estimatedBytes: 0,
      maxBytes: 10 * 1024 * 1024,
      retentionDays: 7,
      currentLevel: 'Info',
      oldestTimestampMs: null,
      newestTimestampMs: null,
    });
    const host = await mount(<SystemGeneralAndCacheTab onCopyText={vi.fn()} />);
    const input = host.querySelector<HTMLInputElement>('[data-log-retention-input]')!;

    setInput(input, '30');
    input.focus();
    await act(async () => {
      // Focused Enter triggers synchronous e.currentTarget.blur() -> must still only commit ONCE
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    // First attempt failed -> called ONCE (no Enter+blur double submit)
    expect(setRetentionSpy).toHaveBeenCalledTimes(1);
    expect(setRetentionSpy).toHaveBeenCalledWith(30);

    // Retrying exact same value 30 succeeds because lastCommittedRetentionRef was NOT updated before await resolved
    input.focus();
    await act(async () => {
      input.blur();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(setRetentionSpy).toHaveBeenCalledTimes(2);
    expect(setRetentionSpy).toHaveBeenLastCalledWith(30);
  });

  it('handles "0" accurately in ScoreboardInlineEditors and clamps round count 0 -> 1 in useScoreboardPopovers', async () => {
    const onCommit = vi.fn();
    const host = await mount(
      <ValueEditorPopup
        snapshot={makeSnapshot({ redGold: 200 })}
        valEditor={{ target: 'red-gold', pos: { left: 10, top: 10 }, draft: '0' }}
        onClose={vi.fn()}
        onDraftChange={vi.fn()}
        onCommit={onCommit}
      />,
    );
    const plusBtn = host.querySelector<HTMLButtonElement>('button[aria-label^="增加"]')!;
    const minusBtn = host.querySelector<HTMLButtonElement>('button[aria-label^="减少"]')!;
    const closeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!;
    expect(closeBtn).not.toBeNull();
    expect(minusBtn).not.toBeNull();
    await click(plusBtn);
    expect(onCommit).toHaveBeenCalledWith(false, 100);

    let roundState = { pos: { left: 10, top: 10 }, curDraft: '0', totDraft: '0' };
    await mount(
      <RoundEditorPopup
        roundEditor={roundState}
        onClose={vi.fn()}
        onChange={(updater) => { roundState = updater(roundState) ?? roundState; }}
        onCommit={vi.fn()}
      />,
    );
    const incTotal = host.querySelector<HTMLButtonElement>('button[aria-label="增加总局数"]')!;
    await click(incTotal);
    expect(roundState.totDraft).toBe('1');

    // Verify commitRoundEditor clamps "0" -> 1 instead of jumping back to snapshot.totalRounds (3)
    const onScoreEdit = vi.fn();
    let api!: ReturnType<typeof useScoreboardPopovers>;
    function Harness() {
      api = useScoreboardPopovers(
        makeSnapshot({ currentRound: 2, totalRounds: 3 }),
        { canManageRoom: true, canInspectTelemetry: true, controlsOnly: false, hudScale: 1 },
        { onScoreEdit },
      );
      return null;
    }
    await mount(<Harness />);
    act(() => { api.openValueEditorAt('rounds', new DOMRect(0, 0, 50, 20)); });
    act(() => {
      api.popovers.onRoundEditorChange((prev) => prev ? { ...prev, curDraft: '0', totDraft: '0' } : null);
    });
    act(() => { api.popovers.onCommitRoundEditor(); });
    expect(onScoreEdit).toHaveBeenCalledWith('rounds', 1, 1);
  });

  it('rejects empty string and trailing garbage in LidarCard & useCameraSettings, resets lidarNoiseMm, and labels all peripheral inputs', async () => {
    const onConfigure = vi.fn();
    const status: SensorsBridgeStatus = {
      ...DEFAULT_SENSORS_STATUS,
      enabled: true,
      cameraMode: 'uvc-mjpeg',
      cameraWidth: 1280,
      cameraHeight: 720,
      cameraFps: 60,
      cameraExposureMs: 2.0,
      cameraGainDb: 6.0,
      cdcSerialEnabled: true,
      mid360UdpEnabled: true,
      mid360TargetHost: '192.168.1.2',
      lidarNoiseMm: 4.5,
    };
    const host = await mount(
      <AlgorithmPeripheralsSection sensorsStatus={status} unlocked onConfigure={onConfigure} />,
    );

    // Open all advanced panels & custom camera resolution to verify aria-label on every input
    await click(host.querySelector('[data-serial-advanced-toggle]'));
    await click(host.querySelector('[data-camera-advanced-toggle]'));
    await click(host.querySelector('[data-lidar-advanced-toggle]'));
    const resSelect = host.querySelector<HTMLSelectElement>('[data-camera-resolution-select]')!;
    act(() => {
      resSelect.value = 'custom';
      resSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const allInputs = Array.from(host.querySelectorAll<HTMLInputElement>('input[type="text"]'));
    expect(allInputs.length).toBeGreaterThanOrEqual(14);
    for (const input of allInputs) {
      expect(input.getAttribute('aria-label')?.trim().length).toBeGreaterThan(0);
    }

    // Empty string & trailing suffix rejected on Lidar noise, camera gain, and custom width
    const lidarNoise = host.querySelector<HTMLInputElement>('input[aria-label="测距噪声 (mm)"]')!;
    const camGain = host.querySelector<HTMLInputElement>('input[aria-label="增益 (dB)"]')!;
    const camWidth = host.querySelector<HTMLInputElement>('input[aria-label="自定义宽度"]')!;
    const pressEnter = (el: HTMLInputElement) => act(() => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    setInput(lidarNoise, '');
    pressEnter(lidarNoise);
    setInput(lidarNoise, '5mm');
    pressEnter(lidarNoise);
    setInput(camGain, '');
    pressEnter(camGain);
    setInput(camWidth, '640px');
    pressEnter(camWidth);
    expect(onConfigure).not.toHaveBeenCalled();

    // Lidar reset default also resets lidarNoiseMm to 0
    await click(host.querySelector('[data-lidar-reset-btn]'));
    expect(onConfigure).toHaveBeenCalledWith({
      mid360SourceHost: '',
      mid360TargetHost: '',
      mid360TargetPort: 56301,
      lidarNoiseMm: 0,
    });
  });

  it('guards DirectJoinCard Enter on busy, SoloSetupPanel handleLaunch re-entry, and nickname length/whitespace in IdentityModal & RoomMembersAndAdminsSection', async () => {
    const onJoin = vi.fn();
    const host = await mount(<DirectJoinCard busy connecting onJoin={onJoin} />);
    const codeInput = host.querySelector<HTMLInputElement>('[data-lobby-room-code-input]')!;
    setInput(codeInput, '123456');
    act(() => { codeInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(onJoin).not.toHaveBeenCalled();

    // SoloSetupPanel double-click re-entry guard
    let resolveStart!: () => void;
    const startSoloSession = vi.fn(() => new Promise<void>((r) => { resolveStart = r; }));
    useAppStore.getState().registerCommands({ startSoloSession });
    await mount(<SoloSetupPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const launchBtn = host.querySelector<HTMLButtonElement>('[data-start-match-confirm]')!;
    await act(async () => {
      launchBtn.click();
      launchBtn.click();
      await Promise.resolve();
    });
    expect(startSoloSession).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveStart();
      await Promise.resolve();
      await Promise.resolve();
    });

    // IdentityModal maxLength=32 & whitespace-only rejection
    const createIdentity = vi.fn();
    useAppStore.getState().registerCommands({ createIdentity });
    await mount(<IdentityModal isOpen defaultTab="create" />);
    const idInput = host.querySelector<HTMLInputElement>('[data-identity-display-name-input]')!;
    const idBtn = host.querySelector<HTMLButtonElement>('[data-identity-create-btn]')!;
    expect(idInput.maxLength).toBe(32);
    setInput(idInput, '   ');
    expect(idBtn.disabled).toBe(true);
    expect(createIdentity).not.toHaveBeenCalled();

    // RoomMembersAndAdminsSection maxLength=32 & whitespace-only rejection
    const onSaveRemark = vi.fn();
    await mount(
      <RoomMembersAndAdminsSection
        members={[]}
        selfUid="1234-5678-9012"
        hostUid="1234-5678-9012"
        ownerUid="1234-5678-9012"
        isLocalHost
        isLocalAdmin
        remarkDraft="   "
        onRemarkDraftChange={vi.fn()}
        onSaveRemark={onSaveRemark}
        onToggleAdmin={vi.fn()}
        onTransferHost={vi.fn()}
        onKickMember={vi.fn()}
      />,
    );
    const remarkInput = host.querySelector<HTMLInputElement>('[data-member-editor] input')!;
    const saveBtn = host.querySelector<HTMLButtonElement>('[data-member-editor] button')!;
    expect(remarkInput.maxLength).toBe(32);
    expect(saveBtn.disabled).toBe(true);
    act(() => { remarkInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(onSaveRemark).not.toHaveBeenCalled();
  });
});

describe('Issue #96 — Probes, CSV Revoke, Micro-UX, Clipboard & Accessibility', () => {
  it('unlocks useRelayProbes after reject or falsy result via .catch().finally()', async () => {
    const relay: RelayEndpointConfig = { id: 'r1', kind: 'mqtt', url: 'wss://fail.invalid/mqtt', enabled: true };
    useAppStore.setState({ relays: [relay] });
    vi.spyOn(probes, 'probeMqttRelay')
      .mockRejectedValueOnce(new Error('network boom'))
      .mockResolvedValueOnce(null);

    const host = await mount(<SystemNetworkAndToolsTab />);
    const testBtn = host.querySelector<HTMLButtonElement>('[data-test-relay-btn]')!;
    const testAllBtn = host.querySelector<HTMLButtonElement>('[data-test-all-relays-btn]')!;

    await click(testBtn);
    await act(async () => { await Promise.resolve(); });
    expect(host.querySelector('[data-relay-test-status="unreachable"]')).not.toBeNull();
    expect(testBtn.disabled).toBe(false);
    expect(testAllBtn.disabled).toBe(false);

    // Second probe returning falsy null also settles cleanly & unlocks
    await click(testBtn);
    await act(async () => { await Promise.resolve(); });
    expect(testBtn.disabled).toBe(false);
    expect(testAllBtn.disabled).toBe(false);
  });

  it('delays CSV URL.revokeObjectURL by 1000ms and passes commands in useSimSelection.handleDownload', async () => {
    vi.useFakeTimers();
    const origCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const origRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    const createUrl = vi.fn(() => 'blob:scope-csv');
    const revokeUrl = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrl });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeUrl });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);

    try {
      useAppStore.getState().pushOscilloscopeSample({ timestampS: 1, values: { stage_remain_time: 100 } });
      useAppStore.getState().pushOscilloscopeSample({ timestampS: 2, values: { stage_remain_time: 99 } });
      const host = await mount(<OscilloscopeOverlay isOpen />);
      await click(host.querySelector('[data-scope-add-field="stage_remain_time"]'));
      const exportBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('导出 CSV'))!;
      await click(exportBtn);
      expect(createUrl).toHaveBeenCalledTimes(1);
      expect(revokeUrl).not.toHaveBeenCalled();
      act(() => { vi.advanceTimersByTime(1000); });
      expect(revokeUrl).toHaveBeenCalledWith('blob:scope-csv');

      // useSimSelection passes 3rd arg `commands` to notifyDesktopClientDownload
      const openDesktopDownload = vi.fn();
      useAppStore.getState().registerCommands({ openDesktopDownload });
      let modeApi!: ReturnType<typeof useControlMode>;
      function ModeHarness() {
        modeApi = useControlMode();
        return null;
      }
      await mount(<ModeHarness />);
      modeApi.handleDownload();
      expect(openDesktopDownload).toHaveBeenCalledTimes(1);
    } finally {
      if (origCreate) Object.defineProperty(URL, 'createObjectURL', origCreate);
      else Reflect.deleteProperty(URL, 'createObjectURL');
      if (origRevoke) Object.defineProperty(URL, 'revokeObjectURL', origRevoke);
      else Reflect.deleteProperty(URL, 'revokeObjectURL');
    }
  });

  it('preserves SiteStatsBadge online count across visibilitychange tab switches without flashing blank', async () => {
    vi.useFakeTimers();
    vi.stubEnv('DEV', false);
    vi.stubGlobal('location', new URL('https://simmaster.app/'));
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    let resolveNext!: (resp: Response) => void;
    const fetchStats = vi.fn()
      .mockResolvedValueOnce(Response.json({ online: 7, todayDau: 12, totalUniqueVisitors: 99 }))
      .mockResolvedValueOnce(Response.json({ online: 7, todayDau: 12, totalUniqueVisitors: 99 }))
      .mockImplementationOnce(() => new Promise<Response>((r) => { resolveNext = r; }));
    vi.stubGlobal('fetch', (url: string) => url.startsWith('/api/stats') ? fetchStats() : Promise.resolve(Response.json({})));

    function StatsPage() {
      useSiteStatsHeartbeat();
      return <SiteStatsBadge />;
    }
    const host = await mount(<StatsPage />);
    expect(host.textContent).toBe('在线 7 · 今日 12 · 累计 99');

    // Switching to background & returning keeps the previous valid count while fresh beat is in-flight
    hidden.mockReturnValue(true);
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(host.textContent).toBe('在线 7 · 今日 12 · 累计 99');

    hidden.mockReturnValue(false);
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(host.textContent).toBe('在线 7 · 今日 12 · 累计 99');

    await act(async () => {
      resolveNext(Response.json({ online: 9, todayDau: 15, totalUniqueVisitors: 101 }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.textContent).toBe('在线 9 · 今日 15 · 累计 101');
  });

  it('keeps Robot Origin untouched on Oscilloscope3dMarkerTab Select All & Clear All, auto-resets ConnectedEnginePanel copy checkmark, avoids double # in URLs, and cleans AssetCacheTree timer', async () => {
    vi.useFakeTimers();
    // 1. 3D markers Select All / Clear All never alter top Robot Origin toggle
    toggleRobotOrigin();
    expect(getShowRobotOrigin()).toBe(true);
    const host = await mount(<Oscilloscope3dMarkerTab profileId="wheel_leg" robotId={3} liveRobotOverride={null} />);
    await click(host.querySelector('[data-marker-action="select-all"]'));
    expect(getShowRobotOrigin()).toBe(true);
    expect(getSelectedMarkerIds().size).toBeGreaterThan(1);
    await click(host.querySelector('[data-marker-action="clear-all"]'));
    expect(getShowRobotOrigin()).toBe(true);
    expect(getSelectedMarkerIds().has(ROBOT_ORIGIN_MARKER_ID)).toBe(true);
    expect(getSelectedMarkerIds().size).toBe(1);

    // 2. ConnectedEnginePanel 2s copy checkmark reset + reset on code rotation
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { language: 'en-US', clipboard: { writeText } });
    const makeEngine = (pairingCode: string) => ({
      connected: true, paired: false, controller: true, leaseEpoch: 1,
      canManageLan: true, canShutdown: false, action: null, error: null,
      status: { enabled: true, addresses: ['192.168.1.5:18740'], pairingCode },
      toggleLan: vi.fn(), retryLan: vi.fn(), disconnect: vi.fn(), shutdown: vi.fn(),
    });
    await mount(<ConnectedEnginePanel engine={makeEngine('code-aaa')} />, 'en-US');
    const copyBtn = host.querySelector<HTMLButtonElement>('[data-handoff-action="copy-code"]')!;
    await click(copyBtn);
    expect(copyBtn.title).toBe('Copied to clipboard');
    act(() => { vi.advanceTimersByTime(2000); });
    expect(copyBtn.title).toBe('Copy');

    // Rotating code immediately resets checkmark
    await click(copyBtn);
    expect(copyBtn.title).toBe('Copied to clipboard');
    await mount(<ConnectedEnginePanel engine={makeEngine('code-bbb')} />, 'en-US');
    expect(host.querySelector<HTMLButtonElement>('[data-handoff-action="copy-code"]')?.title).toBe('Copy');

    // 3. URL hash check in DesktopHandoffOverlay & EngineConnectionPanel
    const onDownloadDesktop = vi.fn();
    await mount(
      <DesktopHandoffOverlay
        status="not-installed-fallback"
        downloadUrl="https://example.test/releases#latest"
        onDownloadDesktop={onDownloadDesktop}
      />,
    );
    const engineLink = host.querySelector<HTMLAnchorElement>('[data-handoff-action="download-engine"]')!;
    expect(engineLink.getAttribute('href')).toBe('https://example.test/releases#latest');
    await click(host.querySelector('[data-handoff-action="download-desktop"]'));
    expect(onDownloadDesktop).toHaveBeenCalledWith('https://example.test/releases#latest');

    await mount(
      <EngineConnectionPanel
        downloadUrl="https://example.test/releases"
        onDownloadDesktop={vi.fn()}
        onDetect={vi.fn()}
        onContinueWeb={vi.fn()}
      />,
    );
    expect(host.querySelector<HTMLAnchorElement>('[data-handoff-action="download-engine"]')?.getAttribute('href'))
      .toBe('https://example.test/releases#:~:text=SimMaster-Engine-');

    // 4. AssetCacheTree cleans up timer on unmount & TacticalToggleSwitch exposes aria-label
    await mount(
      <div>
        <TacticalToggleSwitch title="实时阴影" checked onChange={vi.fn()} />
        <OscilloscopeChannelSidebar
          channels={[]}
          cursorSample={{ timestampS: 1, values: { SyncTimeStamp: 1_798_743_581_170_376 } }}
          livePreviewSample={{ timestampS: 1, values: { SyncTimeStamp: 1_798_743_581_170_376 } }}
          onAddChannel={vi.fn()}
          onRemoveChannel={vi.fn()}
        />
        <AssetCacheTree
          tree={{
            totalFiles: 1, cachedFiles: 1, totalBytes: 12, cachedBytes: 12,
            subfolders: [],
            files: [{ name: 'a.glb', path: 'a.glb', fullUrl: 'http://192.168.1.2/a.glb', sizeBytes: 12, sha256: '12345678', cached: true, compression: 'none' }],
          }}
        />
      </div>,
    );
    expect(host.querySelector('button[role="switch"]')?.getAttribute('aria-label')).toBe('实时阴影');
    const syncRow = host.querySelector('[data-scope-field="SyncTimeStamp"]')!;
    expect(syncRow.textContent).toContain('SyncTimeStamp');
    expect(syncRow.textContent).toContain('uint64');
    expect(syncRow.textContent).toContain('1798743581170376 µs');
    await click(host.querySelector('[data-asset-file="a.glb"] button'));
    await unmount();
    act(() => { vi.advanceTimersByTime(2000); });
  });

  it('supports HTTP LAN fallback in shared clipboard.ts and keeps GlobalTopChromeView free of stale closures', async () => {
    const execCommand = vi.fn(() => true);
    vi.stubGlobal('navigator', { language: 'zh-CN', clipboard: undefined });
    Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand });
    await copyTextToClipboard('lan-copy-test');
    expect(execCommand).toHaveBeenCalledWith('copy');

    const onChange1 = vi.fn();
    const onChange2 = vi.fn();
    await mount(<GlobalTopChromeView inline activePopover="graphics" onActivePopoverChange={onChange1} />);
    await mount(<GlobalTopChromeView inline activePopover="graphics" onActivePopoverChange={onChange2} />);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onChange1).not.toHaveBeenCalled();
    expect(onChange2).toHaveBeenCalledWith('none');
  });
});
