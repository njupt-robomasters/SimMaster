import React, { useEffect, useRef, useState } from 'react';
import { Volume2, VolumeX } from 'lucide-react';
import type { RenderBackendId } from '@/contracts';
import type { RobotParameters } from '@/sim/types';
import { useAppStore } from '@/store';
import { SM_THEME, trBlChamferClipPath, useHudScale } from './arenaTheme';
import { QuickGraphicsPopover } from './QuickGraphicsPopover';
import { QuickSimPopover } from './QuickSimPopover';

export type TopChromePopoverId = 'none' | 'sim' | 'graphics';

export interface GlobalTopChromeViewProps {
  /** Show the left-most 「战车与操控 ▾」 pill (true in arena, optional in lobby) */
  showRobotPill?: boolean;
  /** Controlled active popover */
  activePopover?: TopChromePopoverId;
  onActivePopoverChange?: (next: TopChromePopoverId) => void;
  onOpenPlayerSettings?: () => void;
  onRobotAction?: (action: 'upright-robot' | 'return-to-spawn') => void;
  onDirectParamsChange?: (patch: Partial<RobotParameters>) => void;
  onToggleAimbotPreview?: () => void;
  /** Disable fixed top-right anchor when embedded inside a custom container */
  inline?: boolean;
  className?: string;
}

export function formatBackendShortLabel(
  backendId: RenderBackendId,
  backendBadge?: string
): string {
  if (backendId === 'simrender-shm') return 'SimRender';
  if (backendId === 'three-webgl2') return 'WebGL2';
  if (backendId === 'wgpu-native') return 'wgpu';
  if (backendBadge && /webgl2/i.test(backendBadge)) return 'WebGL2';
  if (backendBadge && /simrender/i.test(backendBadge)) return 'SimRender';
  return 'WebGPU';
}

/**
 * Exact 1:1 port of native `GlobalTopChromeView.axaml`:
 * Top-right 3 chamfered pills (`战车与操控 ▾`, `画质 XX FPS ▾` + backend pill, `音频/静音`)
 * opening `QuickSimPopover` (420px) and `QuickGraphicsPopover` (484px).
 */
