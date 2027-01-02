import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMobileArena } from '@/mobileArena';
import { isTextEntryTarget } from '@/ui/common/isTextEntryTarget';
import { Z_INDEX } from '@/ui/common/zIndex';
import { Gamepad2, Monitor, Volume2, VolumeX } from 'lucide-react';
import type {
  ControlSource,
  McuBoardTelemetry,
  RenderBackendId,
  RenderQualityConfig,
  RenderStats,
  SimPerformanceStats,
} from '@/contracts';
import type { RobotParameters } from '@/sim/types';
import { createLanguageTranslator, useI18n, type LanguagePreference } from '@/i18n';
import { useAppStore } from '@/store';
import type { McuRuntimeTelemetry } from '@/store/types';
import { getFpsStatusColor, SM_THEME, useHudScale } from './arenaTheme';
import { QuickGraphicsPopover } from './QuickGraphicsPopover';
import { getMcuRtfColor, QuickSimPopover } from './QuickSimPopover';

export { getFpsStatusColor };

export type TopChromePopoverId = 'none' | 'sim' | 'graphics';

export interface GlobalTopChromeViewProps {
  /** Show the left-most 「战车 ▾」 segment (true in arena, optional in lobby) */
  showRobotPill?: boolean;
  extraActions?: React.ReactNode;
  /** Controlled active popover */
  activePopover?: TopChromePopoverId;
  onActivePopoverChange?: (next: TopChromePopoverId) => void;
  onOpenPlayerSettings?: () => void;
  onRobotAction?: (action: 'upright-robot') => void;
  onDirectParamsChange?: (patch: Partial<RobotParameters>) => void;
  onToggleAimbotPreview?: () => void;
  controlSourceOverride?: ControlSource;
  mcuRuntimeOverride?: McuRuntimeTelemetry;
  mcuBoardsOverride?: McuBoardTelemetry[];
  perfStatsOverride?: SimPerformanceStats;
  renderStatsOverride?: RenderStats;
  renderQualityOverride?: RenderQualityConfig;
  /** Disable fixed top-right anchor when embedded inside a custom container */
  inline?: boolean;
  className?: string;
}

export function formatBackendShortLabel(
  backendId: RenderBackendId,
  backendBadge?: string,
  language: LanguagePreference = 'zh-CN',
): string {
  const nativeRenderLabel = createLanguageTranslator(language)('web.graphics.renderNative');
  if (backendId === 'render-shm') return nativeRenderLabel;
  if (backendId === 'three-webgl2') return 'WebGL2';
  if (backendId === 'wgpu-native') return 'wgpu';
  if (backendBadge && /webgl2/i.test(backendBadge)) return 'WebGL2';
  if (backendBadge && /^render\b|本地渲染|光追渲染/i.test(backendBadge)) return nativeRenderLabel;
  return 'WebGPU';
}

/**
 * Top-right unified continuous tactical capsule toolbar (`战车 | 画质 · 60 FPS | 音频`)
 * opening `QuickSimPopover` (420px) and `QuickGraphicsPopover` (468px).
 */
