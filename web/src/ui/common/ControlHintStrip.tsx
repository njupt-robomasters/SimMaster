import React from 'react';
import type { CameraMode } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { KeyCapBadge } from './KeyCapBadge';
import { useViewportHudScale } from './ScaledAnchorBox';

export interface ControlHintItem {
  keyCap: string;
  label: string;
  highlight?: boolean;
  /** Highlight accent tone when `highlight` is true (default: warm gold for camera pills; cyan for tool toggles) */
  accent?: 'gold' | 'cyan';
  onClick?: () => void;
  startGroup?: boolean;
  disabled?: boolean;
  dataAttr?: string;
}

export type ControlHintContext = 'splash' | 'menu' | 'create-room' | 'join-match' | 'arena';

export interface ControlHintStripProps {
  /** Predefined page context for automatic native hints */
  context?: ControlHintContext;
  /** Explicit override for left gameplay/navigation hints */
  leftHints?: ControlHintItem[];
  /** Explicit override for right system/camera hints */
  rightHints?: ControlHintItem[];
  /** Active camera mode (1..5); highlighted in warm gold #F4A261 */
  cameraMode?: CameraMode;
  /** True when player is spectating or in modes 3-5 without direct chassis control */
  isSpectator?: boolean;
  /** Data-driven active robot input capabilities (never hardcoded by vehicle ID) */
  canJump?: boolean;
  hasFold?: boolean;
  hasLegs?: boolean;
  /** Show clickable 1..5 camera pills on the right side (auto-true in 'arena') */
  showCameraPills?: boolean;
  /** Allow modes 3-5 camera pills (honors room fairness rule) */
  allowExtraCameras?: boolean;
  /** True when currently in MCU firmware simulation mode (reveals persistent VT13 entry chip) */
  isMcuMode?: boolean;
  /** Open state for the real-time oscilloscope toggle chip */
  oscilloscopeOpen?: boolean;
  /** Open state for the VT13 remote controller toggle chip */
  vt13Open?: boolean;
  onSelectCameraMode?: (mode: CameraMode) => void;
  onOpenOscilloscope?: () => void;
  onOpenVt13?: () => void;
  onToggleFullscreen?: () => void;
  onOpenMenu?: () => void;
  className?: string;
}

function formatKeyCapLabel(code: string | undefined, fallback: string): string {
  if (!code) return fallback;
  if (code === 'Escape') return 'ESC';
  if (code.startsWith('Key') && code.length === 4) return code.slice(3);
  if (code.startsWith('Digit') && code.length === 6) return code.slice(5);
  return code;
}

function toggleBrowserFullscreen(): void {
  if (typeof window === 'undefined') return;
  const desktop = (window as Window & { simmasterDesktop?: { isElectron?: boolean; toggleFullscreen?: () => Promise<void> } }).simmasterDesktop;
  if (desktop?.isElectron && desktop.toggleFullscreen) {
    void desktop.toggleFullscreen();
    return;
  }
  if (document.fullscreenElement) {
    void document.exitFullscreen().catch(() => {});
  } else {
    void document.documentElement.requestFullscreen?.().catch(() => {});
  }
}

function HintChip({ item }: { item: ControlHintItem }) {
  const isCyan = item.accent === 'cyan';
  const activeHex = isCyan ? '#00D4FF' : '#F4A261';
  const content = (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <KeyCapBadge
        keyText={item.keyCap}
        highlighted={item.highlight}
        accentColor={item.highlight ? activeHex : '#5E86AA'}
      />
      <span
        className={`text-[12px] leading-none ${
          item.highlight
            ? isCyan
              ? 'text-[#8CE9FF] font-semibold'
              : 'text-[#FAD48E] font-semibold'
            : 'text-[#BBD0E4] font-normal'
        }`}
      >
        {item.label}
      </span>
    </span>
  );

  if (item.disabled) {
    return (
      <span
        data-hint-chip={item.dataAttr}
        className="inline-flex items-center px-1.5 py-[2px] rounded-[3px] opacity-35 pointer-events-none select-none border border-[#8DAEC9]/40 bg-[#132032]/40"
      >
        {content}
      </span>
    );
  }

  if (item.onClick) {
    return (
      <button
        type="button"
        onClick={item.onClick}
        aria-pressed={item.highlight ? true : undefined}
        data-hint-chip={item.dataAttr}
        className={`relative inline-flex items-center px-1.5 py-[2px] rounded-[3px] border transition-colors cursor-pointer select-none ${
          item.highlight
            ? isCyan
              ? 'bg-[#0C2736]/80 border-[#00D4FF]/75 shadow-[0_0_10px_rgba(0,212,255,0.22)]'
              : 'bg-[#2A2012]/70 border-[#F4A261]/75 shadow-[0_0_10px_rgba(244,162,97,0.22)]'
            : 'bg-[#132032]/55 border-[#5D80A2]/35 hover:border-[#8DB5DA]/65 hover:bg-[#1B2D44]/75'
        }`}
      >
        {content}
        {item.highlight && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute left-1 right-1 -bottom-[1px] h-[2px]"
            style={{ backgroundColor: activeHex }}
          />
        )}
      </button>
    );
  }

  return (
    <span data-hint-chip={item.dataAttr} className="inline-flex items-center py-[2px] select-none">
      {content}
    </span>
  );
}

