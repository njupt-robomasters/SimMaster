import { Boxes, HeartPulse } from 'lucide-react';
import { useI18n } from '@/i18n';
import { HandheldFrame } from '@/ui/common/HandheldFrame';
import { remoteOrder, type RemoteOrderKind } from '@/ui/hud/overlays/RemoteOrderCards';
import type { DerivedSupplyModalsState } from '@/ui/hud/overlays/supplyModalState';

interface ConfirmProps {
  onCancel: () => void;
  onConfirm: () => void;
}

function ConfirmButtons({ onCancel, onConfirm, requestOnRight }: ConfirmProps & { requestOnRight: boolean }) {
  const en = useI18n().language === 'en-US';
  return (
    <div className={`flex gap-3 ${requestOnRight ? 'flex-row-reverse' : ''}`}>
      <button type="button" className="hh-secondary" data-handheld-cancel onClick={onCancel}>{en ? 'Cancel' : '取消'}</button>
      <button type="button" className="hh-primary" data-handheld-confirm="supply" onClick={onConfirm}>
        {en ? 'Confirm purchase' : '确认兑换'}
      </button>
    </div>
  );
}

interface AmmoProps extends ConfirmProps {
  state: DerivedSupplyModalsState;
  remaining: number;
  steps: readonly number[];
  confirming: boolean;
  onAdjust: (delta: number | 'max' | 'clear') => void;
  onRequest: () => void;
  onClose: () => void;
}

export function HandheldAmmo({
  state, remaining, steps, confirming, onAdjust, onRequest, onCancel, onConfirm, onClose,
}: AmmoProps) {
  const en = useI18n().language === 'en-US';
  const { isHero, maxPurchasable, clampedSupplyAmount: amount, localSupplyCost, localSupplyError } = state;
  const title = `${isHero ? 42 : 17} mm ${en ? 'ammunition' : '弹药补给'}`;
  const error = localSupplyError || (maxPurchasable <= 0 ? en ? 'Not enough gold' : '金币不足' : null);
  const cost = `${localSupplyCost} ${en ? 'gold' : '金币'}`;
  return (
    <HandheldFrame panel="supply" icon={Boxes} title={title} onClose={onClose}>
      <div className="sm-handheld-scroll flex flex-col" data-hud-modal="supply-ammo">
        <div className="hh-surface space-y-3">
          <div className="flex items-center justify-between gap-3 text-sm text-[#b8cedf]">
            <span>{en ? 'Remaining' : '剩余弹量'} <b className="text-white">{remaining}</b></span>
            <span>{en ? 'Available' : '可兑换'} <b className="text-white">{maxPurchasable}</b></span>
          </div>
          <div className="flex min-h-14 items-center justify-center gap-5 rounded-lg bg-[#081727]">
            <strong className="font-mono text-2xl text-[#9aeaff]">{amount} <small>{en ? 'rds' : '发'}</small></strong>
            <span className="text-sm font-bold text-[#f8ce76]">{cost}</span>
          </div>
          {error && <p role="status" className="text-center text-[#ffb777]">{error}</p>}
          {confirming ? (
            <div data-supply-step2><ConfirmButtons requestOnRight onCancel={onCancel} onConfirm={onConfirm} /></div>
          ) : (
            <>
              <div className="grid grid-cols-4 gap-2">
                {[-1, 1].flatMap(sign => steps.map(step => {
                  const delta = sign * step;
                  return (
                    <button key={delta} type="button" className="hh-secondary font-mono" data-ammo-step={delta}
                      disabled={!!error || (sign < 0 ? amount <= 0 : amount >= maxPurchasable)}
                      onClick={() => onAdjust(delta)}>
                      {sign > 0 && '+'}{delta}
                    </button>
                  );
                }))}
              </div>
              <div className="flex gap-2">
                <button type="button" className="hh-secondary" onClick={() => onAdjust('clear')} disabled={!!error || amount <= 0}>
                  {en ? 'Clear' : '清零'}
                </button>
                <button type="button" className="hh-secondary" onClick={() => onAdjust('max')} disabled={!!error || amount >= maxPurchasable}>
                  {en ? 'Max' : '最大'}
                </button>
                <button type="button" data-handheld-quote className="hh-primary" disabled={!!error || amount <= 0} onClick={onRequest}>
                  {en ? 'Review' : '兑换'}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </HandheldFrame>
  );
}

interface RemoteProps {
  state: DerivedSupplyModalsState;
  pending: RemoteOrderKind | null;
  onSelect: (kind: RemoteOrderKind) => void;
  onCancel: () => void;
  onConfirm: (kind: RemoteOrderKind) => void;
  onClose: () => void;
}

export function HandheldRemote({ state, pending, onSelect, onCancel, onConfirm, onClose }: RemoteProps) {
  const en = useI18n().language === 'en-US';
  const available: RemoteOrderKind[] = ['hp', state.isHero ? 'ammo42' : 'ammo17'];
  function details(kind: RemoteOrderKind) {
    const { amount, cost, error } = remoteOrder(state, kind);
    const hp = kind === 'hp';
    const label = hp ? `${state.remoteHpPercent}% HP` : `${kind === 'ammo17' ? 17 : 42} mm`;
    return (
      <>
        <span className="flex items-center justify-center gap-2 text-sm font-semibold text-[#d8e9f7]">
          {hp ? <HeartPulse size={20} aria-hidden /> : <Boxes size={20} aria-hidden />}{label}
        </span>
        <strong className="font-mono text-xl text-[#9aeaff]">+{amount} {hp ? 'HP' : en ? 'rds' : '发'}</strong>
        <span className="text-sm font-bold text-[#f8ce76]">{cost} {en ? 'gold' : '金币'}</span>
        {error && <span className="text-[#ffb777]">{error}</span>}
      </>
    );
  }
  return (
    <HandheldFrame panel="exchange" icon={HeartPulse} title={en ? 'Remote resupply' : '远程回血与补给'} onClose={onClose}>
      <div className="sm-handheld-scroll flex flex-col" data-hud-modal="remote-exchange">
        {pending ? (
          <div className="hh-surface" data-remote-confirm={pending}>
            <div className="mb-4 flex flex-col items-center gap-1.5">{details(pending)}</div>
            <ConfirmButtons requestOnRight={pending !== 'hp'} onCancel={onCancel} onConfirm={() => onConfirm(pending)} />
          </div>
        ) : (
          <div className="m-auto grid w-full max-w-[604px] grid-cols-2 gap-3">
            {available.map(kind => (
              <button type="button" key={kind} className="flex flex-col items-center gap-2 rounded-xl border border-[#36516e] bg-[#13263a] p-5 disabled:border-[#343f49] disabled:bg-[#101b29]"
                data-remote-card={kind} disabled={!!remoteOrder(state, kind).error} onClick={() => onSelect(kind)}>
                {details(kind)}
              </button>
            ))}
          </div>
        )}
      </div>
    </HandheldFrame>
  );
}
