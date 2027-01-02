import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy } from 'lucide-react';
import { isLandscapeFallback, landscapeRect } from '@/app/PhoneViewport';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { copyRoomText } from '@/ui/arena/room/roomClipboard';
import { formatMemberDisplayUid } from '@/ui/arena/room/roomMemberHelpers';

interface PlayerNameProps {
  uid?: string;
  children: ReactNode;
  className?: string;
  onCopy?: (uid: string, formatted: string) => void;
  copied?: boolean;
  embedded?: boolean;
}

export function PlayerNameUidPopover({ uid = '', children, className, onCopy, copied, embedded }: PlayerNameProps) {
  const { language } = useI18n();
  const english = language === 'en-US';
  const formatted = formatMemberDisplayUid({ uid });
  const anchor = useRef<HTMLSpanElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [openUid, setOpenUid] = useState('');
  const [didCopy, setDidCopy] = useState(false);
  const open = !!formatted && openUid === uid;
  const timer = useRef<number | undefined>(undefined);
  const cancelClose = () => window.clearTimeout(timer.current);
  const show = () => { cancelClose(); setOpenUid(uid); };
  const close = () => { cancelClose(); setOpenUid(''); };
  const scheduleClose = () => {
    cancelClose();
    timer.current = window.setTimeout(close, 250);
  };
  const inside = (target: EventTarget | null) => target instanceof Node &&
    (anchor.current?.contains(target) || popup.current?.contains(target));

  useLayoutEffect(() => {
    if (!open) return;
    setDidCopy(false);
    const position = () => {
      if (!anchor.current || !popup.current) return;
      const rect = landscapeRect(anchor.current.getBoundingClientRect());
      const width = isLandscapeFallback() ? window.innerHeight : window.innerWidth;
      const el = popup.current;
      el.style.left = Math.max(6, Math.min(rect.left, width - el.offsetWidth - 6)) + 'px';
      const above = rect.top >= el.offsetHeight;
      el.style.top = (above ? rect.top : rect.bottom) + 'px';
      el.style.transform = above ? 'translateY(-100%)' : '';
    };
    const outside = (event: PointerEvent) => { if (!inside(event.target)) close(); };
    position();
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    document.addEventListener('pointerdown', outside, true);
    return () => {
      cancelClose();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      document.removeEventListener('pointerdown', outside, true);
    };
  }, [open, uid]);

  async function copy() {
    if (onCopy) return onCopy(uid, formatted);
    try {
      await copyRoomText(formatted);
      setDidCopy(true);
    } catch {
      useAppStore.getState().pushToast('error', english ? 'Clipboard unavailable' : '无法访问剪贴板');
    }
  }

  const done = copied ?? didCopy;
  const target = isLandscapeFallback() ? document.getElementById('root') : null;
  return (
    <span ref={anchor} data-member-name={uid || undefined} className={className}
      tabIndex={formatted && !embedded ? 0 : undefined}
      onMouseEnter={show} onMouseLeave={event => { if (!inside(event.relatedTarget)) scheduleClose(); }}
      onFocus={show} onBlur={event => { if (!inside(event.relatedTarget)) scheduleClose(); }}
      onClick={show} onKeyDown={event => { if (event.key === 'Escape') close(); }}>
      {children}
      {open && createPortal(
        <div ref={popup} data-member-uid-popover={uid} data-uid-popover-floating="true"
          className="pointer-events-auto z-[200] py-1" style={{ position: 'fixed' }}
          onMouseEnter={cancelClose} onMouseLeave={scheduleClose}
          onClick={event => event.stopPropagation()}>
          <button type="button" data-copy-member-uid={uid} onClick={() => void copy()}
            className="flex items-center gap-2 whitespace-nowrap rounded border border-[#00B4D8]/75 bg-[#091524] px-2.5 py-1.5 text-[11px] text-[#7CE6FC] shadow-lg hover:border-white">
            UID <span data-member-uid-value={uid} className="font-mono leading-none text-[#7CE6FC] select-all">{formatted}</span>
            {done ? <Check size={13} /> : <Copy size={13} />}
            {done ? (english ? 'Copied' : '已复制') : (english ? 'Copy' : '复制')}
          </button>
        </div>, target ?? document.body,
      )}
    </span>
  );
}
