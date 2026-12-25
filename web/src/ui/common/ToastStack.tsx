import React, { useEffect } from 'react';
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { useAppStore, type ToastItem, type ToastKind } from '@/store';
import { ChamferPanel, type ChamferAccent } from './ChamferPanel';

const ICON_BY_KIND: Record<ToastKind, React.ReactNode> = {
  info: <Info className="w-4 h-4 text-[#38BDF8] shrink-0" />,
  success: <CheckCircle2 className="w-4 h-4 text-[#2ECC71] shrink-0" />,
  warning: <AlertTriangle className="w-4 h-4 text-[#F4A261] shrink-0" />,
  error: <XCircle className="w-4 h-4 text-[#E63946] shrink-0" />,
};

const ACCENT_BY_KIND: Record<ToastKind, ChamferAccent> = {
  info: 'cyan',
  success: 'emerald',
  warning: 'amber',
  error: 'red',
};

const HEX_BY_KIND: Record<ToastKind, string> = {
  info: '#38B6FF',
  success: '#2ECC71',
  warning: '#F4A261',
  error: '#E63946',
};

function ToastRow({ item, onDismiss }: { item: ToastItem; onDismiss: (id: string) => void }) {
  useEffect(() => {
    if (item.durationMs <= 0) return;
    const timer = window.setTimeout(() => onDismiss(item.id), item.durationMs);
    return () => window.clearTimeout(timer);
  }, [item.id, item.durationMs, onDismiss]);

  return (
    <ChamferPanel
      role="alert"
      accent={ACCENT_BY_KIND[item.kind]}
      accentEdge="left"
      accentColor={HEX_BY_KIND[item.kind]}
      borderColor={`${HEX_BY_KIND[item.kind]}88`}
      surfaceColor="rgba(11, 18, 31, 0.94)"
      cutSize={8}
      className="pointer-events-auto max-w-sm shadow-xl"
      bodyClassName="flex items-start gap-2.5 px-3.5 py-2.5 text-xs text-[#F0F4F8]"
    >
      {ICON_BY_KIND[item.kind]}
      <span className="flex-1 leading-relaxed break-words">{item.message}</span>
      <button
        type="button"
        onClick={() => onDismiss(item.id)}
        className="text-[#9BB0C9] hover:text-white transition-colors cursor-pointer"
        aria-label="Close"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </ChamferPanel>
  );
}

export function ToastStack({ className = '' }: { className?: string }) {
  const toasts = useAppStore((s) => s.toastNotifications);
  const dismissToast = useAppStore((s) => s.dismissToast);

  if (toasts.length === 0) return null;

  return (
    <div
      className={`pointer-events-none fixed bottom-12 right-4 z-[90] flex flex-col gap-2 items-end ${className}`}
    >
      {toasts.map((item) => (
        <ToastRow key={item.id} item={item} onDismiss={dismissToast} />
      ))}
    </div>
  );
}
