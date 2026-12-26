import React, { useEffect, useRef, useState } from 'react';
import { Volume2, VolumeX } from 'lucide-react';
import type {
  ControlSource,
  McuBoardTelemetry,
  RenderBackendId,
  SimPerformanceStats,
} from '@/contracts';
import type { RobotParameters } from '@/sim/types';
import { useAppStore } from '@/store';
import { SM_THEME, useHudScale } from './arenaTheme';
import { QuickAudioPopover } from './QuickAudioPopover';
import { QuickGraphicsPopover } from './QuickGraphicsPopover';
import { getMcuRtfColor, QuickSimPopover } from './QuickSimPopover';

export type TopChromePopoverId = 'none' | 'sim' | 'graphics' | 'audio';

export interface GlobalTopChromeViewProps {
  /** Show the left-most 「战车与操控 ▾」 segment (true in arena, optional in lobby) */
  showRobotPill?: boolean;
  /** Controlled active popover */
  activePopover?: TopChromePopoverId;
  onActivePopoverChange?: (next: TopChromePopoverId) => void;
  onOpenPlayerSettings?: () => void;
  onRobotAction?: (action: 'upright-robot' | 'return-to-spawn') => void;
  onDirectParamsChange?: (patch: Partial<RobotParameters>) => void;
  onToggleAimbotPreview?: () => void;
  controlSourceOverride?: ControlSource;
  mcuBoardsOverride?: McuBoardTelemetry[];
  perfStatsOverride?: SimPerformanceStats;
  /** Disable fixed top-right anchor when embedded inside a custom container */
  inline?: boolean;
  className?: string;
}

export function formatBackendShortLabel(
  backendId: RenderBackendId,
  backendBadge?: string
): string {
  if (backendId === 'simrender-shm') return '本地渲染器';
  if (backendId === 'three-webgl2') return 'WebGL2';
  if (backendId === 'wgpu-native') return 'wgpu';
  if (backendBadge && /webgl2/i.test(backendBadge)) return 'WebGL2';
  if (backendBadge && /simrender|本地渲染/i.test(backendBadge)) return '本地渲染器';
  return 'WebGPU';
}

/**
 * Top-right unified continuous tactical capsule toolbar (`战车与操控 | 画质 · 60 FPS | 音频`)
 * opening `QuickSimPopover` (420px) and `QuickGraphicsPopover` (468px).
 */
