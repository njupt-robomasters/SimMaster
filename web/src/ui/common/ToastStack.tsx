import React, { useEffect } from 'react';
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { useAppStore, type ToastItem, type ToastKind } from '@/store';

const ICON_BY_KIND: Record<ToastKind, React.ReactNode> = {
  info: <Info className="w-4 h-4 text-sky-400 shrink-0" />,
  success: <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />,
  warning: <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />,
  error: <XCircle className="w-4 h-4 text-red-400 shrink-0" />,
};

const BORDER_BY_KIND: Record<ToastKind, string> = {
  info: 'border-sky-400/40 bg-[#0b1624]/92',
  success: 'border-emerald-400/40 bg-[#091c17]/92',
  warning: 'border-amber-400/45 bg-[#1f1708]/92',
  error: 'border-red-400/45 bg-[#200d10]/92',
};

function ToastRow({ item, onDismiss }: { item: ToastItem; onDismiss: (id: string) => void }) {
  useEffect(() => {
    if (item.durationMs <= 0) return;
    const timer = window.setTimeout(() => onDismiss(item.id), item.durationMs);
    return () => window.clearTimeout(timer);
  }, [item.id, item.durationMs, onDismiss]);

  return (
    <div
      role="alert"
      className={`pointer-events-auto flex items-start gap-2.5 px-3.5 py-2.5 rounded border shadow-xl backdrop-blur-md text-xs text-slate-100 max-w-sm ${BORDER_BY_KIND[item.kind]}`}
    >
      {ICON_BY_KIND[item.kind]}
      <span className="flex-1 leading-relaxed break-words">{item.message}</span>
      <button
        type="button"
        onClick={() => onDismiss(item.id)}
        className="text-slate-400 hover:text-slate-100 transition-colors cursor-pointer"
        aria-label="Close"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}

export function ToastStack({ className = '' }: { className?: string }) {
  const toasts = useAppStore((s) => s.toastNotifications);
  const dismissToast = useAppStore((s) => s.dismissToast);

  if (toasts.length === 0) return null;

  return (
    <div
      className={`pointer-events-none fixed bottom-4 right-4 z-[90] flex flex-col gap-2 items-end ${className}`}
    >
      {toasts.map((item) => (
        <ToastRow key={item.id} item={item} onDismiss={dismissToast} />
      ))}
    </div>
  );
}
