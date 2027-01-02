import { useEffect, useRef, type CSSProperties } from 'react';
import { UserRound, X } from 'lucide-react';
import { useI18n } from '@/i18n';
import { useMobileArena } from '@/mobileArena';
import { HandheldFrame } from '@/ui/common/HandheldFrame';
import { isTextEntryTarget } from '@/ui/common/isTextEntryTarget';
import type { ControlSource, SensorsBridgeStatus, TeamSide } from '@/contracts';
import type { AutoAimMode, ChassisPriority, WeaponPriority } from '@/sim/types';
import { useAppStore } from '@/store';
import { useViewportHudScale } from '@/ui/common/ScaledAnchorBox';
import { useHudScale } from './arenaTheme';
import { HardwareSettings, HudSettings, PerformanceSettings } from './playerSettings/PlayerSettingsColumns';
import { SeatLoginCard } from './playerSettings/SeatLoginCard';
import { TransmissionBar } from './playerSettings/TransmissionBar';
import { usePlayerPreferences } from './playerSettings/usePlayerPreferences';
import { usePlayerSeats, useSeatLogin } from './playerSettings/usePlayerSeats';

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

function usePanelKeys(isOpen: boolean, onClose: () => void) {
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const st = useAppStore.getState();
      if (st.openOverlays.identityModal || st.desktopHandoffState.status !== 'idle') return;
      const panel = panelRef.current;
      if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey && panel) {
        // Trap Tab focus strictly inside the dialog on all desktop widths so Tab never leaks to OfficialAuxPanelsHost.
        const controls = Array.from(
          panel.querySelectorAll<HTMLElement>(
            'button:enabled, select:enabled, input:enabled:not([type="hidden"]), a[href]',
          ),
        ).filter((control) => window.getComputedStyle(control).display !== 'none');
        if (controls.length === 0) return;
        const current = controls.findIndex((control) => control === document.activeElement);
        const next = e.shiftKey ? (current <= 0 ? controls.length - 1 : current - 1) : (current + 1) % controls.length;
        e.preventDefault();
        e.stopImmediatePropagation();
        controls[next].focus();
        return;
      }
      if (isTextEntryTarget(e.target, { includeSelect: false })) return;
      const isEscape = e.key === 'Escape' || e.code === 'Escape';
      const isPlainP = e.code === 'KeyP' && !e.ctrlKey && !e.metaKey && !e.altKey;
      if (!e.repeat && (isEscape || isPlainP)) {
        e.preventDefault();
        onClose();
        e.stopImmediatePropagation();
        e.stopPropagation();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, onClose]);
  return panelRef;
}

/** Native 1380 px P-key panel with four columns and a persistent video status row. */
export function PlayerSettingsPanelView({
  isOpen, onClose, onApply, onSensitivityChange, onPerformanceChange, sensorsStatusOverride,
  uiPrefs, onUiPrefsChange, onClearCustomUi,
}: PlayerSettingsPanelViewProps) {
  const handheld = useMobileArena();
  const { t } = useI18n();
  const panelScale = useViewportHudScale(1380 + 32, 462 + 32, 0, 1);
  const fitScale = Math.min(useHudScale(), panelScale);
  const seats = usePlayerSeats(isOpen);
  const { loggedIn } = seats.roster;
  const { vehicleSettings, hud, performance, sensitivity, reset } = usePlayerPreferences(seats, {
    onSensitivityChange, onPerformanceChange, uiPrefs, onUiPrefsChange,
  });
  const login = useSeatLogin(seats, vehicleSettings, { onApply, onClose });
  const panelRef = usePanelKeys(isOpen, onClose);
  if (!isOpen) return null;

  if (handheld) {
    const resetAction = (
      <button type="button" className="sm-handheld-action" data-handheld-player-reset
        onClick={() => reset(login.clearConflict, true)}>{t('settings.Defaults')}</button>
    );
    return (
      <HandheldFrame panel="player" icon={UserRound} title={t('web.playerSettings.handheldTitle')}
        onClose={onClose} actions={resetAction}>
        <div data-player-settings-columns className="sm-handheld-scroll sm-handheld-columns">
          <div className="min-w-0 space-y-2.5">
            <SeatLoginCard handheld seats={seats} login={login} />
            <PerformanceSettings handheld performance={performance} hud={hud} loggedIn={loggedIn} />
          </div>
          <HardwareSettings handheld sensitivity={sensitivity} />
        </div>
      </HandheldFrame>
    );
  }

  return (
    <div
      ref={panelRef}
      className="fixed inset-0 z-50 flex bg-[#05080E]/50 select-none md:items-center md:justify-center max-md:overflow-auto max-md:overscroll-contain max-md:scroll-p-3 max-md:p-3 max-md:touch-auto"
      role="dialog"
      aria-modal="true"
      aria-label={t('web.playerSettings.title')}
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
        if (e.target === e.currentTarget && !login.loginBusy) onClose();
      }}
    >
      {/* Preserve native text and control sizes in a scrollable viewport on narrow screens. */}
      <div
        className="max-md:m-auto max-md:shrink-0 md:[transform:scale(var(--player-panel-scale))]"
        style={{ '--player-panel-scale': fitScale } as CSSProperties}
      >
        <div className="w-[1380px] flex flex-col overflow-hidden rounded-[5px] border border-[#3B424D] bg-[#1D2026]/95 shadow-[0_12px_40px_rgba(0,0,0,0.72)]">
          {/* TOP HEADER BAR (54px — Exact Native & Official RoboMaster Client Header) */}
          <div className="h-[54px] px-[24px] bg-[#191C22] border-b border-[#313640] flex items-center justify-between gap-4">
            <div className="flex items-center">
              <span className="text-[17px] font-bold text-[#F0F4F8]">{t('web.playerSettings.title')}</span>
              <span className="ml-[14px] mr-[28px] mt-[2px] text-[12px] text-[#7A8492]">SimMaster 2027</span>
              <button
                type="button"
                onClick={() => reset(login.clearConflict)}
                className="h-[28px] px-[14px] rounded-[3px] bg-[#2E333C] border border-[#4A5260] text-[12px] text-[#E4EAF0] hover:border-[#6A7688] hover:text-white transition-colors cursor-pointer"
              >
                {t('web.playerSettings.resetAll')}
              </button>
              <span className="ml-[12px] text-[11.5px] text-[#9AA4B2]">{t('web.playerSettings.resetAllHint')}</span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-[8px] py-[4px] text-[12px] text-[#C4D0DF] hover:text-white transition-colors cursor-pointer"
              >
                {t('web.playerSettings.closeWithP')}
              </button>
              <button
                type="button"
                onClick={onClose}
                data-player-settings-close
                data-modal-close
                aria-label={t('web.playerSettings.closeAria')}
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
            <SeatLoginCard seats={seats} login={login} />
            <PerformanceSettings performance={performance} hud={hud} loggedIn={loggedIn} />
            <HardwareSettings sensitivity={sensitivity} />
            <HudSettings hud={hud} onClearCustomUi={onClearCustomUi} />
          </div>
          <TransmissionBar loggedIn={loggedIn} sensorsStatusOverride={sensorsStatusOverride} />
        </div>
      </div>
    </div>
  );
}