export function GlobalTopChromeView({
  showRobotPill = true,
  activePopover: controlledPopover,
  onActivePopoverChange,
  onOpenPlayerSettings,
  onRobotAction,
  onDirectParamsChange,
  onToggleAimbotPreview,
  controlSourceOverride,
  mcuBoardsOverride,
  perfStatsOverride,
  inline = false,
  className = '',
}: GlobalTopChromeViewProps) {
  const scale = useHudScale();
  const rootRef = useRef<HTMLDivElement>(null);
  const [internalPopover, setInternalPopover] = useState<TopChromePopoverId>('none');
  const [viewportH, setViewportH] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerHeight : 1080
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setViewportH(window.innerHeight);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const activePopover = controlledPopover ?? internalPopover;
  const maxPopoverHeightPx = Math.max(
    420,
    Math.floor((viewportH - 86) / Math.max(0.5, scale))
  );
  const setPopover = (next: TopChromePopoverId) => {
    if (controlledPopover === undefined) setInternalPopover(next);
    onActivePopoverChange?.(next);
  };

  const renderStats = useAppStore((s) => s.renderStats);
  const renderQuality = useAppStore((s) => s.renderQuality);
  const storePerfStats = useAppStore((s) => s.perfStats);
  const perfStats = perfStatsOverride ?? storePerfStats;
  const storeControlSource = useAppStore((s) => s.controlSource);
  const controlSource = controlSourceOverride ?? storeControlSource;
  const storeMcuBoards = useAppStore((s) => s.mcuBoards);
  const mcuBoards = mcuBoardsOverride ?? storeMcuBoards;
  const audioConfig = useAppStore((s) => s.audioConfig);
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
    if (blockingModalOpen) {
      setPopover('none');
      return;
    }
    if (systemPreferencesOpen && !rootRef.current?.closest('[data-system-preferences-page]')) {
      setPopover('none');
    }
  }, [activePopover, blockingModalOpen, systemPreferencesOpen]);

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
      if (targetEl?.closest('[data-desktop-hover-popover]')) {
        return;
      }
      const targetNode = target instanceof Node ? target : null;
      if (rootRef.current && (!targetNode || !rootRef.current.contains(targetNode))) {
        setPopover('none');
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.code === 'Escape') {
        const t = e.target;
        if (
          t instanceof HTMLTextAreaElement ||
          (t instanceof HTMLInputElement && !['range', 'checkbox', 'radio', 'button'].includes(t.type))
        ) {
          return;
        }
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
  }, [activePopover]);

  const fpsVal = renderStats.fps > 0 ? Math.round(renderStats.fps) : 60;
  const targetFpsFloor = Math.min(
    55,
    (renderQuality.maxFps > 0 ? renderQuality.maxFps : 60) - 3
  );
  const isHikvisionMode =
    renderQuality.previewAimbotCamera ||
    renderQuality.mainImaging.ispProfile === 'hikvision-low-exp';
  const mcuRtfValue =
    controlSource === 'mcu'
      ? perfStats.engineBackend === 'local-dotnet-mujoco'
        ? perfStats.localRobotTimeScale
        : mcuBoards.length > 0
          ? (mcuBoards.find((b) => b.running) ?? mcuBoards[0]).simSpeedRatio
          : null
      : null;
  const mcuRate = mcuRtfValue !== null ? `${mcuRtfValue.toFixed(2)}×` : null;
  const mcuRateColor = mcuRtfValue !== null ? getMcuRtfColor(mcuRtfValue) : SM_THEME.greenBright;

  const audioTooltip = audioConfig.enabled
    ? `音频设置 · 音效 ${Math.round(audioConfig.sfxVolume * 100)}% · 背景音乐 ${Math.round(
        audioConfig.bgmVolume * 100
      )}%`
    : '已静音 · 点击打开音频设置';

  const containerStyle: React.CSSProperties = inline
    ? {}
    : {
        position: 'fixed',
        top: 8,
        right: 12,
        zIndex: activePopover !== 'none' ? 48 : 35,
        transform: `scale(${scale})`,
        transformOrigin: 'top right',
      };

  return (
    <div
      ref={rootRef}
      style={containerStyle}
      className={`pointer-events-none flex flex-col items-end gap-1.5 select-none ${className}`}
      data-global-top-chrome
    >
      {/* Unified Continuous Capsule Toolbar */}
      <div
        className="pointer-events-auto inline-flex items-center h-[32px] rounded-[5px] overflow-hidden bg-[#0A111D]/[0.88] border border-[#3888C5]/90 divide-x divide-[#274A6E]/85 shadow-[0_4px_16px_rgba(2,6,14,0.55)] backdrop-blur-sm"
        data-top-chrome-capsule
      >
        {/* Segment 1: 战车与操控 ▾ */}
        {showRobotPill && (
          <button
            type="button"
            onClick={() => setPopover(activePopover === 'sim' ? 'none' : 'sim')}
            className={`relative h-full px-3 flex items-center gap-1.5 text-[11.8px] font-semibold text-white transition-colors cursor-pointer whitespace-nowrap ${
              activePopover === 'sim' ? 'bg-[#12364C]' : 'hover:bg-[#13253A]/85'
            }`}
            title="战车、操控模式、算法外设与直控参数"
          >
            <span
              className="w-[6.5px] h-[6.5px] rounded-full shrink-0"
              style={{
                backgroundColor:
                  controlSource === 'mcu' ? SM_THEME.greenBright : SM_THEME.blue,
              }}
            />
            <span>战车与操控</span>
            {mcuRate && (
              <span
                className="font-mono text-[10.8px] font-bold"
                style={{ color: mcuRateColor }}
                data-mcu-rtf-badge
              >
                {mcuRate}
              </span>
            )}
            <span className="text-[11px] text-[#A2BBD4]">▾</span>
            {activePopover === 'sim' && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-[#00D4FF]"
              />
            )}
          </button>
        )}

        {/* Segment 2: 画质 · 60 FPS ▾ (no backend name here) */}
        <button
          type="button"
          onClick={() => setPopover(activePopover === 'graphics' ? 'none' : 'graphics')}
          className={`relative h-full px-3 flex items-center gap-1.5 text-[11.8px] font-semibold text-white transition-colors cursor-pointer whitespace-nowrap ${
            activePopover === 'graphics' ? 'bg-[#12364C]' : 'hover:bg-[#13253A]/85'
          }`}
          title="画质预设、渲染后端、光线追踪与成像预设"
        >
          <span
            className="w-[6.5px] h-[6.5px] rounded-full shrink-0"
            style={{
              backgroundColor: isHikvisionMode ? SM_THEME.amber : SM_THEME.blue,
            }}
          />
          <span>画质</span>
          <span className="text-[#5D7B9B]">·</span>
          <span
            className="font-mono text-[11.5px] font-bold sm-tabular"
            style={{
              color: fpsVal >= targetFpsFloor ? SM_THEME.gold : SM_THEME.red,
            }}
          >
            {fpsVal} FPS
          </span>
          <span className="text-[11px] text-[#A2BBD4]">▾</span>
          {activePopover === 'graphics' && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-[#00D4FF]"
            />
          )}
        </button>

        {/* Segment 3: 音频 / 静音 ▾ */}
        <button
          type="button"
          onClick={() => setPopover(activePopover === 'audio' ? 'none' : 'audio')}
          className={`relative h-full min-w-[78px] px-3 flex items-center justify-center gap-1.5 text-[11.8px] font-semibold text-white transition-colors cursor-pointer whitespace-nowrap ${
            activePopover === 'audio'
              ? 'bg-[#12364C]'
              : audioConfig.enabled
                ? 'hover:bg-[#13253A]/85'
                : 'bg-[#2A1219]/70 hover:bg-[#3A1922]/85'
          }`}
          title={audioTooltip}
          aria-label="音频设置"
          aria-expanded={activePopover === 'audio'}
          data-top-chrome-audio-btn
        >
          {audioConfig.enabled ? (
            <Volume2 className="w-3.5 h-3.5 text-[#7CE6FC]" />
          ) : (
            <VolumeX className="w-3.5 h-3.5 text-[#FF8C94]" />
          )}
          <span>{audioConfig.enabled ? '音频' : '静音'}</span>
          <span className="text-[11px] text-[#A2BBD4]">▾</span>
          {activePopover === 'audio' && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-[#00D4FF]"
            />
          )}
        </button>
      </div>

      {/* Popovers */}
      {activePopover === 'audio' && (
        <div className="pointer-events-auto">
          <QuickAudioPopover onClose={() => setPopover('none')} />
        </div>
      )}

      {activePopover === 'graphics' && (
        <div className="pointer-events-auto">
          <QuickGraphicsPopover
            maxHeightPx={maxPopoverHeightPx}
            onClose={() => setPopover('none')}
            onToggleAimbotPreview={onToggleAimbotPreview}
          />
        </div>
      )}

      {activePopover === 'sim' && (
        <div className="pointer-events-auto">
          <QuickSimPopover
            maxHeightPx={maxPopoverHeightPx}
            onClose={() => setPopover('none')}
            onOpenPlayerSettings={onOpenPlayerSettings}
            onRobotAction={onRobotAction}
            onDirectParamsChange={onDirectParamsChange}
          />
        </div>
      )}
    </div>
  );
}
