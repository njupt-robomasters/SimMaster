import { createLanguageTranslator, useI18n, type SupportedLanguage } from '@/i18n';
import type { PendingDeliveryItem, PendingDeliveryState } from '../hudTypes';

export interface DeliveryCountdownBannerProps {
  delivery: PendingDeliveryState;
  compact?: boolean;
  language?: SupportedLanguage;
  /** Legacy prop alias kept for callers/tests passing compactLanguage directly. */
  compactLanguage?: SupportedLanguage;
  hudScale: number;
  /** When true, renders inline as a normal flex child inside ArenaHudRoot's unified under-gold stack. */
  embeddedInStack?: boolean;
}

/** Remote exchange 6-second delivery countdown banner. */
export function DeliveryCountdownBanner({
  delivery,
  compact,
  language,
  compactLanguage,
  hudScale,
  embeddedInStack = false,
}: DeliveryCountdownBannerProps) {
  const { language: ctxLanguage } = useI18n();
  const isCompact = compact ?? Boolean(compactLanguage);
  const resolvedLang = language ?? compactLanguage ?? ctxLanguage;
  const card = (
    <>
      <DeliveryOrder delivery={delivery} compact={isCompact} language={resolvedLang} />
      {delivery.concurrent && (
        <DeliveryOrder delivery={delivery.concurrent} compact={isCompact} language={resolvedLang} />
      )}
    </>
  );
  const placement = embeddedInStack ? undefined : {
    top: Math.round(244 * hudScale),
    transform: `translateX(-50%) scale(${hudScale})`,
    transformOrigin: 'top center',
  };
  return (
    <div
      className={`pointer-events-none flex flex-col gap-1${embeddedInStack ? '' : ' fixed left-1/2 z-30'}`}
      style={placement}
      role="status"
      data-remote-delivery-banner
    >
      {card}
    </div>
  );
}

function DeliveryOrder({
  delivery,
  compact,
  language,
}: {
  delivery: PendingDeliveryItem;
  compact: boolean;
  language: SupportedLanguage;
}) {
  const t = createLanguageTranslator(language);
  const total = Math.max(0.1, delivery.totalSeconds);
  const rem = Math.max(0, delivery.remainingSeconds);
  const pct = Math.max(0, Math.min(100, (rem / total) * 100));
  const isHp = delivery.kind === 'hp';
  const label = compact
    ? (isHp ? `+${delivery.amount} HP` : t('web.delivery.compactAmmo', delivery.amount))
    : isHp
      ? t('web.delivery.hpCountdown', delivery.amount)
      : t('web.delivery.ammoCountdown', delivery.amount);

  return (
    <div
      className="flex min-w-[290px] flex-col gap-[5px] px-4 py-2 shadow-xl"
      style={{
        background: 'rgba(10, 24, 34, 0.94)',
        border: '1px solid rgba(56, 182, 255, 0.67)',
        borderLeft: '3px solid #38B6FF',
        clipPath: 'polygon(8px 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%, 0 8px)',
      }}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <span className="h-2 w-2 rounded-full bg-[#38B6FF]" />
          <span className="text-[12.8px] font-semibold text-[#EBF5FF]">
            {label}
          </span>
        </div>
        <span className="font-mono text-[14.5px] font-black text-[#7CE0FF]">
          {Math.ceil(rem)}s
        </span>
      </div>
      <div className="h-[4px] w-full overflow-hidden rounded-full bg-[#243846]">
        <div
          className="h-full bg-[#38B6FF] transition-[width] duration-100"
          style={{ width: `${pct.toFixed(1)}%` }}
        />
      </div>
    </div>
  );
}
