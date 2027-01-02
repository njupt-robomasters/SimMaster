import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { useI18n } from '@/i18n';
import { useMobileArena } from '@/mobileArena';
import { useAppStore, type ToastItem, type ToastKind } from '@/store';
import { ChamferPanel, type ChamferAccent } from './ChamferPanel';
import { useViewportHudScale } from './ScaledAnchorBox';
import { useBottomOverlayInset } from './useBottomOverlayInset';

const ICON_BY_KIND: Record<ToastKind, React.ReactNode> = {
  info: <Info className="w-4 h-4 text-[#38B6FF] shrink-0" />,
  success: <CheckCircle2 className="w-4 h-4 text-[#36D97C] shrink-0" />,
  warning: <AlertTriangle className="w-4 h-4 text-[#F6C84C] shrink-0" />,
  error: <XCircle className="w-4 h-4 text-[#E95661] shrink-0" />,
};

const ACCENT_BY_KIND: Record<ToastKind, ChamferAccent> = {
  info: 'cyan',
  success: 'emerald',
  warning: 'amber',
  error: 'red',
};

/**
 * Strict 4-level semantic toast color palette (never team-colored):
 * - `info`: Blue (general/informational)
 * - `success`: Green (positive/succeeded)
 * - `warning`: Yellow/Amber (negative/cautionary/penalties/expiring/denied)
 * - `error`: Red (critical errors & room disconnects/reconnecting ONLY)
 */
export const TOAST_SEMANTIC_HEX: Readonly<Record<ToastKind, string>> = {
  info: '#38B6FF',
  success: '#36D97C',
  warning: '#F6C84C',
  error: '#E95661',
};

export const TOAST_ARENA_TEXT_HEX: Readonly<Record<ToastKind, string>> = {
  info: '#7CE0FF',
  success: '#7AF0AA',
  warning: '#FDE08D',
  error: '#FFA2AA',
};

const HEX_BY_KIND = TOAST_SEMANTIC_HEX;
const ARENA_TEXT_BY_KIND = TOAST_ARENA_TEXT_HEX;

function ArenaBanner({ kind, children }: { kind: ToastKind; children: React.ReactNode }) {
  return (
    <ChamferPanel
      role="alert"
      accent={ACCENT_BY_KIND[kind]}
      accentEdge="left"
      accentColor={HEX_BY_KIND[kind]}
      borderColor={HEX_BY_KIND[kind]}
      surfaceColor="rgba(11, 18, 31, 0.95)"
      cutSize={8}
      className="pointer-events-none max-w-[540px] shadow-[0_8px_24px_rgba(2,6,14,0.68)]"
      bodyClassName="flex items-center justify-center px-4 py-[7px] text-[13px] font-semibold tracking-wide leading-snug"
      data-toast-kind={kind}
    >
      <span style={{ color: ARENA_TEXT_BY_KIND[kind] }}>{children}</span>
    </ChamferPanel>
  );
}

type ToastLayout = 'card' | 'banner' | 'header' | 'hidden';

function HeaderNotice({ kind, children }: { kind: ToastKind; children: React.ReactNode }) {
  return (
    <div role="status" data-toast-kind={kind} className="truncate text-xs font-medium" style={{ color: ARENA_TEXT_BY_KIND[kind] }}>
      {children}
    </div>
  );
}

