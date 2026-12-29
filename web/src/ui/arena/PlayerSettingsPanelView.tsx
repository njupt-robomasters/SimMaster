import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { defaultSeatProfile } from '@/sim/seatVehicles';
import { isRobotSeatAvailableInArena } from '@/net/sync/ArenaMapCodec';
import {
  DEFAULT_RENDER_QUALITY,
  MatchStage,
  type ControlSource,
  type IspProfile,
  type QualityPreset,
  type SensorsBridgeStatus,
  type TeamSide,
} from '@/contracts';
import { togglePlatformFullscreen } from '@/app/PlatformShellAdapter';
import { currentTabLastRobotId } from '@/app/SessionPersistence';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { patchUserPreferences, readUserPreferences } from '@/app/UserPreferencesStore';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import type { AutoAimMode, ChassisPriority, WeaponPriority } from '@/sim/types';
import { DEFAULT_AUDIO_CONFIG, useAppStore } from '@/store';
import { useViewportHudScale } from '@/ui/common/ScaledAnchorBox';
import { applyImagingPreset, applyQualityPreset } from '@/ui/settings/graphicsPresetUtils';
import { useHudScale } from './arenaTheme';

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return Boolean(
    value &&
      (typeof value === 'object' || typeof value === 'function') &&
      typeof (value as PromiseLike<unknown>).then === 'function',
  );
}

export interface OfficialHudUiPrefs {
  showCrosshair: boolean;
  showMinimap: boolean;
  showCustomUi: boolean;
  keyboardControlSource: 'official' | 'custom';
  videoOrientation: 'normal' | 'reversed';
}

export interface PlayerVehicleConfig {
  team: TeamSide;
  robotId: number;
  profileId: string;
  controlSource: ControlSource;
  autoAimMode: AutoAimMode;
  sensitivity: number;
  chassisPriority: ChassisPriority;
  weaponPriority: WeaponPriority;
  powerLimitWatts: number;
  heatLimit: number;
  initialAmmo: number;
  spawnSlotIndex: number;
}

export interface PlayerSettingsPanelViewProps {
  isOpen: boolean;
  onClose: () => void;
  onApply?: (config: PlayerVehicleConfig) => void | Promise<boolean | void>;
  onSensitivityChange?: (sensitivity: number) => void;
  onPerformanceChange?: (
    robotId: number,
    chassisPriority: ChassisPriority,
    weaponPriority: WeaponPriority,
  ) => void;
  sensorsStatusOverride?: SensorsBridgeStatus;
  uiPrefs?: OfficialHudUiPrefs;
  onUiPrefsChange?: (patch: Partial<OfficialHudUiPrefs>) => void;
  onClearCustomUi?: () => void;
}

function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target.tagName === 'TEXTAREA') return true;
  if (target.tagName === 'INPUT') {
    const inputType = (target as HTMLInputElement).type?.toLowerCase() ?? 'text';
    return !['range', 'checkbox', 'radio', 'button'].includes(inputType);
  }
  return false;
}

const SEAT_ROLES: Record<number, string> = {
  1: '重装',
  2: '工程',
  3: '步兵',
  4: '步兵',
  5: '步兵',
  6: '空中',
  7: '哨兵',
};

const DEFAULT_UI_PREFS: OfficialHudUiPrefs = {
  showCrosshair: true,
  showMinimap: true,
  showCustomUi: true,
  keyboardControlSource: 'official',
  videoOrientation: 'normal',
};

interface PlayerPanelPrefs {
  autoAimMode: AutoAimMode;
  sensitivity: number;
  chassisPriority: ChassisPriority;
  weaponPriority: WeaponPriority;
  uiPrefs: OfficialHudUiPrefs;
}

const DEFAULT_PLAYER_PANEL_PREFS: PlayerPanelPrefs = {
  autoAimMode: 'enemy',
  sensitivity: 36,
  chassisPriority: 'health',
  weaponPriority: 'cooling',
  uiPrefs: { ...DEFAULT_UI_PREFS },
};

function readHydratedPlayerPanelPrefs(): PlayerPanelPrefs {
  const saved = readUserPreferences().playerPrefs;
  if (!saved) {
    return {
      ...DEFAULT_PLAYER_PANEL_PREFS,
      uiPrefs: { ...DEFAULT_UI_PREFS },
    };
  }
  return {
    autoAimMode: saved.autoAimMode ?? DEFAULT_PLAYER_PANEL_PREFS.autoAimMode,
    sensitivity: saved.sensitivity ?? DEFAULT_PLAYER_PANEL_PREFS.sensitivity,
    chassisPriority: saved.chassisPriority ?? DEFAULT_PLAYER_PANEL_PREFS.chassisPriority,
    weaponPriority: saved.weaponPriority ?? DEFAULT_PLAYER_PANEL_PREFS.weaponPriority,
    uiPrefs: {
      ...DEFAULT_UI_PREFS,
      ...saved.uiPrefs,
    },
  };
}

let lastAppliedPrefs: PlayerPanelPrefs = readHydratedPlayerPanelPrefs();

