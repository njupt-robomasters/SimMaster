import { createLanguageTranslator, useI18n, type I18nContextValue } from '@/i18n';
import type { DerivedSupplyModalsState } from './supplyModalState';

const kinds = ['hp', 'ammo17', 'ammo42'] as const;
export type RemoteOrderKind = typeof kinds[number];

export function remoteShortcut(code: string): RemoteOrderKind | undefined {
  return kinds.find((_, i) => code === 'Digit' + (i + 1) || code === 'Numpad' + (i + 1));
}

/** Both the card and the confirmation read the latest quote from the live match. */
export function remoteOrder(
  state: DerivedSupplyModalsState,
  kind: RemoteOrderKind,
  t: I18nContextValue['t'] = createLanguageTranslator(),
) {
  switch (kind) {
    case 'hp':
      return { action: 'buy-hp', amount: state.remoteHpRestoreAmount, cost: state.remoteHpCost,
        error: state.remoteHpError, label: t('web.supply.cardHp', state.remoteHpPercent) } as const;
    case 'ammo17':
      return { action: 'remote-ammo', amount: state.remoteAmmo17Amount, cost: state.remoteAmmo17Cost,
        error: state.remoteAmmo17Error, label: t('web.supply.cardAmmo17') } as const;
    case 'ammo42':
      return { action: 'remote-ammo', amount: state.remoteAmmo42Amount, cost: state.remoteAmmo42Cost,
        error: state.remoteAmmo42Error, label: t('web.supply.cardAmmo42') } as const;
  }
}

function OrderIcon({ kind }: { kind: RemoteOrderKind }) {
  if (kind === 'hp') return (
    <span className="flex h-[42px] w-[42px] items-center justify-center rounded-full border border-[#DCE6F2]/50 bg-[#EBF5FF]/12">
      <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 2.5 C12 2.5 5.5 9.8 5.5 14.5 A6.5 6.5 0 0 0 18.5 14.5 C18.5 9.8 12 2.5 12 2.5 Z" fill="#F2F7FC" />
        <path d="M12 10.6 V17.4 M8.6 14 H15.4" stroke="#14202E" strokeWidth="2.3" strokeLinecap="round" />
      </svg>
    </span>
  );
  const style = kind === 'ammo17'
    ? 'border-[#45D795]/75 bg-[#45D795]/16 font-mono text-[16px] font-black text-[#6BF0AA]'
    : 'border-[#F4A261]/80 bg-[#F4A261]/18 font-mono text-[16px] font-black text-[#FFC07A]';
  return (
    <span className={`flex h-[42px] w-[42px] items-center justify-center rounded-full border-2 ${style}`}>
      {kind === 'ammo17' ? '17' : '42'}
    </span>
  );
}

interface RemoteOrderCardsProps {
  state: DerivedSupplyModalsState;
  onSelect: (order: RemoteOrderKind) => void;
}

export function RemoteOrderCards({ state, onSelect }: RemoteOrderCardsProps) {
  const { t } = useI18n();
  return (
    <div className="grid grid-cols-3 gap-3">
      {kinds.map((kind, index) => {
        const { error, label } = remoteOrder(state, kind, t);
        const hover = kind === 'ammo42' ? 'hover:border-amber-400/70' : 'hover:border-emerald-400/70';
        const badge = error
          ? 'border-[#3E4B5B] bg-[#121820]/60 text-[#7A8899]'
          : 'border-[#52789A] bg-[#121A26]/70 text-[#6AF09E]';
        return (
          <button
            key={kind}
            type="button"
            data-remote-card={kind}
            disabled={Boolean(error)}
            title={error ?? undefined}
            onClick={() => onSelect(kind)}
            className={`flex flex-col items-center gap-[9px] rounded-[4px] border border-[#4C6D8A] bg-[#182230]/85 px-3 py-4 transition ${hover} disabled:cursor-not-allowed disabled:opacity-38 cursor-pointer`}
          >
            <OrderIcon kind={kind} />
            <span className="text-[14px] font-bold text-[#F0F6FC]">{label}</span>
            <span className={`rounded-[3px] border px-2.5 py-0.5 font-mono text-[11.2px] font-bold ${badge}`}>
              {`CTRL + ${index + 1}`}
            </span>
          </button>
        );
      })}
    </div>
  );
}
