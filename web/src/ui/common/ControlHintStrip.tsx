import React from 'react';
import {
  resolveRobotActionKeyCode,
  resolveRobotActionLabel,
  type CameraMode,
  type NativeKeyBindingsConfig,
  type RobotControllerActionSpec,
} from '@/contracts';
import { isCameraModeAllowed } from '@/contracts/CameraPermissions';
import { canOpenExchange } from '@/app/runtime/PlayerEligibility';
import { togglePlatformFullscreen } from '@/app/PlatformShellAdapter';
import { hasHeavyLauncher } from '@/sim/launcherSettings';
import { useI18n } from '@/i18n';
import { useMobileArena } from '@/mobileArena';
import { useAppStore } from '@/store';
import { KeyCapBadge } from './KeyCapBadge';
import { useViewportHudScale } from './ScaledAnchorBox';
import { useActiveFirmwareControls } from './useActiveFirmwareControls';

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

export type ControlHintContext =
  | 'splash'
  | 'menu'
  | 'create-room'
  | 'join-match'
  | 'system'
  | 'arena';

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
  /** True only when a spectator has clicked/attached to an ONLINE robot (unlocks 1 FPV / 2 TPV) */
  hasSpectatorTarget?: boolean;
  /** Optional profile ID override (defaults to `useAppStore.selectedProfileId`) */
  profileId?: string;
  /** @deprecated Kept for callers migrating off legacy capability booleans; dynamic `controllerActions` is authoritative. */
  canJump?: boolean;
  /** @deprecated Kept for callers migrating off legacy capability booleans; dynamic `controllerActions` is authoritative. */
  hasFold?: boolean;
  /** @deprecated Kept for callers migrating off legacy capability booleans; dynamic `controllerActions` is authoritative. */
  hasLegs?: boolean;
  /** Show clickable 1..5 camera pills on the right side (auto-true in 'arena') */
  showCameraPills?: boolean;
  /** Allow drivers to switch away from first person. */
  allowExtraCameras?: boolean;
  allowBigMap?: boolean;
  /** True when currently in MCU firmware simulation mode (reveals persistent VT13 entry chip) */
  isMcuMode?: boolean;
  /** Open state for the VT13 remote controller toggle chip */
  vt13Open?: boolean;
  onSelectCameraMode?: (mode: CameraMode) => void;
  onOpenSupply?: () => void;
  onOpenExchange?: () => void;
  onToggleBigMap?: () => void;
  onNextSpectatorTarget?: () => void;
  onOpenVt13?: () => void;
  onToggleFullscreen?: () => void;
  onOpenMenu?: () => void;
  className?: string;
}

function formatKeyCapLabel(code: string | undefined, fallback: string): string {
  if (!code) return fallback;
  if (code === 'Escape') return 'ESC';
  if (code === 'Space') return 'Space';
  if (code === 'ShiftLeft' || code === 'ShiftRight') return 'Shift';
  if (code === 'ControlLeft' || code === 'ControlRight') return 'Ctrl';
  if (code === 'AltLeft' || code === 'AltRight') return 'Alt';
  if (code.startsWith('Key') && code.length === 4) return code.slice(3);
  if (code.startsWith('Digit') && code.length === 6) return code.slice(5);
  return code;
}

function formatMoveKeyCap(bindings: NativeKeyBindingsConfig): string {
  const fwd = formatKeyCapLabel(bindings.moveForward, 'W');
  const left = formatKeyCapLabel(bindings.moveLeft, 'A');
  const back = formatKeyCapLabel(bindings.moveBackward, 'S');
  const right = formatKeyCapLabel(bindings.moveRight, 'D');
  const singleChars = [fwd, left, back, right].every((k) => k.length === 1);
  return singleChars ? `${fwd}${left}${back}${right}` : `${fwd}/${left}/${back}/${right}`;
}

function formatSpinKeyCap(bindings: NativeKeyBindingsConfig): string {
  const ccw = formatKeyCapLabel(bindings.spinTopCcw ?? bindings.spinTop, 'Shift');
  const cw = formatKeyCapLabel(bindings.spinTopCw, 'Ctrl');
  return ccw === cw ? ccw : `${ccw}/${cw}`;
}

function resolveActionKeyFallback(actionId: string, bindings: NativeKeyBindingsConfig): string | undefined {
  switch (actionId) {
    case 'jump': return bindings.jump;
    case 'fold': return bindings.fold ?? bindings.crouchFold;
    case 'unfold': return bindings.unfold;
    case 'leg_low':
    case 'legLow': return bindings.legLow;
    case 'leg_mid':
    case 'legMiddle': return bindings.legMiddle;
    case 'leg_high':
    case 'legHigh': return bindings.legHigh;
    default: return undefined;
  }
}