/**
 * 1:1 Web port of native `SimMaster.DesignSystem.Controls.ControlHintStrip`:
 * Persistent full-width bottom 36px tactical keycap bar across all pages.
 */
export function ControlHintStrip({
  context = 'menu',
  leftHints,
  rightHints,
  cameraMode,
  isSpectator = false,
  canJump = false,
  hasFold = false,
  hasLegs = false,
  showCameraPills,
  allowExtraCameras = true,
  isMcuMode = false,
  oscilloscopeOpen = false,
  vt13Open = false,
  onSelectCameraMode,
  onOpenOscilloscope,
  onOpenVt13,
  onToggleFullscreen,
  onOpenMenu,
  className = '',
}: ControlHintStripProps) {
  const { language } = useI18n();
  const isEn = language === 'en-US';
  const toggleOverlay = useAppStore((s) => s.toggleOverlay);
  const keyBindings = useAppStore((s) => s.keyBindings);
  const hudScale = useViewportHudScale(1920, 1080, 0.72, 1.15);

  const handleFullscreen = onToggleFullscreen ?? toggleBrowserFullscreen;
  const handleMenu =
    onOpenMenu ??
    (() => {
      toggleOverlay('settings');
    });
  const handleOscilloscope =
    onOpenOscilloscope ??
    (() => {
      toggleOverlay('oscilloscope');
    });
  const handleVt13 =
    onOpenVt13 ??
    (() => {
      toggleOverlay('vt13');
    });

  const resolvedLeftHints: ControlHintItem[] = React.useMemo(() => {
    if (leftHints) return leftHints;
    if (context === 'splash' || context === 'menu' || context === 'create-room' || context === 'join-match') {
      return [];
    }

    // Arena mode hints: Modes 1-2 Player vs Modes 3-5 Spectator/FreeFly
    const inPlayerModes = !isSpectator && (cameraMode === 1 || cameraMode === 2);
    if (inPlayerModes) {
      const hints: ControlHintItem[] = [
        { keyCap: 'WASD', label: isEn ? 'Move' : '移动' },
        { keyCap: 'Shift/Ctrl', label: isEn ? 'Spin Top' : '小陀螺' },
      ];
      if (canJump && hasFold) {
        hints.push({ keyCap: 'E', label: isEn ? 'Jump/Fold' : '跳跃/折叠' });
        hints.push({ keyCap: 'Q', label: isEn ? 'Unfold' : '展开' });
      } else if (canJump) {
        hints.push({ keyCap: 'E', label: isEn ? 'Jump' : '跳跃' });
      } else if (hasFold) {
        hints.push({ keyCap: 'E', label: isEn ? 'Fold' : '折叠' });
        hints.push({ keyCap: 'Q', label: isEn ? 'Unfold' : '展开' });
      }
      if (hasLegs) {
        hints.push({ keyCap: 'Z/X/C', label: isEn ? 'Leg Height' : '腿高' });
      }
      hints.push(
        { keyCap: isEn ? 'LMB' : '左键', label: isEn ? 'Fire' : '开火', startGroup: true },
        { keyCap: isEn ? 'RMB' : '右键', label: isEn ? 'Auto-Aim' : '自瞄' },
        { keyCap: 'O', label: isEn ? 'Supply' : '补给', startGroup: true },
        { keyCap: 'H', label: isEn ? 'Exchange' : '兑换' },
        { keyCap: 'P', label: isEn ? 'Select Robot' : '选车' },
      );
      return hints;
    }

    return [
      { keyCap: 'Tab', label: isEn ? 'Next Target' : '切换目标' },
      { keyCap: 'WASD', label: isEn ? 'Move Camera' : '移动视角', startGroup: true },
      { keyCap: 'Shift/Ctrl', label: isEn ? 'Up / Down' : '升降' },
      { keyCap: isEn ? 'Wheel' : '滚轮', label: isEn ? 'Zoom' : '缩放' },
      { keyCap: 'P', label: isEn ? 'Login Robot' : '登录战车', startGroup: true },
    ];
  }, [leftHints, context, isEn, isSpectator, cameraMode, canJump, hasFold, hasLegs]);

  const shouldShowCameras = showCameraPills ?? context === 'arena';

  const scopeKeyCap = formatKeyCapLabel(keyBindings.openOscilloscope, 'F9');
  const vt13KeyCap = formatKeyCapLabel(keyBindings.openVt13, 'F10');

  const resolvedRightHints: ControlHintItem[] = React.useMemo(() => {
    if (rightHints) return rightHints;
    const items: ControlHintItem[] = [];
    if (shouldShowCameras) {
      const camDefs: Array<{ mode: CameraMode; zh: string; en: string; extra?: boolean }> = [
        { mode: 1, zh: '第一人称', en: 'FPV' },
        { mode: 2, zh: '第三人称', en: 'TPV' },
        { mode: 3, zh: '导播视角', en: 'Broadcast', extra: true },
        { mode: 4, zh: '俯视视角', en: 'Top-Down', extra: true },
        { mode: 5, zh: '自由飞行', en: 'Free-Fly', extra: true },
      ];
      for (const cam of camDefs) {
        const disabled = Boolean(cam.extra && !allowExtraCameras);
        items.push({
          keyCap: String(cam.mode),
          label: isEn ? cam.en : cam.zh,
          highlight: cameraMode === cam.mode,
          disabled,
          onClick: disabled || !onSelectCameraMode ? undefined : () => onSelectCameraMode(cam.mode),
        });
      }
    }

    if (context === 'arena') {
      items.push({
        keyCap: scopeKeyCap,
        label: isEn ? 'Scope' : '示波器',
        highlight: Boolean(oscilloscopeOpen),
        accent: 'cyan',
        startGroup: items.length > 0,
        onClick: handleOscilloscope,
        dataAttr: 'oscilloscope',
      });
      if (isMcuMode) {
        items.push({
          keyCap: vt13KeyCap,
          label: isEn ? 'VT13' : 'VT13 遥控器',
          highlight: Boolean(vt13Open),
          accent: 'cyan',
          onClick: handleVt13,
          dataAttr: 'vt13',
        });
      }
    }

    items.push(
      {
        keyCap: 'F11',
        label: isEn ? 'Fullscreen' : '全屏',
        startGroup: items.length > 0,
        onClick: handleFullscreen,
      },
      {
        keyCap: 'ESC',
        label: isEn ? 'Menu' : '菜单',
        onClick: handleMenu,
      },
    );
    return items;
  }, [
    rightHints,
    shouldShowCameras,
    allowExtraCameras,
    cameraMode,
    context,
    scopeKeyCap,
    vt13KeyCap,
    oscilloscopeOpen,
    vt13Open,
    isMcuMode,
    isEn,
    onSelectCameraMode,
    handleOscilloscope,
    handleVt13,
    handleFullscreen,
    handleMenu,
  ]);

  return (
    <footer
      aria-label="Control hints"
      className={`pointer-events-auto w-full h-[36px] shrink-0 flex items-center justify-between gap-3 px-4 bg-[#0A101A]/85 backdrop-blur-md border-t border-[#243449] select-none overflow-hidden ${className}`}
    >
      {/* Left context-sensitive gameplay/navigation hints */}
      <div
        className="flex items-center gap-2 min-w-0 overflow-x-auto no-scrollbar"
        style={{ transform: hudScale < 0.95 ? `scale(${hudScale})` : undefined, transformOrigin: 'left center' }}
      >
        {resolvedLeftHints.map((item, idx) => (
          <React.Fragment key={`${item.keyCap}-${item.label}-${idx}`}>
            {item.startGroup && idx > 0 && (
              <span aria-hidden="true" className="w-[1px] h-[18px] bg-[#627893]/65 mx-0.5 shrink-0" />
            )}
            <HintChip item={item} />
          </React.Fragment>
        ))}
      </div>

      {/* Right clickable camera pills + F11 + ESC */}
      <div
        className="flex items-center gap-2 shrink-0"
        style={{ transform: hudScale < 0.95 ? `scale(${hudScale})` : undefined, transformOrigin: 'right center' }}
      >
        {resolvedRightHints.map((item, idx) => (
          <React.Fragment key={`${item.keyCap}-${item.label}-${idx}`}>
            {item.startGroup && idx > 0 && (
              <span aria-hidden="true" className="w-[1px] h-[18px] bg-[#627893]/65 mx-0.5 shrink-0" />
            )}
            <HintChip item={item} />
          </React.Fragment>
        ))}
      </div>
    </footer>
  );
}