function persistPlayerPanelPrefs(next: PlayerPanelPrefs): void {
  lastAppliedPrefs = {
    ...next,
    uiPrefs: { ...next.uiPrefs },
  };
  patchUserPreferences({
    playerPrefs: {
      autoAimMode: next.autoAimMode,
      sensitivity: next.sensitivity,
      chassisPriority: next.chassisPriority,
      weaponPriority: next.weaponPriority,
      uiPrefs: { ...next.uiPrefs },
    },
  });
}

function formatSeatCode(robotId: number): string {
  const blue = robotId >= 100;
  const num = blue ? robotId - 100 : robotId;
  return `${blue ? 'B' : 'R'}${num}`;
}

function formatSeatFull(robotId: number): string {
  const blue = robotId >= 100;
  const num = blue ? robotId - 100 : robotId;
  const side = blue ? '蓝' : '红';
  const role = SEAT_ROLES[num] ?? '战车';
  return `${formatSeatCode(robotId)} - ${side} ${num} ${role}`;
}

function InfoDot({ tip }: { tip: string }) {
  return (
    <span
      title={tip}
      className="inline-flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded-full bg-[#323844] text-[10px] font-bold leading-none text-[#B6C0CC] cursor-help"
    >
      i
    </span>
  );
}

const COMBO_CLS =
  'h-[30px] w-full rounded-[3px] border border-[#3B424E] bg-[#242830] px-2 text-[12px] outline-none focus:border-[#42C4DC] cursor-pointer disabled:border-[#313742] disabled:bg-[#1E2229] disabled:opacity-50 disabled:cursor-not-allowed';

function ComboRow({
  label,
  value,
  options,
  onChange,
  widthClass = 'w-[118px]',
  valueColor = '#42C4DC',
  disabled,
  tip,
  dataAttr,
}: {
  label: string;
  value: string;
  options: ReadonlyArray<readonly [string, string]>;
  onChange: (val: string) => void;
  widthClass?: string;
  valueColor?: string;
  disabled?: boolean;
  tip?: string;
  dataAttr?: string;
}) {
  return (
    <div
      className="grid items-center gap-2"
      style={{ gridTemplateColumns: `1fr ${widthClass === 'w-[110px]' ? '110px' : '118px'}` }}
      {...(dataAttr ? { [dataAttr]: true } : undefined)}
    >
      <div className="flex items-center gap-[5px] min-w-0">
        <span
          className={`text-[12.8px] truncate ${disabled ? 'text-[#7E8896]' : 'text-[#B4C6DA]'}`}
        >
          {label}
        </span>
        {tip && <InfoDot tip={tip} />}
      </div>
      <select
        aria-label={label}
        disabled={disabled}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={COMBO_CLS}
        style={{ color: valueColor }}
      >
        {options.map(([v, text]) => (
          <option key={v} value={v} className="bg-[#1D2026] text-[#E8EEF5]">
            {text}
          </option>
        ))}
      </select>
    </div>
  );
}

