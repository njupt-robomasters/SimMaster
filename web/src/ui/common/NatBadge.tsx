import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { isNatType, type NatType } from '@/contracts/NatTypes';
import { useI18n } from '@/i18n';
import { computeAnchoredPos } from './DesktopClientHoverTip';

export const NAT_STYLES = {
  NAT1: { color: '#69DBC2', hint: 'web.nat.open' },
  NAT2: { color: '#69DBC2', hint: 'web.nat.restricted' },
  NAT3: { color: '#80C7E8', hint: 'web.nat.portRestricted' },
  'NAT1-3': { color: '#80C7E8', hint: 'web.nat.cone' },
  NAT4: { color: '#E5AB77', hint: 'web.nat.symmetric' },
  unknown: { color: '#9EB5CE', hint: 'web.nat.unknown' },
} satisfies Record<NatType, { color: string; hint: string }>;

export function NatBadge({ type: value, peerId }: { type?: NatType; peerId: string }) {
  const { t } = useI18n();
  const type = isNatType(value) ? value : 'unknown';
  const { color, hint } = NAT_STYLES[type];
  const anchor = useRef<HTMLSpanElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const tipId = useId();
  const [open, setOpen] = useState(false);
  const description = t(hint);

  useLayoutEffect(() => {
    if (!open || !anchor.current || !tip.current) return;
    const box = tip.current;
    const rect = anchor.current.getBoundingClientRect();
    const pos = computeAnchoredPos(rect, 'top', box.offsetWidth, box.offsetHeight);
    box.style.top = pos.top + 'px';
    box.style.left = pos.left + 'px';
    const hide = () => setOpen(false);
    window.addEventListener('resize', hide);
    window.addEventListener('scroll', hide, true);
    return () => {
      window.removeEventListener('resize', hide);
      window.removeEventListener('scroll', hide, true);
    };
  }, [open, description]);

  return (
    <span
      ref={anchor}
      data-member-nat={peerId}
      data-nat-type={type}
      aria-describedby={open ? tipId : undefined}
      tabIndex={0}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
      className="shrink-0 cursor-help whitespace-nowrap font-mono text-[10px] font-semibold rounded-[3px] px-1 py-[1px]"
      style={{ color, backgroundColor: color + '14', border: '1px solid ' + color + '4D' }}
    >
      {type === 'unknown' ? 'NAT?' : type}
      {open && createPortal(
        <span
          role="tooltip"
          id={tipId}
          ref={tip}
          className="pointer-events-none fixed z-[90] w-[234px] max-w-[calc(100vw-20px)] rounded-[4px] border border-[#355275] bg-[#091524] px-2.5 py-2 text-[11px] leading-relaxed text-[#D2E2F2] shadow-lg"
        >
          {description}
        </span>,
        document.body,
      )}
    </span>
  );
}
