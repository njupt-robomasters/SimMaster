import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useI18n } from '@/i18n';
import { isHeavyId } from '@/sim/launcherSettings';
import { HandheldAmmo, HandheldRemote } from '@/ui/handheld/HandheldExchange';
import type {
  MatchRobotSnapshot,
  MatchSnapshot,
  PlayerActionKind,
  TeamSide,
} from '@/contracts';
import type { PendingDeliveryState, SupplyModalMode } from '../hudTypes';
import {
  computeSupplyAmountStepper,
  deriveSupplyModalsState,
} from './supplyModalState';
import { useAppStore } from '@/store';
import { keyCaption, supplyBindings, supplyHotkey, supplyShortcutBlocked } from './supplyHotkeys';
import { RemoteOrderCards, remoteOrder, type RemoteOrderKind } from './RemoteOrderCards';
import { RespawnCardModal, TacticalChamferModal } from './RespawnCardModal';

export interface SupplyExchangeModalsProps {
  handheld?: boolean;
  snapshot: MatchSnapshot;
  robot: MatchRobotSnapshot | undefined;
  viewerTeam: TeamSide;
  activeModal: SupplyModalMode;
  onModalChange?: (mode: SupplyModalMode) => void;
  pendingDelivery?: PendingDeliveryState | null;
  outOfCombatSeconds?: number;
  onPlayerAction?: (action: PlayerActionKind, amount?: number) => void;
}

const STEPPER_17MM_NEG = [-100, -50, -20, -10] as const;
const STEPPER_17MM_POS = [10, 20, 50, 100] as const;
const STEPPER_42MM_NEG = [-10, -5, -2, -1] as const;
const STEPPER_42MM_POS = [1, 2, 5, 10] as const;