function buildDynamicActionHints(
  actions: readonly RobotControllerActionSpec[],
  overrides: Readonly<Record<string, string>> | undefined,
  bindings: NativeKeyBindingsConfig,
  language: string,
): ControlHintItem[] {
  const hints: ControlHintItem[] = [];
  for (const action of actions) {
    const rawOverride = overrides?.[action.id];
    const code = rawOverride
      ? resolveRobotActionKeyCode(action, overrides)
      : resolveActionKeyFallback(action.id, bindings) ?? resolveRobotActionKeyCode(action, overrides);
    hints.push({
      keyCap: formatKeyCapLabel(code, code),
      label: resolveRobotActionLabel(action.label, language),
      dataAttr: `action-${action.id}`,
    });
  }
  return hints;
}

function buildLegacyCapabilityHints(
  bindings: NativeKeyBindingsConfig,
  { canJump, hasFold, hasLegs }: { canJump?: boolean; hasFold?: boolean; hasLegs?: boolean },
  isEn: boolean,
): ControlHintItem[] {
  const hints: ControlHintItem[] = [];
  if (canJump) {
    hints.push({
      keyCap: formatKeyCapLabel(bindings.jump, 'E'),
      label: isEn ? 'Jump' : '跳跃',
      dataAttr: 'action-jump',
    });
  }
  if (hasFold) {
    const foldKey = formatKeyCapLabel(bindings.fold ?? bindings.crouchFold, 'E');
    const unfoldKey = formatKeyCapLabel(bindings.unfold, 'Q');
    hints.push({
      keyCap: foldKey === unfoldKey ? foldKey : `${foldKey}/${unfoldKey}`,
      label: isEn ? 'Fold' : '折叠',
      dataAttr: 'action-fold',
    });
  }
  if (hasLegs) {
    const low = formatKeyCapLabel(bindings.legLow, 'Z');
    const mid = formatKeyCapLabel(bindings.legMiddle, 'X');
    const high = formatKeyCapLabel(bindings.legHigh, 'C');
    hints.push({
      keyCap: `${low}/${mid}/${high}`,
      label: isEn ? 'Leg Height' : '腿高',
      dataAttr: 'action-legs',
    });
  }
  return hints;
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
        onClick={(e) => {
          e.currentTarget.blur();
          item.onClick?.();
        }}
        aria-pressed={item.highlight ? true : undefined}
        data-hint-chip={item.dataAttr}
        className={`relative inline-flex items-center px-1.5 py-[2px] rounded-[3px] border transition-colors cursor-pointer select-none ${
          item.highlight
            ? isCyan
              ? 'bg-[#0C2736]/85 border-[#00D4FF]/80 shadow-[0_0_10px_rgba(0,212,255,0.22)]'
              : 'bg-[#3D2C12]/90 border-[#F4B951]/90 shadow-[0_0_10px_rgba(244,185,81,0.26)]'
            : 'bg-[#132032]/55 border-[#5D80A2]/35 hover:border-[#8DB5DA]/65 hover:bg-[#1B2D44]/75'
        }`}
      >
        {content}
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
export const ControlHintStrip = React.memo(function ControlHintStrip({
  context = 'menu',
  leftHints,
  rightHints,
  cameraMode,
  isSpectator = false,
  hasSpectatorTarget = false,
  profileId,
  canJump,
  hasFold,
  hasLegs,
  showCameraPills,
  allowExtraCameras = true,
  allowBigMap = true,
  isMcuMode: requestedMcuMode = false,
  vt13Open = false,
  onSelectCameraMode,
  onOpenSupply,
  onOpenExchange,
  onToggleBigMap,
  onNextSpectatorTarget,
  onOpenVt13,
  onToggleFullscreen,
  onOpenMenu,
  className = '',
}: ControlHintStripProps) {
  const { language } = useI18n();
  const isEn = language === 'en-US';
  const handheld = useMobileArena();
  const isMcuMode = !handheld && requestedMcuMode;
  const firmware = useActiveFirmwareControls(context === 'arena' && isMcuMode && !isSpectator);
  const activeRobot = useAppStore((s) => {
    const targetId = profileId ?? s.selectedProfileId;
    return s.robotCatalog.find((entry) => entry.profileId === targetId);
  });
  const robotActionKeyBindings = useAppStore((s) => s.robotActionKeyBindings);
  const toggleOverlay = useAppStore((s) => s.toggleOverlay);
  const setScreen = useAppStore((s) => s.setScreen);
  const keyBindings = useAppStore((s) => s.keyBindings);
  // Narrow primitive selectors: 0 re-renders on steady-state 25 Hz snapshots.
  const canShowSupply = useAppStore((s) => {
    if (isSpectator || context !== 'arena') return false;
    if (!s.matchSnapshot) return true;
    const local = s.matchSnapshot.robots.find((r) => r.robotId === s.selectedRobotId);
    return canOpenExchange(s.matchSnapshot, local, 'ammo');
  });
  const canShowExchange = useAppStore((s) => {
    if (isSpectator || context !== 'arena') return false;
    if (!s.matchSnapshot) return true;
    const local = s.matchSnapshot.robots.find((r) => r.robotId === s.selectedRobotId);
    return canOpenExchange(s.matchSnapshot, local, 'hp');
  });
  const isHeavySeat = useAppStore((s) => {
    if (isSpectator || context !== 'arena') return false;
    const local = s.matchSnapshot?.robots.find((r) => r.robotId === s.selectedRobotId);
    if (local) return hasHeavyLauncher(local);
    return s.selectedRobotId > 0 && hasHeavyLauncher({ robotId: s.selectedRobotId });
  });
  const hudScale = useViewportHudScale(1920, 1080, 0.666, 1.15);

  const handleFullscreen = onToggleFullscreen ?? togglePlatformFullscreen;
  const defaultHandleMenu = React.useCallback(() => {
    if (context === 'arena') toggleOverlay('settings');
    else setScreen('menu');
  }, [context, toggleOverlay, setScreen]);
  const handleMenu = onOpenMenu ?? defaultHandleMenu;
  const defaultHandleVt13 = React.useCallback(() => toggleOverlay('vt13'), [toggleOverlay]);
  const handleVt13 = onOpenVt13 ?? defaultHandleVt13;
  const handleOpenPlayerSettings = React.useCallback(() => toggleOverlay('playerSettings'), [toggleOverlay]);
  const handleOpenSupply = React.useCallback(() => {
    onOpenSupply?.();
  }, [onOpenSupply]);
  const handleOpenExchange = React.useCallback(() => {
    onOpenExchange?.();
  }, [onOpenExchange]);
  const handleToggleBigMap = React.useCallback(() => {
    onToggleBigMap?.();
  }, [onToggleBigMap]);
  const handleNextSpectatorTarget = React.useCallback(() => {
    onNextSpectatorTarget?.();
  }, [onNextSpectatorTarget]);

  const supplyKeyCap = isHeavySeat ? 'I' : formatKeyCapLabel(keyBindings.quickBuyAmmo, 'O');
  const exchangeKeyCap = formatKeyCapLabel(keyBindings.quickBuyHp, 'H');
  const playerSettingsKeyCap = formatKeyCapLabel(keyBindings.playerSettings, 'P');
  const moveKeyCap = formatMoveKeyCap(keyBindings);
  const spinKeyCap = formatSpinKeyCap(keyBindings);

  const resolvedLeftHints: ControlHintItem[] = React.useMemo(() => {
    if (leftHints) return leftHints;
    const mapHint: ControlHintItem[] = allowBigMap || isSpectator ? [{
      keyCap: 'M',
      label: isEn ? 'Map' : '大地图',
      onClick: handleToggleBigMap,
      dataAttr: 'bigmap',
      startGroup: isSpectator,
    }] : [];
    if (
      context === 'splash' ||
      context === 'menu' ||
      context === 'create-room' ||
      context === 'join-match' ||
      context === 'system'
    ) {
      return [];
    }

    const settingsHint: ControlHintItem = {
      keyCap: playerSettingsKeyCap,
      label: isEn ? 'Settings' : '选手设置',
      onClick: handleOpenPlayerSettings,
      dataAttr: 'player-settings',
    };
    if (!isSpectator && (cameraMode === 1 || cameraMode === 2)) {
      const refereeHints: ControlHintItem[] = [];
      if (canShowSupply) {
        refereeHints.push({
          keyCap: supplyKeyCap,
          label: isHeavySeat ? (isEn ? '42mm Supply' : '42mm补给') : (isEn ? 'Supply' : '补给'),
          startGroup: !isMcuMode,
          onClick: handleOpenSupply,
          dataAttr: 'supply',
        });
      }
      if (canShowExchange) {
        refereeHints.push({
          keyCap: exchangeKeyCap,
          label: isEn ? 'Exchange' : '兑换',
          startGroup: !isMcuMode && refereeHints.length === 0,
          onClick: handleOpenExchange,
          dataAttr: 'exchange',
        });
      }
      if (isMcuMode) {
        const bindings = firmware?.keyboard.map(({ key, label }, index) => ({
          keyCap: typeof key === 'string' ? key : key[language],
          label: label[language],
          startGroup: index === 0,
          dataAttr: 'firmware',
        })) ?? [];
        return [settingsHint, ...refereeHints, ...mapHint, ...bindings];
      }
      const dynamicActions = activeRobot?.controllerActions ?? [];
      const actionHints = dynamicActions.length > 0
        ? buildDynamicActionHints(
            dynamicActions,
            activeRobot ? robotActionKeyBindings[activeRobot.profileId] : undefined,
            keyBindings,
            language,
          )
        : buildLegacyCapabilityHints(keyBindings, { canJump, hasFold, hasLegs }, isEn);
      const hints: ControlHintItem[] = [
        { keyCap: moveKeyCap, label: isEn ? 'Move' : '移动' },
        { keyCap: spinKeyCap, label: isEn ? 'Spin Top' : '小陀螺' },
        ...actionHints,
      ];
      hints.push(
        { keyCap: isEn ? 'LMB' : '左键', label: isEn ? 'Fire' : '射击', startGroup: true },
        { keyCap: isEn ? 'RMB' : '右键', label: isEn ? 'Auto-Aim' : '自瞄' },
        ...refereeHints,
        ...mapHint,
        settingsHint,
      );
      return hints;
    }

    if (!isSpectator) {
      return [
        settingsHint,
        ...mapHint,
        { keyCap: moveKeyCap, label: isEn ? 'Pan' : '平移', startGroup: true },
        { keyCap: isEn ? 'Drag' : '鼠标拖拽', label: isEn ? 'Orbit' : '环绕' },
        {
          keyCap: isEn ? 'Wheel' : '滚轮',
          label: cameraMode === 5 ? (isEn ? 'Speed' : '调速') : isEn ? 'Zoom' : '缩放',
        },
      ];
    }

    return [
      {
        keyCap: 'Tab',
        label: isEn ? 'Next Target' : '切换目标',
        onClick: handleNextSpectatorTarget,
        dataAttr: 'next-target',
      },
      { keyCap: moveKeyCap, label: isEn ? 'Move Camera' : '移动视角', startGroup: true },
      { keyCap: spinKeyCap, label: isEn ? 'Up / Down' : '升降' },
      {
        keyCap: isEn ? 'Wheel' : '滚轮',
        label: cameraMode === 5 ? (isEn ? 'Speed' : '调速') : isEn ? 'Zoom' : '缩放',
      },
      ...mapHint,
      {
        keyCap: playerSettingsKeyCap,
        label: isEn ? 'Login Robot' : '登录战车',
        highlight: true,
        accent: 'cyan',
        onClick: handleOpenPlayerSettings,
        dataAttr: 'login-robot',
      },
    ];
  }, [
    leftHints,
    firmware,
    language,
    isMcuMode,
    context,
    isEn,
    isSpectator,
    cameraMode,
    activeRobot,
    robotActionKeyBindings,
    keyBindings,
    canJump,
    hasFold,
    hasLegs,
    canShowSupply,
    canShowExchange,
    isHeavySeat,
    moveKeyCap,
    spinKeyCap,
    supplyKeyCap,
    exchangeKeyCap,
    playerSettingsKeyCap,
    handleOpenSupply,
    handleOpenExchange,
    handleToggleBigMap,
    allowBigMap,
    handleOpenPlayerSettings,
    handleNextSpectatorTarget,
  ]);

  const shouldShowCameras = showCameraPills ?? context === 'arena';

  const vt13KeyCap = formatKeyCapLabel(keyBindings.openVt13, 'F10');

  const resolvedRightHints: ControlHintItem[] = React.useMemo(() => {
    if (rightHints) return rightHints;
    const items: ControlHintItem[] = [];
    if (shouldShowCameras) {
      const camDefs: Array<{ mode: CameraMode; zh: string; en: string }> = [
        { mode: 1, zh: '第一人称', en: 'FPV' },
        { mode: 2, zh: '第三人称', en: 'TPV' },
        { mode: 3, zh: '导播视角', en: 'Broadcast' },
        { mode: 4, zh: '俯视视角', en: 'Top-Down' },
        { mode: 5, zh: '自由飞行', en: 'Free-Fly' },
      ];
      for (const cam of camDefs) {
        if (!isCameraModeAllowed(cam.mode, { isSpectator, hasSpectatorTarget, allowExtraCameras })) continue;
        items.push({
          keyCap: String(cam.mode),
          label: isEn ? cam.en : cam.zh,
          highlight: cameraMode === cam.mode,
          dataAttr: `camera-${cam.mode}`,
          onClick: onSelectCameraMode && (() => onSelectCameraMode(cam.mode)),
        });
      }
    }

    if (context === 'arena' && isMcuMode && !isSpectator) {
      items.push({
        keyCap: vt13KeyCap,
        label: isEn ? 'VT13' : 'VT13 遥控器',
        highlight: Boolean(vt13Open),
        accent: 'cyan',
        startGroup: items.length > 0,
        onClick: handleVt13,
        dataAttr: 'vt13',
      });
    }

    if (!handheld || document.fullscreenEnabled) items.push({
      keyCap: 'F11',
      label: isEn ? 'Fullscreen' : '全屏',
      startGroup: items.length > 0,
      onClick: handleFullscreen,
    });

    if (context === 'arena') {
      items.push({
        keyCap: 'ESC',
        label: isEn ? 'Menu' : '菜单',
        onClick: handleMenu,
      });
    } else if (context === 'create-room' || context === 'join-match' || context === 'system') {
      items.push({
        keyCap: 'ESC',
        label: isEn ? 'Back' : '返回',
        onClick: handleMenu,
      });
    }
    return items;
  }, [
    rightHints,
    handheld,
    shouldShowCameras,
    allowExtraCameras,
    isSpectator,
    hasSpectatorTarget,
    cameraMode,
    context,
    vt13KeyCap,
    vt13Open,
    isMcuMode,
    isEn,
    onSelectCameraMode,
    handleVt13,
    handleFullscreen,
    handleMenu,
  ]);

  // Keep the two groups on one row. Long translations and optional controls can
  // exceed the virtual canvas at the minimum HUD scale, covering the M/P buttons.
  const rowRef = React.useRef<HTMLDivElement>(null);
  const [fitScale, setFitScale] = React.useState(1);
  const baseScale = !handheld && hudScale < 0.98 ? hudScale : 1;
  React.useLayoutEffect(() => {
    const row = rowRef.current;
    const footer = row?.parentElement;
    if (context !== 'arena' || !row || !footer || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      if (row.offsetWidth && footer.clientWidth) {
        setFitScale(Math.min(1, footer.clientWidth / row.offsetWidth));
      }
    };
    const observer = new ResizeObserver(update);
    observer.observe(row);
    observer.observe(footer);
    update();
    return () => observer.disconnect();
  }, [context]);
  const scale = context === 'arena' ? Math.min(baseScale, fitScale) : baseScale;
  const scaledRowStyle: React.CSSProperties = {
    width: `${100 / baseScale}%`,
    minWidth: context === 'arena' ? 'max-content' : undefined,
    transform: scale < 1 ? `scale(${scale})` : undefined,
    transformOrigin: 'left center',
  };

  if (handheld && !resolvedLeftHints.length && !resolvedRightHints.length) return null;
  return (
    <footer
      aria-label="Control hints"
      className={`pointer-events-auto w-full h-[36px] shrink-0 flex items-center bg-[#0A101A]/85 backdrop-blur-md border-t border-[#243449] select-none overflow-hidden ${className}`}
    >
      <div
        className="shrink-0 flex items-center justify-between gap-2 px-3.5"
        ref={rowRef}
        style={scaledRowStyle}
      >
        {/* Left context-sensitive gameplay/navigation hints */}
        <div className="flex items-center gap-1.5 min-w-0">
          {resolvedLeftHints.map((item, idx) => (
            <React.Fragment key={`${item.keyCap}-${item.label}-${idx}`}>
              {item.startGroup && idx > 0 && (
                <span aria-hidden="true" className="w-[1px] h-[16px] bg-[#627893]/65 mx-0.5 shrink-0" />
              )}
              <HintChip item={item} />
            </React.Fragment>
          ))}
        </div>

        {/* Right clickable camera pills + F11 + ESC */}
        <div className="flex items-center gap-1.5 shrink-0">
          {resolvedRightHints.map((item, idx) => (
            <React.Fragment key={`${item.keyCap}-${item.label}-${idx}`}>
              {item.startGroup && idx > 0 && (
                <span aria-hidden="true" className="w-[1px] h-[16px] bg-[#627893]/65 mx-0.5 shrink-0" />
              )}
              <HintChip item={item} />
            </React.Fragment>
          ))}
        </div>
      </div>
    </footer>
  );
});