export const GlobalTopChromeView = React.memo(function GlobalTopChromeView({
  showRobotPill = true,
  extraActions,
  activePopover: controlledPopover,
  onActivePopoverChange,
  onOpenPlayerSettings,
  onRobotAction,
  onDirectParamsChange,
  onToggleAimbotPreview,
  controlSourceOverride,
  mcuRuntimeOverride,
  mcuBoardsOverride,
  perfStatsOverride,
  renderStatsOverride,
  renderQualityOverride,
  inline = false,
  className = '',
}: GlobalTopChromeViewProps) {
  const { t, language } = useI18n();
  const handheld = useMobileArena();
  const inArena = useAppStore((s) => s.screen === 'arena');
  const scale = useHudScale();
  const rootRef = useRef<HTMLDivElement>(null);
  const [internalPopover, setInternalPopover] = useState<TopChromePopoverId>('none');
  const [handheldPortalTarget, setHandheldPortalTarget] = useState<Element | null>(null);
  const [viewport, setViewport] = useState(() => ({
    height: typeof window !== 'undefined' ? window.innerHeight : 1080,
    width: typeof window !== 'undefined' ? window.innerWidth : 1920,
  }));

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setViewport({ height: window.innerHeight, width: window.innerWidth });
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const activePopover = controlledPopover ?? internalPopover;
  const maxPopoverHeightPx = Math.max(
    120,
    Math.floor((viewport.height - 50) / scale) - 38,
  );
  const setPopover = useCallback(
    (next: TopChromePopoverId) => {
      if (controlledPopover === undefined) setInternalPopover(next);
      onActivePopoverChange?.(next);
    },
    [controlledPopover, onActivePopoverChange],
  );
  const closePopover = useCallback(() => setPopover('none'), [setPopover]);

  // Narrow primitive store selectors prevent 25 Hz renderStats/mcuRuntime/audio object churn
  // from re-rendering the toolbar and any open Quick* popover.
  const storeRoundedFps = useAppStore((s) =>
    Number.isFinite(s.renderStats.fps) && s.renderStats.fps > 0.5
      ? Math.round(s.renderStats.fps)
      : 0,
  );
  const storeMaxFps = useAppStore((s) => s.renderQuality.maxFps);
  const storeIsHikvisionMode = useAppStore(
    (s) =>
      s.renderQuality.previewAimbotCamera ||
      s.renderQuality.mainImaging.ispProfile === 'hikvision-low-exp',
  );
  const storeControlSource = useAppStore((s) => s.controlSource);
  const controlSource = controlSourceOverride ?? storeControlSource;
  const storeMcuPhase = useAppStore((s) => s.mcuRuntime.phase);
  const storeMcuRtfCentis = useAppStore((s) => Math.round(s.mcuRuntime.rtf * 100));
  const audioEnabled = useAppStore((s) => s.audioConfig.enabled);
  const audioSfxPct = useAppStore((s) => Math.round(s.audioConfig.sfxVolume * 100));
  const audioBgmPct = useAppStore((s) => Math.round(s.audioConfig.bgmVolume * 100));
  const blockingModalOpen = useAppStore(
    (s) =>
      s.openOverlays.identityModal ||
      s.openOverlays.playerSettings ||
      (s.openOverlays.settings && s.settingsOverlayMode === 'esc-confirm')
  );
  const systemPreferencesOpen = useAppStore(
    (s) => s.openOverlays.settings && s.settingsOverlayMode === 'system-preferences'
  );

  useEffect(() => {
    if (activePopover === 'none') return;
    if (blockingModalOpen || (!showRobotPill && activePopover === 'sim')) {
      setPopover('none');
      return;
    }
    if (systemPreferencesOpen && !rootRef.current?.closest('[data-system-preferences-page]')) {
      setPopover('none');
    }
  }, [activePopover, blockingModalOpen, systemPreferencesOpen, showRobotPill, setPopover]);

  useEffect(() => {
    if (activePopover === 'none') return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target;
      const targetEl =
        target instanceof Element
          ? target
          : target instanceof Node
            ? target.parentElement
            : null;
      if (targetEl?.closest('[data-desktop-hover-popover], [data-handheld-drawer]')) {
        return;
      }
      const targetNode = target instanceof Node ? target : null;
      if (rootRef.current && (!targetNode || !rootRef.current.contains(targetNode))) {
        setPopover('none');
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.code === 'Escape') {
        if (isTextEntryTarget(e.target)) return;
        if (typeof document !== 'undefined' && document.querySelector('[data-keybind-capturing="true"]')) {
          return;
        }
        e.preventDefault();
        setPopover('none');
        e.stopImmediatePropagation();
        e.stopPropagation();
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [activePopover, setPopover]);

  useLayoutEffect(() => {
    if (!handheld || activePopover === 'none') {
      setHandheldPortalTarget(null);
      return;
    }
    setHandheldPortalTarget(rootRef.current?.closest('dialog') ?? document.body);
  }, [handheld, activePopover]);

  const effectiveFps = renderStatsOverride
    ? Number.isFinite(renderStatsOverride.fps) && renderStatsOverride.fps > 0.5
      ? renderStatsOverride.fps
      : 0
    : storeRoundedFps;
  const maxFps = renderQualityOverride ? renderQualityOverride.maxFps : storeMaxFps;
  const hasMeasuredFps = effectiveFps > 0.5;
  const fpsLabel = hasMeasuredFps ? `${Math.round(effectiveFps)} FPS` : '-- FPS';
  const fpsColor = hasMeasuredFps ? getFpsStatusColor(effectiveFps, maxFps) : '#8DA5BF';
  const isHikvisionMode = renderQualityOverride
    ? renderQualityOverride.previewAimbotCamera ||
      renderQualityOverride.mainImaging.ispProfile === 'hikvision-low-exp'
    : storeIsHikvisionMode;

  const mcuPhase = mcuRuntimeOverride ? mcuRuntimeOverride.phase : storeMcuPhase;
  const mcuRtf = mcuRuntimeOverride ? mcuRuntimeOverride.rtf : storeMcuRtfCentis / 100;

  let mcuRate: string | null = null;
  let mcuRateColor: string = SM_THEME.textSecondary;
  if (!handheld && controlSource === 'mcu') {
    if (mcuRuntimeOverride) {
      if (mcuPhase === 'starting' || mcuPhase === 'idle') {
        mcuRate = t('web.topChrome.mcuStarting');
        mcuRateColor = SM_THEME.gold;
      } else if (mcuPhase === 'running') {
        mcuRate = `${mcuRtf.toFixed(2)}×`;
        mcuRateColor = getMcuRtfColor(mcuRtf);
      } else if (mcuPhase === 'error') {
        mcuRate = t('web.topChrome.mcuError');
        mcuRateColor = SM_THEME.red;
      } else {
        mcuRate = t('web.topChrome.mcuStarting');
        mcuRateColor = SM_THEME.gold;
      }
    } else if (
      perfStatsOverride !== undefined &&
      perfStatsOverride.engineBackend === 'local-native-mujoco'
    ) {
      const rtf = perfStatsOverride.localRobotTimeScale;
      mcuRate = `${rtf.toFixed(2)}×`;
      mcuRateColor = getMcuRtfColor(rtf);
    } else if (mcuPhase === 'starting') {
      mcuRate = t('web.topChrome.mcuStarting');
      mcuRateColor = SM_THEME.gold;
    } else if (mcuPhase === 'running') {
      mcuRate = `${mcuRtf.toFixed(2)}×`;
      mcuRateColor = getMcuRtfColor(mcuRtf);
    } else if (mcuPhase === 'error') {
      mcuRate = t('web.topChrome.mcuError');
      mcuRateColor = SM_THEME.red;
    } else {
      const runningBoardOverride = mcuBoardsOverride?.find((b) => b.running);
      if (runningBoardOverride) {
        mcuRate = `${runningBoardOverride.simSpeedRatio.toFixed(2)}×`;
        mcuRateColor = getMcuRtfColor(runningBoardOverride.simSpeedRatio);
      } else {
        mcuRate = t('web.topChrome.mcuStarting');
        mcuRateColor = SM_THEME.gold;
      }
    }
  }

  const audioTooltip = audioEnabled
    ? t('web.topChrome.audioTooltipOn', audioSfxPct, audioBgmPct)
    : t('web.topChrome.audioTooltipMuted');
  const robotControlsLabel = t('globalTopChrome.RobotControls');
  const graphicsLabel = t('settings.Graphics');
  const audioLabel = audioEnabled ? t('globalTopChrome.Audio') : t('globalTopChrome.Muted');

  // Below the minimum 0.5 HUD scale, the scoreboard still occupies 597px.
  // At 1440x900 / 1920x1080 roomForChrome is ~347-351px; "Robot | Graphics · 60 FPS | Audio"
  // fits cleanly (~330px) without collapsing to an icon unless MCU RTF is also shown or viewport narrows.
  const compact = handheld || (inArena && !inline && viewport.width < 960);
  const roomForChrome = (viewport.width / scale - 1194) / 2 - 12 / scale;
  const toolbarWidth = (language === 'en-US' ? 336 : 300) + (mcuRate ? 56 : 0);
  const compactRobot = compact || (inArena && !inline && roomForChrome < toolbarWidth);

  const containerStyle: React.CSSProperties = inline
    ? {}
    : {
        position: 'fixed',
        top: handheld ? 'calc(8px + env(safe-area-inset-top, 0px))' : 8,
        right: handheld ? 'calc(12px + env(safe-area-inset-right, 0px))' : 12,
        zIndex: activePopover !== 'none' ? Z_INDEX.topPopover : Z_INDEX.topChromeClosed,
        transform: handheld ? undefined : `scale(${scale})`,
        transformOrigin: 'top right',
      };

  const popup = activePopover === 'graphics' ? (
    <QuickGraphicsPopover handheld={handheld} maxHeightPx={maxPopoverHeightPx}
      onClose={closePopover} onToggleAimbotPreview={onToggleAimbotPreview} />
  ) : showRobotPill && activePopover === 'sim' ? (
    <QuickSimPopover maxHeightPx={maxPopoverHeightPx} onClose={closePopover}
      onOpenPlayerSettings={onOpenPlayerSettings} onRobotAction={onRobotAction} onDirectParamsChange={onDirectParamsChange} />
  ) : null;

  return (
    <div
      ref={rootRef}
      style={containerStyle}
      className={`pointer-events-none flex flex-col items-end gap-1.5 select-none ${className}`}
      data-global-top-chrome
      data-handheld-chrome={handheld || undefined}
    >
      {/* Unified Continuous Capsule Toolbar */}
      <div
        className="pointer-events-auto inline-flex items-center h-[32px] rounded-[5px] overflow-hidden bg-[#0A111D]/[0.84] border border-[#3888C5] divide-x divide-[#2B4C70]/85 shadow-[0_4px_16px_rgba(2,6,14,0.55)] backdrop-blur-sm"
        data-top-chrome-capsule
      >
        {extraActions}
        {/* Segment 1: Robot & Controls ▾ */}
        {showRobotPill && (
          <button
            type="button"
            onClick={() => setPopover(activePopover === 'sim' ? 'none' : 'sim')}
            className={`relative h-full px-3 flex items-center gap-1.5 text-[11.8px] font-semibold text-white transition-colors cursor-pointer whitespace-nowrap ${
              activePopover === 'sim' ? 'bg-[#00B4D8]/22' : 'hover:bg-[#19304A]/85'
            }`}
            title={robotControlsLabel}
            aria-label={robotControlsLabel}
          >
            {compactRobot ? <Gamepad2 size={18} color={SM_THEME.blue} /> : (
              <>
                <span className="w-[6.5px] h-[6.5px] rounded-full shrink-0" style={{ backgroundColor: SM_THEME.blue }} />
                <span>{robotControlsLabel}</span>
              </>
            )}
            {mcuRate && (
              <span
                className={compact ? 'sr-only' : 'font-mono text-[10.8px] font-bold'}
                style={{ color: mcuRateColor }}
                data-mcu-rtf-badge
              >
                {mcuRate}
              </span>
            )}
            {!compact && <span className="text-[11px] text-[#A2BBD4]">▾</span>}
            {activePopover === 'sim' && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-[#00D4FF]"
              />
            )}
          </button>
        )}

        {/* Segment 2: Graphics · 60 FPS ▾ (no backend name here) */}
        <button
          type="button"
          onClick={() => setPopover(activePopover === 'graphics' ? 'none' : 'graphics')}
          className={`relative h-full px-3 flex items-center gap-1.5 text-[11.8px] font-semibold text-white transition-colors cursor-pointer whitespace-nowrap ${
            activePopover === 'graphics' ? 'bg-[#00B4D8]/22' : 'hover:bg-[#19304A]/85'
          }`}
          title={t('web.topChrome.graphicsTooltip')}
          aria-label={graphicsLabel}
        >
          {compact ? <Monitor size={18} color={isHikvisionMode ? SM_THEME.amber : SM_THEME.blue} /> : (
            <>
              <span
                className="w-[6.5px] h-[6.5px] rounded-full shrink-0"
                style={{ backgroundColor: isHikvisionMode ? SM_THEME.amber : SM_THEME.blue }}
              />
              <span>{graphicsLabel}</span>
              <span className="text-[#5D7B9B]">·</span>
            </>
          )}
          <span
            className={compact ? 'sr-only' : 'font-mono text-[11.5px] font-bold sm-tabular'}
            style={{ color: fpsColor }}
            data-top-chrome-fps
          >
            {fpsLabel}
          </span>
          {!compact && <span className="text-[11px] text-[#A2BBD4]">▾</span>}
          {activePopover === 'graphics' && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-[#00D4FF]"
            />
          )}
        </button>

        {/* Segment 3: Audio / Muted */}
        <button
          type="button"
          onClick={() => {
            closePopover();
            useAppStore.getState().patchAudioConfig({ enabled: !audioEnabled });
          }}
          className={`group relative h-full ${compact ? '' : 'min-w-[78px]'} px-3 flex items-center justify-center gap-1.5 text-[11.8px] font-semibold transition-colors cursor-pointer whitespace-nowrap ${
            audioEnabled
                ? 'text-white hover:bg-[#19304A]/85'
                : 'text-[#94A3B8] hover:bg-[#19304A]/85 hover:text-[#E2E8F0]'
          }`}
          title={audioTooltip}
          aria-label={t('web.topChrome.audioSettingsAria')}
          aria-pressed={!audioEnabled}
          data-top-chrome-audio-btn
          data-audio-muted={!audioEnabled ? 'true' : 'false'}
        >
          {audioEnabled ? (
            <Volume2 className="w-3.5 h-3.5 text-[#36D97C]" />
          ) : (
            <VolumeX
              className="w-3.5 h-3.5 text-[#94A3B8] group-hover:text-[#E2E8F0] transition-colors"
              data-muted-speaker-icon
            />
          )}
          {!compact && <span>{audioLabel}</span>}
        </button>
      </div>


      {popup && (handheld
        ? (handheldPortalTarget ?? (typeof document !== 'undefined' ? document.body : null))
          ? createPortal(popup, handheldPortalTarget ?? document.body)
          : null
        : <div className="pointer-events-auto">{popup}</div>)}
    </div>
  );
});