/** O/I-key supply ammo modal, H-key 3-card remote exchange modal, and death/respawn card with official keybindings. */
export function SupplyExchangeModals({
  handheld = false,
  snapshot,
  robot,
  viewerTeam,
  activeModal,
  onModalChange,
  pendingDelivery,
  outOfCombatSeconds = 0,
  onPlayerAction,
}: SupplyExchangeModalsProps) {
  const { language, t } = useI18n();
  const bindings = supplyBindings(useAppStore((st) => st.keyBindings));
  const isHeavySeat = Boolean(robot && isHeavyId(robot.robotId));
  const [supplyAmount, setSupplyAmount] = useState(isHeavySeat ? 5 : 50);
  const [localQuote, setLocalQuote] = useState<{ amount: number; cost: number } | null>(null);
  const [remoteQuote, setRemoteQuote] = useState<{ kind: RemoteOrderKind; amount: number; cost: number } | null>(null);

  useEffect(() => {
    setSupplyAmount(isHeavySeat ? 5 : 50);
    setLocalQuote(null);
    setRemoteQuote(null);
  }, [activeModal, isHeavySeat, robot?.robotId, snapshot.resetSequence, snapshot.arenaId]);

  const derived = deriveSupplyModalsState({
    language,
    snapshot,
    robot,
    viewerTeam,
    activeModal,
    supplyAmount,
    pendingDelivery,
    outOfCombatSeconds,
  });

  // Reconfirm if another teammate spends the remaining quota or the price changes with match time.
  const supplyStep2 = Boolean(localQuote && !derived.localSupplyError &&
    localQuote.amount === derived.clampedSupplyAmount && localQuote.cost === derived.localSupplyCost);
  const currentOrder = remoteQuote && remoteOrder(derived, remoteQuote.kind);
  const remotePending = remoteQuote && currentOrder && !currentOrder.error &&
    currentOrder.amount === remoteQuote.amount && currentOrder.cost === remoteQuote.cost ? remoteQuote.kind : null;
  const requestLocal = () => {
    if (!derived.localSupplyError) setLocalQuote({ amount: derived.clampedSupplyAmount, cost: derived.localSupplyCost });
  };
  const requestRemote = (kind: RemoteOrderKind) => {
    const { amount, cost, error } = remoteOrder(derived, kind);
    if (!error) setRemoteQuote({ kind, amount, cost });
  };
  useEffect(() => {
    if (!supplyStep2) setLocalQuote(null);
    if (!remotePending) setRemoteQuote(null);
  }, [supplyStep2, remotePending]);

  const stepperNeg = derived.isHero ? STEPPER_42MM_NEG : STEPPER_17MM_NEG;
  const stepperPos = derived.isHero ? STEPPER_42MM_POS : STEPPER_17MM_POS;
  const supplyPanelTitle = t(derived.isHero ? 'web.supply.title42mm' : 'web.supply.title17mm');

  const adjustStepper = (deltaOrAction: number | 'max' | 'clear') => {
    setSupplyAmount((cur) =>
      computeSupplyAmountStepper(Math.min(cur, derived.maxPurchasable), deltaOrAction, derived.maxPurchasable, derived.supplyStep),
    );
    setLocalQuote(null);
  };

  const confirmLocalSupply = () => {
    if (!supplyStep2) return;
    // O/I always requests a local exchange, including at base, outpost and sniper RFID points.
    onPlayerAction?.('buy-ammo', derived.clampedSupplyAmount);
    setLocalQuote(null);
    onModalChange?.('none');
  };

  const confirmRemoteOrder = (order: RemoteOrderKind) => {
    const { action, amount, error } = remoteOrder(derived, order);
    if (error) return;
    onPlayerAction?.(action, amount);
    setRemoteQuote(null);
    onModalChange?.('none');
  };

  // Keep a stable listener across 25 Hz snapshot updates and read only the latest quote.
  const modalKeyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  modalKeyHandlerRef.current = (e: KeyboardEvent) => {
    const action = supplyHotkey(e, bindings, derived, supplyStep2 || Boolean(remotePending));
    if (!action || supplyShortcutBlocked()) return;
    e.preventDefault();
    if (e.repeat) return;
    switch (action) {
      case 'buy-respawn':
      case 'confirm-respawn':
        if (action === 'buy-respawn' ? !derived.canBuyImmediateRespawn : !derived.respawnReady) return;
        onPlayerAction?.(action);
        onModalChange?.('none');
        return;
      case 'close':
        onModalChange?.('none');
        return;
      case 'back':
        setLocalQuote(null);
        setRemoteQuote(null);
        return;
      case 'step':
        requestLocal();
        return;
      case 'confirm':
        if (derived.supplyModal === 'ammo') confirmLocalSupply();
        else if (remotePending) confirmRemoteOrder(remotePending);
        return;
      default:
        requestRemote(action);
    }
  };

  const isSpectatorViewer = viewerTeam === 'spectator';

  useEffect(() => {
    if (handheld || isSpectatorViewer || (derived.supplyModal === 'none' && !derived.showRespawnModal)) return;
    const onKeyDown = (e: KeyboardEvent) => modalKeyHandlerRef.current(e);
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handheld, isSpectatorViewer, derived.supplyModal, derived.showRespawnModal]);

  if (isSpectatorViewer) return null;
  if (handheld && derived.supplyModal === 'ammo') {
    return (
      <HandheldAmmo state={derived} remaining={robot?.ammoRemaining ?? 0} steps={stepperPos}
        confirming={supplyStep2} onAdjust={adjustStepper} onRequest={requestLocal}
        onConfirm={confirmLocalSupply} onCancel={() => setLocalQuote(null)} onClose={() => onModalChange?.('none')} />
    );
  }
  if (handheld && derived.supplyModal === 'hp') {
    return (
      <HandheldRemote state={derived} pending={remotePending} onSelect={requestRemote}
        onConfirm={confirmRemoteOrder} onCancel={() => setRemoteQuote(null)} onClose={() => onModalChange?.('none')} />
    );
  }

  return (
    <>
      {/* O/I-Key: Official 17mm / 42mm Supply Ammo Modal (no backdrop click-to-close) */}
      {derived.supplyModal === 'ammo' && (
        <div
          className="pointer-events-auto fixed inset-0 z-[45] flex items-center justify-center bg-[#050A12]/44 p-4 backdrop-blur-[2px]"
          data-supply-backdrop="ammo"
        >
          <TacticalChamferModal
            width={516}
            accentColor={derived.isHero ? '#F4A261' : '#3CC8E8'}
            borderColor="rgba(138, 168, 196, 0.44)"
            ariaLabel={supplyPanelTitle}
            dataAttr="supply-ammo"
          >
            <div className="flex flex-col gap-[12px]">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-[17px] font-bold text-[#F4F8FC]">
                  {supplyPanelTitle}
                </h2>
                <button
                  type="button"
                  onClick={() => onModalChange?.('none')}
                  data-supply-close-btn
                  data-modal-close
                  aria-label={t('web.common.close')}
                  className="inline-flex h-[26px] w-[26px] items-center justify-center rounded-[3px] border border-[#3B5068] bg-[#162231] text-[#C4D0DF] transition hover:border-[#6D8CAE] hover:bg-[#1E2E42] hover:text-white cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="h-px bg-[#324860]" />

              <div className="flex flex-col items-center gap-[5px]">
                <div className="flex items-center gap-[10px]">
                  <span className="h-px w-[42px] bg-[#465D78]" />
                  <span className="text-[12.2px] text-[#A2B8CE]">{t('web.supply.allowedAmmoRatioLabel')}</span>
                  <span className="h-px w-[42px] bg-[#465D78]" />
                </div>
                <div className="font-mono text-[26px] font-black leading-tight text-white">
                  {robot ? `${robot.ammoRemaining}/${derived.maxPurchasable}` : '0/0'}
                </div>
                {derived.localSupplyError && (
                  <div className="text-[12.5px] font-semibold text-[#FF6B6B]">
                    {derived.localSupplyError}
                  </div>
                )}
              </div>

              {/* 9-column stepper row (17mm ±10/20/50/100 or 42mm ±1/2/5/10) */}
              <div className="grid grid-cols-[auto_auto_auto_auto_1fr_auto_auto_auto_auto] items-center gap-[3px]">
                {stepperNeg.map((delta) => (
                  <button
                    key={delta}
                    type="button"
                    disabled={Boolean(derived.localSupplyError)}
                    onClick={() => adjustStepper(delta)}
                    className="h-[36px] rounded-[3px] border border-[#3B5068] bg-[#1B2636] px-2 font-mono text-[12px] font-bold text-[#DCE6F2] transition hover:border-sky-400/70 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {delta}
                  </button>
                ))}
                <div className="mx-[3px] flex h-[36px] min-w-[88px] items-center justify-center rounded-[3px] border border-[#4C86A8] bg-[#0C141F] px-2">
                  <span className="font-mono text-[17px] font-black text-[#7CE6FC]">
                    {derived.clampedSupplyAmount}
                  </span>
                </div>
                {stepperPos.map((delta) => (
                  <button
                    key={delta}
                    type="button"
                    disabled={Boolean(derived.localSupplyError)}
                    onClick={() => adjustStepper(delta)}
                    className="h-[36px] rounded-[3px] border border-[#3B5068] bg-[#1B2636] px-2 font-mono text-[12px] font-bold text-[#DCE6F2] transition hover:border-sky-400/70 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    +{delta}
                  </button>
                ))}
              </div>

              {!supplyStep2 ? (
                <div className="flex justify-center pt-1">
                  <button
                    type="button"
                    disabled={Boolean(derived.localSupplyError)}
                    onClick={requestLocal}
                    className="h-[34px] min-w-[120px] rounded-[4px] px-6 text-[13.5px] font-bold text-[#05141C] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                    style={{
                      background: 'linear-gradient(180deg, #27C5E8 0%, #0E96BA 100%)',
                    }}
                  >
                    {t('web.common.confirm')}
                  </button>
                </div>
              ) : (
                <div
                  className="flex flex-col items-center gap-2.5 rounded-[4px] border border-[#52C8E8] bg-[#142838]/60 px-4 py-3"
                  data-supply-step2
                >
                  <div className="text-center text-[13.5px] font-bold leading-relaxed text-[#F2F7FC]">
                    <div>{t('web.supply.confirmCostLine1', derived.localSupplyCost)}</div>
                    <div>{t('web.supply.confirmCostLine2')}</div>
                  </div>
                  <div className="flex items-center gap-3.5">
                    <button
                      type="button"
                      disabled={Boolean(derived.localSupplyError)}
                      onClick={confirmLocalSupply}
                      className="rounded-[3px] bg-[#36D97C] px-6 py-1.5 text-[13px] font-bold text-[#061410] hover:brightness-110 cursor-pointer"
                    >
                      {t('web.common.yes')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setLocalQuote(null)}
                      className="rounded-[3px] bg-[#D9424A] px-6 py-1.5 text-[13px] font-bold text-white hover:brightness-110 cursor-pointer"
                    >
                      {t('web.common.no')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </TacticalChamferModal>
        </div>
      )}

      {/* H-Key: Official 3-Card Remote Exchange Modal (no backdrop click-to-close) */}
      {derived.supplyModal === 'hp' && (
        <div
          className="pointer-events-auto fixed inset-0 z-[45] flex items-center justify-center bg-[#050A12]/50 p-4 backdrop-blur-[2px]"
          data-supply-backdrop="hp"
        >
          <TacticalChamferModal
            width={560}
            accentColor="#38C8E8"
            borderColor="rgba(138, 168, 196, 0.48)"
            ariaLabel={t('web.supply.remoteTitle')}
            dataAttr="remote-exchange"
          >
            <button
              type="button"
              onClick={() => onModalChange?.('none')}
              data-remote-exchange-close-btn
              data-modal-close
              aria-label={t('web.common.close')}
              className="absolute right-3 top-3 inline-flex h-[24px] w-[24px] items-center justify-center rounded-[3px] border border-[#3B5068] bg-[#162231] text-[#C4D0DF] transition hover:border-[#6D8CAE] hover:bg-[#1E2E42] hover:text-white cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>

            <div className="flex flex-col gap-[14px] pt-5">
              {!remotePending ? (
                <RemoteOrderCards state={derived} onSelect={requestRemote} />
              ) : (
                <div
                  className="flex flex-col items-center gap-3 rounded-[4px] border border-[#52C8E8] bg-[#162436]/65 px-4 py-3.5"
                  data-remote-step2
                >
                  <div className="text-center text-[14px] font-bold leading-relaxed text-[#F4F8FC]">
                    <div>{t('web.supply.remoteSpendGold', remoteOrder(derived, remotePending, t).cost)}</div>
                    <div>
                      {remotePending === 'hp'
                        ? t('web.supply.remoteForHp', derived.remoteHpPercent)
                        : remotePending === 'ammo17'
                          ? t('web.supply.remoteForAmmo17', derived.remoteAmmo17Amount)
                          : t('web.supply.remoteForAmmo42', derived.remoteAmmo42Amount)}
                    </div>
                  </div>
                  <div className="flex items-center gap-4">
                    <button
                      type="button"
                      disabled={Boolean(currentOrder?.error)}
                      onClick={() => confirmRemoteOrder(remotePending)}
                      className="rounded-[3px] bg-[#36D97C] px-6 py-1.5 text-[13.5px] font-bold text-[#061410] hover:brightness-110 cursor-pointer"
                    >
                      {t('web.common.confirm')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setRemoteQuote(null)}
                      className="rounded-[3px] bg-[#D9424A] px-6 py-1.5 text-[13.5px] font-bold text-white hover:brightness-110 cursor-pointer"
                    >
                      {t('web.common.cancel')}
                    </button>
                  </div>
                </div>
              )}

              <div className="flex justify-center pt-0.5">
                <button
                  type="button"
                  data-remote-exchange-hint-close
                  onClick={() => onModalChange?.('none')}
                  className="px-2 py-0.5 text-[12px] text-[#B4C6DA] transition hover:text-white cursor-pointer"
                >
                  {t('web.supply.remoteCloseHint', keyCaption(bindings.remote))}
                </button>
              </div>
            </div>
          </TacticalChamferModal>
        </div>
      )}

      {/* Respawn Card Modal */}
      {derived.showRespawnModal && (
        <RespawnCardModal
          handheld={handheld}
          key={`${snapshot.arenaId}-${snapshot.resetSequence}-${robot?.robotId}`}
          language={language}
          confirmKey={keyCaption(bindings.confirm)}
          buybackKey={keyCaption(bindings.buyback)}
          isPractice={derived.isPractice}
          paused={derived.isPaused}
          is7v7={derived.is7v7}
          timedRespawn={derived.timedRespawn}
          automaticRespawn={derived.automaticRespawn}
          respawnCost={derived.respawnCost}
          respawnRemaining={derived.respawnRemaining}
          respawnReady={derived.respawnReady}
          respawnPct={derived.respawnPct}
          canBuyImmediateRespawn={derived.canBuyImmediateRespawn}
          onPlayerAction={onPlayerAction}
          onModalChange={onModalChange}
        />
      )}
    </>
  );
}