export function GlobalTopChromeView({
  showRobotPill = true,
  activePopover: controlledPopover,
  onActivePopoverChange,
  onOpenPlayerSettings,
  onRobotAction,
  onDirectParamsChange,
  onToggleAimbotPreview,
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
  const activeRenderBackendId = useAppStore((s) => s.activeRenderBackendId);
  const renderQuality = useAppStore((s) => s.renderQuality);
  const controlSource = useAppStore((s) => s.controlSource);
  const mcuBoards = useAppStore((s) => s.mcuBoards);
  const audioConfig = useAppStore((s) => s.audioConfig);
  const patchAudioConfig = useAppStore((s) => s.patchAudioConfig);

  // Close open popover on outside click or Escape
  useEffect(() => {
    if (activePopover === 'none') return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setPopover('none');
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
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
  const backendLabel = formatBackendShortLabel(
    activeRenderBackendId,
    renderStats.backendBadge
  );
  const mcuRate =
    controlSource === 'mcu' && mcuBoards.length > 0
      ? `${mcuBoards[0].simSpeedRatio.toFixed(2)}×`
      : null;

  const pillClip = trBlChamferClipPath(6);
  const audioTooltip = audioConfig.enabled
    ? `音频开启 · 音效 ${Math.round(audioConfig.sfxVolume * 100)}% · 背景音乐 ${Math.round(
        audioConfig.bgmVolume * 100
      )}%（点击静音）`
    : '已静音（点击恢复音频）';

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
      {/* Top-Right 3 Persistent Tactical Pills */}
      <div className="pointer-events-auto flex items-center gap-1.5 h-[32px]">
        {/* Pill 1: 战车与操控 ▾ */}
        {showRobotPill && (
          <button
            type="button"
            onClick={() => setPopover(activePopover === 'sim' ? 'none' : 'sim')}
            className="h-[32px] px-2.5 flex items-center gap-1.5 text-[11.8px] font-semibold text-white transition-colors cursor-pointer"
            style={{
              clipPath: pillClip,
              backgroundColor: activePopover === 'sim' ? '#133146' : 'rgba(10, 17, 29, 0.82)',
              border: `1px solid ${
                activePopover === 'sim' ? '#00D4FF' : SM_THEME.borderPill
              }`,
            }}
            title="战车、操控模式、算法外设与快捷参数"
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
              <span className="font-mono text-[10.8px] font-bold text-[#36D97C]">
                {mcuRate}
              </span>
            )}
            <span className="text-[11px] text-[#A2BBD4]">▾</span>
          </button>
        )}

        {/* Pill 2: 画质 XX FPS ▾ (+ Backend Pill) */}
        <button
          type="button"
          onClick={() => setPopover(activePopover === 'graphics' ? 'none' : 'graphics')}
          className="h-[32px] px-2.5 flex items-center gap-1.5 text-[11.8px] font-semibold text-white transition-colors cursor-pointer"
          style={{
            clipPath: pillClip,
            backgroundColor: activePopover === 'graphics' ? '#133146' : 'rgba(10, 17, 29, 0.82)',
            border: `1px solid ${
              renderQuality.previewAimbotCamera
                ? SM_THEME.amber
                : activePopover === 'graphics'
                  ? '#00D4FF'
                  : SM_THEME.borderPill
            }`,
          }}
          title="画质预设、渲染后端、独立曝光与海康视角预览"
        >
          <span
            className="w-[6.5px] h-[6.5px] rounded-full shrink-0"
            style={{
              backgroundColor: renderQuality.previewAimbotCamera
                ? SM_THEME.amber
                : SM_THEME.blue,
            }}
          />
          <span>画质</span>
          <span
            className="font-mono text-[11.5px] font-bold"
            style={{
              color:
                fpsVal >=
                Math.min(55, (renderQuality.maxFps > 0 ? renderQuality.maxFps : 60) - 3)
                  ? SM_THEME.gold
                  : SM_THEME.red,
            }}
          >
            {fpsVal} FPS
          </span>
          <span className="px-1.5 py-[1px] rounded-[2px] bg-[#14253B] border border-[#2F4D70] font-mono text-[9.5px] font-semibold text-[#7CE6FC]">
            {backendLabel}
          </span>
          <span className="text-[11px] text-[#A2BBD4]">▾</span>
        </button>

        {/* Pill 3: 音频 / 静音 */}
        <button
          type="button"
          onClick={() => patchAudioConfig({ enabled: !audioConfig.enabled })}
          className="h-[32px] min-w-[68px] px-2.5 flex items-center justify-center gap-1.5 text-[11.8px] font-semibold text-white transition-colors cursor-pointer"
          style={{
            clipPath: pillClip,
            backgroundColor: 'rgba(10, 17, 29, 0.82)',
            border: `1px solid ${
              audioConfig.enabled ? SM_THEME.borderPill : '#8E3540'
            }`,
          }}
          title={audioTooltip}
          aria-label={audioConfig.enabled ? '静音' : '取消静音'}
        >
          <span
            className="w-[6.5px] h-[6.5px] rounded-full shrink-0"
            style={{
              backgroundColor: audioConfig.enabled ? SM_THEME.greenBright : SM_THEME.red,
            }}
          />
          {audioConfig.enabled ? (
            <Volume2 className="w-3.5 h-3.5 text-[#7CE6FC]" />
          ) : (
            <VolumeX className="w-3.5 h-3.5 text-[#FF8C94]" />
          )}
          <span>{audioConfig.enabled ? '音频' : '静音'}</span>
        </button>
      </div>

      {/* Popovers — expand downward right up to the bottom ControlHintStrip without artificial scroll clipping */}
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
