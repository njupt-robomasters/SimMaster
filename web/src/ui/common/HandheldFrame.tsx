import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { X, type LucideIcon } from 'lucide-react';
import { useI18n } from '@/i18n';
import { useLiveAutoAimFovPreview } from '@/ui/hud/reticle/useLiveAutoAimFovPreview';
import { ToastStack } from './ToastStack';
import { isTextEntryTarget } from './isTextEntryTarget';
import './handheldPanels.css';

export type HandheldPanel = 'room' | 'graphics' | 'robot';

interface HandheldFrameProps {
  panel: HandheldPanel | 'system' | 'player' | 'referee' | 'score' | 'supply' | 'exchange' | 'rune';
  icon: LucideIcon;
  title: string;
  actions?: ReactNode;
  children: ReactNode;
  onClose: () => void;
}

/** The arena owns visibility. The panel owns scroll, focus and the explicit return target. */
export function HandheldFrame({ panel, icon: Icon, title, actions, children, onClose }: HandheldFrameProps) {
  const { t } = useI18n();
  const root = useRef<HTMLDivElement>(null);
  const player = panel === 'player';
  const liveAutoAimFovPreview = useLiveAutoAimFovPreview();
  const fovPreviewActive = panel === 'robot' && liveAutoAimFovPreview !== null;

  useLayoutEffect(() => {
    const previous = document.activeElement;
    root.current?.focus({ preventScroll: true });
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const frame = root.current;
      if (!frame || event.defaultPrevented || event.repeat) return;
      if (document.querySelector('[data-identity-modal], [data-desktop-handoff-overlay]')) return;
      if (event.key === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey) {
        const controls = Array.from(frame.querySelectorAll<HTMLElement>(
          'button:enabled, select:enabled, input:enabled:not([type="hidden"]), a[href]',
        )).filter(control => window.getComputedStyle(control).display !== 'none');
        const current = controls.findIndex(control => control === document.activeElement);
        const next = event.shiftKey ? (current <= 0 ? controls.length - 1 : current - 1) : (current + 1) % controls.length;
        event.preventDefault();
        event.stopImmediatePropagation();
        controls[next]?.focus();
        return;
      }
      if (event.key !== 'Escape' && event.code !== 'Escape') return;
      if (isTextEntryTarget(event.target)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose();
    }
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  return (
    <div
      ref={root}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      tabIndex={-1}
      data-handheld-drawer={panel}
      data-player-settings-panel={player || undefined}
      data-fov-preview-active={fovPreviewActive ? 'true' : undefined}
      className="sm-handheld-panel fixed inset-0 z-[65] flex flex-col pointer-events-auto select-none outline-none"
      onPointerDown={event => event.stopPropagation()}
      onPointerUp={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
    >
      <header className="sm-handheld-header flex shrink-0 items-center gap-2">
        <Icon className="size-5 shrink-0 text-[#7CE6FC]" aria-hidden />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[16px] font-semibold">{title}</h2>
          <ToastStack inDrawer drawerPanel={panel} />
        </div>
        {actions}
        <button type="button" className="sm-handheld-action sm-handheld-close" onClick={onClose}
          data-handheld-close data-modal-close data-player-settings-close={player || undefined} aria-label={t('web.common.close')}>
          <X aria-hidden size={21} />
        </button>
      </header>
      <div className="sm-handheld-content flex min-h-0 flex-1 flex-col">{children}</div>
    </div>
  );
}
