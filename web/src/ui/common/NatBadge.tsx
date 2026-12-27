import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { isNatType, type NatSummary, type NatType } from '@/contracts/NatTypes';
import { useI18n } from '@/i18n';
import { computeAnchoredPos } from './DesktopClientHoverTip';

export const NAT_STYLES = {
  cone: { color: '#69DBC2', label: 'web.nat.coneLabel', hint: 'web.nat.cone' },
  symmetric: { color: '#F4DB75', label: 'web.nat.symmetricLabel', hint: 'web.nat.symmetric' },
  unknown: { color: '#9EB5CE', label: 'web.nat.inconclusive', hint: 'web.nat.unknown' },
} satisfies Record<NatType, { color: string; label: string; hint: string }>;

const NAT_CLASSES = ['cone', 'symmetric'] as const;

export function NatCounts({ summary, ...props }: { summary?: NatSummary } & React.HTMLAttributes<HTMLSpanElement>) {
  const { t } = useI18n();
  if (!summary) return null;
  const types = NAT_CLASSES.filter((type) => (summary[type] ?? 0) > 0);
  if (types.length === 0) return null;
  return (
    <span data-nat-summary {...props}>
      {types.map((type, index) => (
        <React.Fragment key={type}>
          {index > 0 && ' · '}
          <span style={{ color: NAT_STYLES[type].color }}>
            {t(type === 'cone' ? 'web.nat.coneCount' : 'web.nat.symmetricCount', summary[type])}
          </span>
        </React.Fragment>
      ))}
    </span>
  );
}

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
      {t(NAT_STYLES[type].label)}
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