function ToastRow({
  item,
  onDismiss,
  closeLabel,
  layout,
}: {
  item: ToastItem;
  onDismiss: (id: string) => void;
  closeLabel: string;
  layout: ToastLayout;
}) {
  useEffect(() => {
    if (item.durationMs <= 0) return;
    // Switching between the HUD, a recovery dialog and the menu must not replay old notices.
    const remaining = item.createdAtMs + item.durationMs - Date.now();
    const timer = window.setTimeout(() => onDismiss(item.id), Math.max(0, remaining));
    return () => window.clearTimeout(timer);
  }, [item.id, item.message, item.createdAtMs, item.durationMs, onDismiss]);

  // Keep expiry active for notices hidden by an overlay or a higher-priority connection warning.
  if (layout === 'hidden') return null;
  if (layout === 'header') return <HeaderNotice kind={item.kind}>{item.message}</HeaderNotice>;
  if (layout === 'banner') return <ArenaBanner kind={item.kind}>{item.message}</ArenaBanner>;

  return (
    <ChamferPanel
      role="alert"
      accent={ACCENT_BY_KIND[item.kind]}
      accentEdge="left"
      accentColor={HEX_BY_KIND[item.kind]}
      borderColor={`${HEX_BY_KIND[item.kind]}AA`}
      surfaceColor="rgba(11, 18, 31, 0.95)"
      cutSize={8}
      className="pointer-events-auto max-w-sm shadow-xl"
      bodyClassName="flex items-start gap-2.5 px-3.5 py-2.5 text-xs text-[#F0F4F8]"
      data-toast-kind={item.kind}
    >
      {ICON_BY_KIND[item.kind]}
      <span className="min-w-0 flex-1 leading-relaxed [overflow-wrap:anywhere]">{item.message}</span>
      <button
        type="button"
        onClick={() => onDismiss(item.id)}
        className="text-[#9BB0C9] hover:text-white transition-colors cursor-pointer"
        aria-label={closeLabel}
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </ChamferPanel>
  );
}

export interface ToastStackProps {
  className?: string;
  /** Feedback for actions performed while the arena HUD is covered. */
  inDrawer?: boolean;
  /** Identifies which HandheldFrame drawer hosts this inline header notice. */
  drawerPanel?: string;
  /** Render inline as a normal flex child inside ArenaHudRoot's unified under-gold vertical stack. */
  embeddedInStack?: boolean;
  /** Force arena banner style even if store.screen is not 'arena' (used by UnderGoldToastHost). */
  forceArenaBanner?: boolean;
  /** Suppress arena-screen toasts when ArenaHudRoot renders them inside its unified stack. */
  hideInArena?: boolean;
  /** Recovery settings replace the scoreboard with a page header. */
  aboveSettings?: boolean;
  /** Optional HUD scale override for standalone arena rendering. */
  hudScaleOverride?: number;
}