function OfficialSliderRow({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
}) {
  return (
    <div className="space-y-[4px]">
      <div className="flex items-center justify-between">
        <span className="text-[12.8px] text-[#B4C6DA]">{label}</span>
        <span className="text-[12.8px] font-semibold font-mono text-[#42C4DC]">{value}</span>
      </div>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={1}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full h-[4px] accent-[#3BAFE0] cursor-pointer"
      />
    </div>
  );
}

/**
 * Official RoboMaster Student Client & Native SimMaster P-Key Settings Panel (`1380px`).
 * Preserves Native dark colors (`#1D2026` shell, `#191C22` header, `#16191F` footer),
 * 4 crisp distinct bordered sub-cards (`登录` | `性能设置` + `图传` | `硬件设置/图形设置` | `UI 设置/操作设置`),
 * exact official copy & tooltips, dropdown-based seat login/logout, and immediate live setting propagation.
 */
export function PlayerSettingsPanelView({
  isOpen,
  onClose,
  onApply,
  onSensitivityChange,
  onPerformanceChange,
  sensorsStatusOverride,
  uiPrefs: controlledUiPrefs,
  onUiPrefsChange,
  onClearCustomUi,
}: PlayerSettingsPanelViewProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const panelScale = useViewportHudScale(1380 + 32, 462 + 32, 0, 1);
  const fitScale = Math.min(useHudScale(), panelScale);

  const arenaId = useAppStore((s) => s.arenaId);
  const arenaCatalog = useAppStore((s) => s.arenaCatalog);
  const selectedTeam = useAppStore((s) => s.selectedTeam);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const controlSource = useAppStore((s) => s.controlSource);
  const audioConfig = useAppStore((s) => s.audioConfig);
  const renderQuality = useAppStore((s) => s.renderQuality);
  const roomMembers = useAppStore((s) => s.roomMembers);
  const lobbyRules = useAppStore((s) => s.lobbyRules);
  const identity = useAppStore((s) => s.identity);
  const capabilities = useAppStore((s) => s.capabilities);
  const storeSensorsStatus = useAppStore((s) => s.sensorsStatus);
  const sensorsStatus = sensorsStatusOverride ?? storeSensorsStatus;
  const matchSnapshot = useAppStore((s) => s.matchSnapshot);
  const {
    commands,
    patchAudioConfig,
    patchRenderQuality,
    pushToast,
  } = useAppStore.getState();

  const activeArena = arenaCatalog.find((a) => a.id === arenaId) ?? arenaCatalog[0];
  const redSeats = activeArena?.redSeatIds ?? [1, 3, 4, 6, 7];
  const blueSeats = activeArena?.blueSeatIds ?? [101, 103, 104, 106, 107];
  const allSeats = useMemo(() => [...redSeats, ...blueSeats], [redSeats, blueSeats]);
  const loggedIn = selectedTeam !== 'spectator' && selectedRobotId > 0;
  const allowManualSentryControl = lobbyRules.allowManualSentryControl;
  const canLogin = (robotId: number) => isRobotSeatAvailableInArena(arenaId, robotId, lobbyRules);
  const seatRestriction = (robotId: number) => robotId % 100 === 7 ? '房间已关闭手动操作哨兵' : '暂未开放';
  const hasSentrySeat = allSeats.some((id) => id % 100 === 7);

  const pickDefaultSeat = () => {
    if (loggedIn && canLogin(selectedRobotId)) return selectedRobotId;
    const last = currentTabLastRobotId();
    if (last && allSeats.includes(last) && canLogin(last)) return last;
    if (redSeats.includes(3) && canLogin(3)) return 3;
    return allSeats.find(canLogin) ?? 0;
  };

  const [selectedSlotId, setSelectedSlotId] = useState<number>(pickDefaultSeat);
  const [sensitivity, setSensitivity] = useState(() => readHydratedPlayerPanelPrefs().sensitivity);
  const [chassisPriority, setChassisPriority] = useState<ChassisPriority>(
    () => readHydratedPlayerPanelPrefs().chassisPriority,
  );
  const [weaponPriority, setWeaponPriority] = useState<WeaponPriority>(
    () => readHydratedPlayerPanelPrefs().weaponPriority,
  );
  const [localUiPrefs, setLocalUiPrefs] = useState<OfficialHudUiPrefs>(
    () => readHydratedPlayerPanelPrefs().uiPrefs,
  );
  const [conflictMsg, setConflictMsg] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);

  // Hydrate persisted player preferences (sensitivity + HUD UI toggles) into parent viewport on mount (F5 recovery at t=0).
  const didMountHydrateRef = useRef(false);
  useEffect(() => {
    if (didMountHydrateRef.current) return;
    didMountHydrateRef.current = true;
    const saved = readUserPreferences().playerPrefs;
    if (!saved) return;
    const hydrated = readHydratedPlayerPanelPrefs();
    lastAppliedPrefs = hydrated;
    if (saved.sensitivity !== undefined) {
      onSensitivityChange?.(hydrated.sensitivity);
    }
    if (saved.uiPrefs) {
      onUiPrefsChange?.({ ...hydrated.uiPrefs });
    }
  }, [onSensitivityChange, onUiPrefsChange]);

  const uiPrefs = controlledUiPrefs ?? localUiPrefs;
  const updateUiPrefs = (patch: Partial<OfficialHudUiPrefs>) => {
    const next = { ...uiPrefs, ...patch };
    persistPlayerPanelPrefs({
      ...lastAppliedPrefs,
      sensitivity,
      chassisPriority,
      weaponPriority,
      uiPrefs: next,
    });
    if (!controlledUiPrefs) setLocalUiPrefs(next);
    onUiPrefsChange?.(patch);
  };

  useEffect(() => {
    if (!isOpen) return;
    const hydrated = readHydratedPlayerPanelPrefs();
    lastAppliedPrefs = hydrated;
    setSelectedSlotId(pickDefaultSeat());
    setSensitivity(hydrated.sensitivity);
    if (!controlledUiPrefs) setLocalUiPrefs(hydrated.uiPrefs);
    const liveInternal = loggedIn
      ? simMasterRuntime?.session?.getRefereeEngine?.()?.getRobotInternal?.(selectedRobotId)
      : undefined;
    setChassisPriority(liveInternal?.chassisPriority ?? hydrated.chassisPriority);
    setWeaponPriority(liveInternal?.weaponPriority ?? hydrated.weaponPriority);
    setConflictMsg(null);
    setLoginBusy(false);
  }, [isOpen, loggedIn, selectedRobotId, redSeats, allSeats, allowManualSentryControl, controlledUiPrefs]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (useAppStore.getState().openOverlays.identityModal) return;
      const panel = panelRef.current;
      if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey && panel && panel.scrollWidth > panel.clientWidth) {
        // The logged-in HUD also claims Tab. Keep keyboard navigation inside the dialog.
        const controls = Array.from(panel.querySelectorAll<HTMLElement>('button:enabled, select:enabled, input:enabled'));
        const current = controls.findIndex((control) => control === document.activeElement);
        const next = e.shiftKey ? (current <= 0 ? controls.length - 1 : current - 1) : (current + 1) % controls.length;
        e.preventDefault();
        e.stopImmediatePropagation();
        controls[next].focus();
        return;
      }
      if (isTextEntryTarget(e.target)) return;
      if (e.key === 'Escape' || e.code === 'Escape' || e.code === 'KeyP') {
        e.preventDefault();
        onClose();
        e.stopImmediatePropagation();
        e.stopPropagation();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const getSeatOccupant = (robotId: number) =>
    roomMembers.find(
      (m) => m.isOnline && m.role === 0 && m.robotId === robotId && (!identity || m.publicPlayerId !== identity.publicPlayerId),
    );

  const activeSeatForPerf = loggedIn ? selectedRobotId : selectedSlotId;
  const liveRobot = matchSnapshot?.robots.find((r) => r.robotId === activeSeatForPerf);
  const isHeroSeat = activeSeatForPerf % 100 === 1;
  const isSentrySeat = activeSeatForPerf % 100 === 7;
  const perfLocked = matchSnapshot?.stage === MatchStage.InProgress || isSentrySeat;

  const emitApplyConfig = (
    team: TeamSide,
    robotId: number,
    overrides?: Partial<{ chassisPriority: ChassisPriority; weaponPriority: WeaponPriority; sensitivity: number }>,
  ): void | Promise<boolean | void> => {
    const isSpec = team === 'spectator' || robotId <= 0;
    const effectiveId = isSpec ? 0 : robotId;
    const nextChassis = overrides?.chassisPriority ?? chassisPriority;
    const nextWeapon = overrides?.weaponPriority ?? weaponPriority;
    const nextSens = overrides?.sensitivity ?? sensitivity;
    persistPlayerPanelPrefs({
      ...lastAppliedPrefs,
      sensitivity: nextSens,
      chassisPriority: nextChassis,
      weaponPriority: nextWeapon,
      uiPrefs,
    });
    if (onApply) {
      return onApply({
        team: isSpec ? 'spectator' : team,
        robotId: effectiveId,
        profileId: isSpec ? selectedProfileId : simMasterRuntime?.multiplayer?.getSeatProfile?.(effectiveId)
          ?? simMasterRuntime?.session?.getSeatProfile?.(effectiveId) ?? defaultSeatProfile(effectiveId),
        controlSource,
        autoAimMode: lastAppliedPrefs.autoAimMode,
        sensitivity: nextSens,
        chassisPriority: nextChassis,
        weaponPriority: nextWeapon,
        powerLimitWatts: liveRobot?.chassisPowerLimitWatts ?? 80,
        heatLimit: liveRobot?.heatLimit ?? 200,
        initialAmmo: liveRobot?.ammoRemaining ?? 200,
        spawnSlotIndex: 0,
      });
    }
    return commands.selectSeat?.(effectiveId, isSpec ? 1 : 0);
  };

  const isSelectedCurrentSeat = loggedIn && selectedSlotId === selectedRobotId;
  const selectedOccupant = getSeatOccupant(selectedSlotId);
  const selectedSeatBlocked = !isSelectedCurrentSeat && !canLogin(selectedSlotId);

  const handleLoginLogoutClick = () => {
    if (loginBusy) return;

    const finalizeSuccess = (kind: 'info' | 'success', msg: string) => {
      pushToast(kind, msg);
      onClose();
    };
    const handleApplyError = (err: unknown, fallbackZh: string) => {
      const msg = localizeRuntimeError(err, fallbackZh);
      setConflictMsg(msg);
      pushToast('error', msg);
    };

    if (isSelectedCurrentSeat) {
      setConflictMsg(null);
      try {
        const res = emitApplyConfig('spectator', 0);
        if (isPromiseLike(res)) {
          setLoginBusy(true);
          Promise.resolve(res)
            .then((ok) => { if (ok !== false) finalizeSuccess('info', '已登出战车 · 返回观战席'); })
            .catch((err) => handleApplyError(err, '登出战车失败，请稍后重试'))
            .finally(() => setLoginBusy(false));
          return;
        }
        finalizeSuccess('info', '已登出战车 · 返回观战席');
      } catch (err) {
        handleApplyError(err, '登出战车失败，请稍后重试');
      }
      return;
    }
    if (selectedSeatBlocked) {
      setConflictMsg(seatRestriction(selectedSlotId));
      return;
    }
    if (selectedOccupant) {
      setConflictMsg(`登录角色已存在：${formatSeatCode(selectedSlotId)} 已被 ${selectedOccupant.displayName} 占用`);
      return;
    }
    setConflictMsg(null);
    const targetTeam: TeamSide = selectedSlotId >= 100 ? 'blue' : 'red';
    const seatLabel = formatSeatFull(selectedSlotId);
    try {
      const res = emitApplyConfig(targetTeam, selectedSlotId);
      if (isPromiseLike(res)) {
        setLoginBusy(true);
        Promise.resolve(res)
          .then((ok) => { if (ok !== false) finalizeSuccess('success', `已登录成功：${seatLabel}`); })
          .catch((err) => handleApplyError(err, '登录席位失败，请稍后重试'))
          .finally(() => setLoginBusy(false));
        return;
      }
      finalizeSuccess('success', `已登录成功：${seatLabel}`);
    } catch (err) {
      handleApplyError(err, '登录席位失败，请稍后重试');
    }
  };

  const applyLivePerformance = (
    robotId: number,
    nextChassis: ChassisPriority,
    nextWeapon: WeaponPriority,
  ) => {
    if (robotId <= 0) return;
    if (onPerformanceChange) {
      onPerformanceChange(robotId, nextChassis, nextWeapon);
      return;
    }
    const cmd = useAppStore.getState().commands.setRobotPerformance;
    if (cmd) {
      cmd(robotId, nextChassis, nextWeapon);
      return;
    }
    const session = simMasterRuntime?.session;
    const ref = session?.getRefereeEngine?.();
    if (ref?.setPerformance) {
      ref.setPerformance(robotId, nextChassis, nextWeapon);
      const latest = session?.getLatestMatchSnapshot?.();
      if (latest) useAppStore.getState().setMatchSnapshot(latest);
    }
  };

  const handleResetPanel = () => {
    setSensitivity(36);
    setChassisPriority('health');
    setWeaponPriority('cooling');
    persistPlayerPanelPrefs({
      ...DEFAULT_PLAYER_PANEL_PREFS,
      uiPrefs: { ...DEFAULT_UI_PREFS },
    });
    patchAudioConfig({ ...DEFAULT_AUDIO_CONFIG });
    patchRenderQuality({
      ...DEFAULT_RENDER_QUALITY,
      mainImaging: { ...DEFAULT_RENDER_QUALITY.mainImaging },
      aimbotImaging: { ...DEFAULT_RENDER_QUALITY.aimbotImaging },
    });
    updateUiPrefs({ ...DEFAULT_UI_PREFS });
    onClearCustomUi?.();
    setConflictMsg(null);
    onSensitivityChange?.(36);
    if (loggedIn && !perfLocked) {
      applyLivePerformance(selectedRobotId, 'health', 'cooling');
    }
    pushToast('info', '已重置选手设置', 2400, 'settings:player-reset');
  };

  const handleChassisChange = (next: ChassisPriority) => {
    setChassisPriority(next);
    persistPlayerPanelPrefs({
      ...lastAppliedPrefs,
      sensitivity,
      chassisPriority: next,
      weaponPriority,
      uiPrefs,
    });
    if (loggedIn && !perfLocked) {
      applyLivePerformance(selectedRobotId, next, weaponPriority);
    }
  };

  const handleWeaponChange = (next: WeaponPriority) => {
    setWeaponPriority(next);
    persistPlayerPanelPrefs({
      ...lastAppliedPrefs,
      sensitivity,
      chassisPriority,
      weaponPriority: next,
      uiPrefs,
    });
    if (loggedIn && !perfLocked) {
      applyLivePerformance(selectedRobotId, chassisPriority, next);
    }
  };

  const handleSensitivityChange = (next: number) => {
    const clamped = Math.max(1, Math.min(100, Math.round(next)));
    setSensitivity(clamped);
    persistPlayerPanelPrefs({
      ...lastAppliedPrefs,
      sensitivity: clamped,
      chassisPriority,
      weaponPriority,
      uiPrefs,
    });
    onSensitivityChange?.(clamped);
  };

  const sfxPct = Math.round(audioConfig.sfxVolume * 100);
  const bgmPct = Math.round(audioConfig.bgmVolume * 100);
  const isFullscreen = typeof document !== 'undefined' && Boolean(document.fullscreenElement);
  const normalizedFps =
    renderQuality.maxFps === 0 || renderQuality.maxFps === 30 || renderQuality.maxFps === 120
      ? renderQuality.maxFps
      : 60;

  const hasActiveCamera = Boolean(sensorsStatus.enabled && sensorsStatus.cameraBandwidthMbps > 0);
  const linkActive = loggedIn || Boolean(capabilities.localEngineConnected && (sensorsStatus.enabled || sensorsStatus.cdcSerialAttached));
  const dotOnline = '#36D97C';
  const dotOffline = '#C84048';
  const vtSerialColor = sensorsStatus.cdcSerialAttached || loggedIn ? dotOnline : dotOffline;
  const vtUsbColor = hasActiveCamera || loggedIn ? dotOnline : dotOffline;
  const vtLinkColor = linkActive ? dotOnline : dotOffline;
  const vtRateColor = hasActiveCamera || loggedIn ? dotOnline : dotOffline;

  return (
    <div
      ref={panelRef}
      className="fixed inset-0 z-50 flex bg-[#05080E]/50 select-none md:items-center md:justify-center max-md:overflow-auto max-md:overscroll-contain max-md:scroll-p-3 max-md:p-3 max-md:touch-auto"
      role="dialog"
      aria-modal="true"
      aria-label="设置面板"
      data-player-settings-panel
      onFocusCapture={({ currentTarget: panel, target }) => {
        if (panel.scrollWidth <= panel.clientWidth || !target.matches(':focus-visible')) return;
        // Native focus can leave a partially visible slider clipped. Reveal its label, too.
        const column = target.closest<HTMLElement>('[data-player-settings-columns] > div');
        const fits = (el: HTMLElement) => el.offsetWidth <= panel.clientWidth && el.offsetHeight <= panel.clientHeight;
        const row = target.parentElement;
        const reveal = column && fits(column) ? column : row && fits(row) ? row : target;
        reveal.scrollIntoView({ block: 'nearest', inline: column && reveal !== column ? 'center' : 'nearest' });
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !loginBusy) onClose();
      }}
    >
      {/* Preserve native text and control sizes in a scrollable viewport on narrow screens. */}
      <div
        className="max-md:m-auto max-md:shrink-0 md:[transform:scale(var(--player-panel-scale))]"
        style={{ '--player-panel-scale': fitScale } as React.CSSProperties}
      >
        <div className="w-[1380px] flex flex-col overflow-hidden rounded-[5px] border border-[#3B424D] bg-[#1D2026]/95 shadow-[0_12px_40px_rgba(0,0,0,0.72)]">
          {/* TOP HEADER BAR (54px — Exact Native & Official RoboMaster Client Header) */}
          <div className="h-[54px] px-[24px] bg-[#191C22] border-b border-[#313640] flex items-center justify-between gap-4">
            <div className="flex items-center">
              <span className="text-[17px] font-bold text-[#F0F4F8]">设置面板</span>
              <span className="ml-[14px] mr-[28px] mt-[2px] text-[12px] text-[#7A8492]">SimMaster 2027</span>
              <button
                type="button"
                onClick={handleResetPanel}
                className="h-[28px] px-[14px] rounded-[3px] bg-[#2E333C] border border-[#4A5260] text-[12px] text-[#E4EAF0] hover:border-[#6A7688] hover:text-white transition-colors cursor-pointer"
              >
                一键重置
              </button>
              <span className="ml-[12px] text-[11.5px] text-[#9AA4B2]">一键重置所有设置项，请谨慎使用</span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-[8px] py-[4px] text-[12px] text-[#C4D0DF] hover:text-white transition-colors cursor-pointer"
              >
                P键关闭面板
              </button>
              <button
                type="button"
                onClick={onClose}
                data-player-settings-close
                aria-label="关闭设置面板"
                className="inline-flex h-[28px] w-[28px] items-center justify-center rounded-[3px] border border-[#3B424E] bg-[#252A33] text-[#C4D0DF] hover:border-[#6A7688] hover:bg-[#313743] hover:text-white transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* 4-COLUMN BORDERED SUB-CARDS BODY (Official 320/360/360/400 proportions in Native dark palette) */}
          <div
            data-player-settings-columns
            className="grid gap-[16px] px-[22px] py-[16px]"
            style={{ gridTemplateColumns: '0.92fr 1.04fr 1.04fr 1.14fr' }}
          >
            {/* COL 1: 登录 */}
            <div className="rounded-[4px] border border-[#363D48] bg-[#191C22]/75 p-[18px] flex flex-col gap-[14px]">
              <h3 className="text-[14.5px] font-bold text-[#EFF4F8]">登录</h3>

              <select
                aria-label="选择战车席位"
                data-login-seat-select
                value={String(selectedSlotId)}
                onChange={(e) => {
                  setConflictMsg(null);
                  setSelectedSlotId(Number(e.target.value));
                }}
                className="h-[38px] w-full rounded-[3px] border border-[#404754] bg-[#262A32] px-[12px] text-[13px] text-[#F0F4F8] outline-none focus:border-[#3CA8BC] cursor-pointer"
              >
                {allSeats.map((id) => {
                  const occ = getSeatOccupant(id);
                  const isCurrent = loggedIn && id === selectedRobotId;
                  const seatDisabled = !isCurrent && !canLogin(id);
                  const tag = isCurrent
                    ? '（当前已登录）'
                    : occ
                      ? `（${occ.displayName}）`
                      : seatDisabled
                        ? `（${seatRestriction(id)}）`
                        : '';
                  return (
                    <option
                      key={id}
                      value={String(id)}
                      disabled={Boolean(occ) || seatDisabled}
                      className="bg-[#1D2026] text-[#F0F4F8]"
                    >
                      {`${formatSeatFull(id)}${tag}`}
                    </option>
                  );
                })}
              </select>

              {!allowManualSentryControl && hasSentrySeat && (
                <div
                  data-sentry-disabled-hint
                  className="text-[11px] leading-snug text-[#8F99A6]"
                >
                  房间已关闭手动操作哨兵
                </div>
              )}

              <button
                type="button"
                data-login-logout-btn
                disabled={loginBusy || selectedSeatBlocked || (!isSelectedCurrentSeat && Boolean(selectedOccupant))}
                onClick={handleLoginLogoutClick}
                className="h-[38px] w-full rounded-[3px] border-[1.2px] border-[#3CA8BC] bg-[#233E4A]/40 hover:bg-[#233E4A]/70 text-[13.5px] font-semibold text-[#EBF7FA] transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                {loginBusy ? '处理中…' : isSelectedCurrentSeat ? '登出' : '登录'}
              </button>

              <div className="flex justify-center">
                <div
                  data-login-status-badge
                  className="inline-flex items-center gap-[7px] rounded-[4px] border border-[#363C46] bg-[#242830] px-[14px] py-[6px]"
                >
                  {loggedIn ? (
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 14 14"
                      className="shrink-0"
                      aria-hidden="true"
                      data-login-check-icon
                    >
                      <circle cx="7" cy="7" r="6.25" fill="#8AE59D" />
                      <path
                        d="M4.1 7.1 L6.1 9.1 L10.0 5.1"
                        fill="none"
                        stroke="#192028"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  ) : (
                    <span
                      className="h-[8px] w-[8px] rounded-full"
                      style={{ backgroundColor: '#6C7A8A' }}
                    />
                  )}
                  <span className="text-[12px] text-[#B5C0CC]">
                    {loggedIn ? '已登录' : '未登录（观战席）'}
                  </span>
                </div>
              </div>

              {conflictMsg && (
                <div
                  data-login-conflict-banner
                  className="rounded-[4px] border border-[#E63946]/55 bg-[#D93B43]/20 px-[10px] py-[7px] text-[11.5px] font-semibold text-[#FF9BA4]"
                >
                  {conflictMsg}
                </div>
              )}
            </div>

            {/* COL 2: Split Top (性能设置) + Bottom (图传) Bordered Sub-Cards */}
            <div className="flex flex-col gap-[14px]">
              <div className="rounded-[4px] border border-[#363D48] bg-[#191C22]/75 p-[18px] space-y-[10px]">
                <div className="flex items-center gap-[6px]">
                  <h3 className="text-[14.5px] font-bold text-[#EFF4F8]">性能设置</h3>
                  <InfoDot tip="每局比赛需设置机器人性能，准备及自检阶段允许修改性能设置，比赛过程中不允许修改已有性能设置；若比赛前未手动选择，比赛开始后底盘和发射机构类型将被系统设置为指定类型" />
                </div>
                <ComboRow
                  label="底盘类型"
                  value={chassisPriority}
                  disabled={perfLocked}
                  valueColor="#E8EEF5"
                  options={[
                    ['health', '血量优先'],
                    ['power', '功率优先'],
                  ]}
                  onChange={(v) => handleChassisChange(v as ChassisPriority)}
                />
                <ComboRow
                  label={isHeroSeat ? '42mm发射机构类型' : '17mm发射机构类型'}
                  value={weaponPriority}
                  disabled={perfLocked}
                  valueColor="#E8EEF5"
                  options={[
                    ['cooling', '冷却优先'],
                    ['burst', '爆发优先'],
                  ]}
                  onChange={(v) => handleWeaponChange(v as WeaponPriority)}
                />
              </div>

              <div className="flex-1 rounded-[4px] border border-[#363D48] bg-[#191C22]/75 p-[18px] space-y-[10px]">
                <h3 className="text-[14.5px] font-bold text-[#EFF4F8]">图传</h3>
                <ComboRow
                  label="图传方向"
                  value={uiPrefs.videoOrientation}
                  valueColor="#42C4DC"
                  options={[
                    ['normal', '正向'],
                    ['reversed', '反向'],
                  ]}
                  onChange={(v) => updateUiPrefs({ videoOrientation: v as 'normal' | 'reversed' })}
                />
                <ComboRow
                  label="图传成像"
                  value={renderQuality.mainImaging.ispProfile}
                  valueColor="#42C4DC"
                  options={[
                    ['clean', '直播'],
                    ['fpv-link', '图传'],
                    ['hikvision-low-exp', '海康'],
                    ['custom', '自定义'],
                  ]}
                  onChange={(v) =>
                    applyImagingPreset(v as IspProfile, renderQuality, patchRenderQuality)
                  }
                />
                <ComboRow
                  label="信道配置"
                  tip="仿真图传虚拟信道标识（默认自动分配）"
                  value={loggedIn ? 'auto' : 'none'}
                  valueColor="#C8D0DA"
                  disabled
                  dataAttr="data-video-channel-row"
                  options={[
                    ['none', '-'],
                    ['auto', '自动'],
                    ['ch1', '信道 1'],
                    ['ch2', '信道 2'],
                    ['ch3', '信道 3'],
                    ['ch4', '信道 4'],
                  ]}
                  onChange={() => {}}
                />
              </div>
            </div>

            {/* COL 3: 硬件设置/图形设置 */}
            <div className="rounded-[4px] border border-[#363D48] bg-[#191C22]/75 p-[18px] flex flex-col gap-[12px]">
              <h3 className="text-[14.5px] font-bold text-[#EFF4F8]">硬件设置/图形设置</h3>

              <OfficialSliderRow
                label="控制灵敏度"
                value={sensitivity}
                min={1}
                max={100}
                onChange={handleSensitivityChange}
              />
              <OfficialSliderRow
                label="音量设置"
                value={sfxPct}
                min={0}
                max={100}
                onChange={(v) => patchAudioConfig({ sfxVolume: v / 100 })}
              />
              <OfficialSliderRow
                label="背景音量设置"
                value={bgmPct}
                min={0}
                max={100}
                onChange={(v) => patchAudioConfig({ bgmVolume: v / 100 })}
              />

              <div className="pt-[2px] space-y-[10px]">
                <ComboRow
                  label="画质预设"
                  widthClass="w-[110px]"
                  value={renderQuality.preset}
                  valueColor="#42C4DC"
                  options={[
                    ['low', '低'],
                    ['medium', '中'],
                    ['high', '高'],
                    ['ultra', '极致'],
                  ]}
                  onChange={(v) => applyQualityPreset(v as QualityPreset, patchRenderQuality)}
                />
                <ComboRow
                  label="帧率设置"
                  widthClass="w-[110px]"
                  value={String(normalizedFps)}
                  valueColor="#E8EEF5"
                  options={[
                    ['30', '30 FPS'],
                    ['60', '60 FPS'],
                    ['120', '120 FPS'],
                    ['0', '不限'],
                  ]}
                  onChange={(v) => patchRenderQuality({ maxFps: Number(v) })}
                />
              </div>
            </div>

            {/* COL 4: UI 设置/操作设置 */}
            <div className="rounded-[4px] border border-[#363D48] bg-[#191C22]/75 p-[18px] flex flex-col gap-[14px]">
              <h3 className="text-[14.5px] font-bold text-[#EFF4F8]">UI 设置/操作设置</h3>

              <div className="grid items-center gap-[12px]" style={{ gridTemplateColumns: '76px 1fr 1fr' }}>
                <span className="text-[12.8px] text-[#B4C6DA]">自定义UI</span>
                <button
                  type="button"
                  onClick={() => updateUiPrefs({ showCustomUi: !uiPrefs.showCustomUi })}
                  className="h-[32px] rounded-[3px] border border-[#495160] bg-[#2C313A] hover:border-[#6A7688] text-[12.2px] text-[#E6ECF2] transition-colors cursor-pointer"
                >
                  {uiPrefs.showCustomUi ? '隐藏' : '显示'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onClearCustomUi?.();
                    pushToast('info', '已清除自定义 UI 图层', 2400, 'hud:clear-custom-ui');
                  }}
                  className="h-[32px] rounded-[3px] border border-[#495160] bg-[#2C313A] hover:border-[#6A7688] text-[12.2px] text-[#E6ECF2] transition-colors cursor-pointer"
                >
                  清除
                </button>
              </div>

              <ComboRow
                label="准心显示"
                value={uiPrefs.showCrosshair ? 'show' : 'hide'}
                valueColor="#42C4DC"
                options={[
                  ['show', '显示'],
                  ['hide', '隐藏'],
                ]}
                onChange={(v) => updateUiPrefs({ showCrosshair: v === 'show' })}
              />
              <ComboRow
                label="小地图设置"
                value={uiPrefs.showMinimap ? 'show' : 'hide'}
                valueColor="#42C4DC"
                options={[
                  ['show', '显示'],
                  ['hide', '隐藏'],
                ]}
                onChange={(v) => updateUiPrefs({ showMinimap: v === 'show' })}
              />
              <ComboRow
                label="显示设置"
                value={isFullscreen ? 'fullscreen' : 'windowed'}
                valueColor="#42C4DC"
                options={[
                  ['fullscreen', '全屏'],
                  ['windowed', '窗口化'],
                ]}
                onChange={(v) => {
                  const wantFs = v === 'fullscreen';
                  if (wantFs !== isFullscreen) void togglePlatformFullscreen();
                }}
              />
              <ComboRow
                label="键鼠控制指令来源"
                tip="自定义客户端和官方客户端同时仅能通过一个来源生成发送给机器人的键鼠指令。"
                value={uiPrefs.keyboardControlSource}
                valueColor="#42C4DC"
                dataAttr="data-control-command-source-row"
                options={[
                  ['official', '官方客户端'],
                  ['custom', '自定义客户端'],
                ]}
                onChange={(v) => updateUiPrefs({ keyboardControlSource: v as 'official' | 'custom' })}
              />
            </div>
          </div>

          {/* BOTTOM FULL-WIDTH VIDEO TRANSMISSION STATUS BAR (40px — Exact Native & Official Footer) */}
          <div className="h-[40px] px-[24px] bg-[#16191F] border-t border-[#313640] flex items-center justify-between text-[12px]">
            <div className="flex items-center gap-[16px]">
              <span className="text-[13.5px] font-bold text-[#EFF4F8]">图传</span>
              <span className="inline-flex items-center gap-[6px] text-[#C8D0DA]">
                <span className="h-[7px] w-[7px] rounded-full" style={{ backgroundColor: vtSerialColor }} />
                <span>图传串口</span>
              </span>
              <span className="inline-flex items-center gap-[6px] text-[#C8D0DA]">
                <span className="h-[7px] w-[7px] rounded-full" style={{ backgroundColor: vtUsbColor }} />
                <span>图传USB口</span>
              </span>
              <span className="inline-flex items-center gap-[6px] text-[#C8D0DA]">
                <span className="h-[7px] w-[7px] rounded-full" style={{ backgroundColor: vtLinkColor }} />
                <span>连接状态</span>
              </span>
            </div>

            <div className="flex items-center gap-[20px]">
              <span className="inline-flex items-center gap-[6px]">
                <span className="text-[#8F99A6]">信道模式</span>
                <span className="text-[#DCE4EE]">{loggedIn ? '自动' : '-'}</span>
              </span>
              <span className="inline-flex items-center gap-[6px]">
                <span className="text-[#8F99A6]">速率</span>
                <span className="h-[7px] w-[7px] rounded-full" style={{ backgroundColor: vtRateColor }} />
                <span className="font-mono text-[#DCE4EE]">
                  {hasActiveCamera ? `${sensorsStatus.cameraBandwidthMbps.toFixed(1)} Mbps` : '-'}
                </span>
              </span>
              <span className="inline-flex items-center gap-[6px]">
                <span className="text-[#8F99A6]">温度</span>
                <span className="text-[#DCE4EE]">-</span>
              </span>
              <span className="inline-flex items-center gap-[6px]">
                <span className="text-[#8F99A6]">模式</span>
                <span className="font-semibold text-[#EFF4F8]">
                  {matchSnapshot?.stage === MatchStage.InProgress ? '正赛' : '备赛'}
                </span>
              </span>
              <span className="inline-flex items-center gap-[6px]">
                <span className="text-[#8F99A6]">信道</span>
                <span className="text-[#DCE4EE]">{loggedIn ? '自动' : '-'}</span>
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