export function ToastStack({
  className = '',
  inDrawer = false,
  drawerPanel,
  embeddedInStack = false,
  forceArenaBanner = false,
  hideInArena = false,
  aboveSettings = false,
  hudScaleOverride,
}: ToastStackProps) {
  const { t } = useI18n();
  const handheld = useMobileArena();
  const screen = useAppStore((s) => s.screen);
  const identityModalOpen = useAppStore((s) => s.openOverlays.identityModal);
  const settingsOpen = useAppStore((s) => s.openOverlays.settings);
  const settingsOverlayMode = useAppStore((s) => s.settingsOverlayMode);
  const desktopHandoffOpen = useAppStore((s) => s.desktopHandoffState.status !== 'idle');
  const globalOverlay = settingsOpen || identityModalOpen;
  const leaving = settingsOpen && settingsOverlayMode === 'esc-confirm';
  const settingsSystemDrawerOpen =
    handheld && settingsOpen && settingsOverlayMode === 'system-preferences';
  const inset = useBottomOverlayInset('toast');
  const toasts = useAppStore((s) => s.toastNotifications);
  // Opening a drawer must not replay a notice from the previous action.
  const [earlier] = useState(() => inDrawer ? toasts : []);
  const notice = useAppStore((s) => s.roomConnectionNotice);
  const blocking = notice?.blocking;
  const dismissToast = useAppStore((s) => s.dismissToast);
  const viewportHudScale = useViewportHudScale(1920, 1080, 0.5, 2.0);
  const hudScale = hudScaleOverride ?? viewportHudScale;
  const closeLabel = t('web.common.close');

  const isSystemDrawerHost = inDrawer && drawerPanel === 'system';
  if (inDrawer) {
    if (isSystemDrawerHost) {
      if (identityModalOpen || blocking || desktopHandoffOpen || leaving) return null;
    } else if (screen !== 'arena' || globalOverlay || blocking) {
      return null;
    }
  }
  if (blocking && embeddedInStack) return null;
  if (toasts.length === 0 && blocking !== false) return null;
  if (hideInArena && screen === 'arena' && !forceArenaBanner) return null;

  // On mobile, SystemPreferencesPage mounts inside HandheldFrame whose 56px header already renders
  // <ToastStack inDrawer drawerPanel="system" />. Keep timers active here without overlapping the top bar.
  const delegatedToSettingsDrawer =
    !inDrawer &&
    !embeddedInStack &&
    !forceArenaBanner &&
    !aboveSettings &&
    settingsSystemDrawerOpen &&
    !identityModalOpen &&
    !desktopHandoffOpen &&
    !blocking;

  const Banner = inDrawer ? HeaderNotice : ArenaBanner;
  const hint = notice?.blocking === false && (
    <Banner kind="warning">
      <span data-room-connection-hint>
        {t(notice.reason === 'handover' ? 'web.recovery.handover' : 'web.recovery.fluctuation')}
      </span>
    </Banner>
  );

  const compact = handheld || inDrawer;
  // A deduplicated notice keeps its original array slot. Choose by creation time.
  let latest: ToastItem | undefined;
  if (compact && !hint && !leaving && !delegatedToSettingsDrawer) {
    for (const item of toasts) {
      if (!earlier.includes(item) && (!latest || item.createdAtMs >= latest.createdAtMs)) latest = item;
    }
  }
  const layout = inDrawer ? 'header' : embeddedInStack || forceArenaBanner || screen === 'arena' ? 'banner' : 'card';
  const rows = toasts.map(item => (
    <ToastRow key={item.id} item={item} onDismiss={dismissToast} closeLabel={closeLabel}
      layout={delegatedToSettingsDrawer || (compact && item !== latest) ? 'hidden' : layout} />
  ));
  if (inDrawer) return <>{hint}{rows}</>;
  if (delegatedToSettingsDrawer) return <>{rows}</>;

  if (embeddedInStack) {
    return (
      <div
        data-arena-toast-host
        data-under-gold-toast-host="true"
        className={`pointer-events-none flex flex-col items-center gap-1.5 ${className}`}
      >
        {hint}
        {rows}
      </div>
    );
  }

  if (forceArenaBanner || screen === 'arena') {
    const topPos = handheld
      ? aboveSettings || settingsSystemDrawerOpen
        ? 'calc(env(safe-area-inset-top, 0px) + 64px)'
        : 'calc(env(safe-area-inset-top, 0px) + 8px)'
      : aboveSettings
        ? 16
        : Math.round(204 * hudScale);
    return (
      <div
        data-arena-toast-host
        style={{ top: topPos }}
        className={`pointer-events-none fixed left-1/2 -translate-x-1/2 z-[130] flex flex-col items-center gap-1.5 ${className}`}
      >
        {hint}
        {rows}
      </div>
    );
  }

  return (
    <>
      {hint && (
        <div
          className={`pointer-events-none fixed left-1/2 -translate-x-1/2 z-[130] ${
            handheld && settingsSystemDrawerOpen
              ? 'top-[calc(env(safe-area-inset-top,0px)+64px)]'
              : 'top-14'
          }`}
        >
          {hint}
        </div>
      )}
      <div
        data-global-toast-host
        data-handheld-toast={handheld || undefined}
        className={`pointer-events-none fixed right-4 bottom-12 z-[130] flex max-w-[calc(100vw-2rem)] flex-col gap-2 items-end ${inset} ${className}`}
      >
        {rows}
      </div>
    </>
  );
}
