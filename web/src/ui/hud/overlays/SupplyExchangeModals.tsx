import React, { useEffect, useRef, useState } from 'react';
import type {
  MatchRobotSnapshot,
  MatchSnapshot,
  PlayerActionKind,
  TeamSide,
} from '@/contracts';
import type { PendingDeliveryState, SupplyModalMode } from '../hudTypes';
import {
  computeSupplyStepper,
  REMOTE_AMMO_AMOUNT,
  REMOTE_AMMO_COST,
} from '../hudUtils';
import { deriveSupplyModalsState } from './supplyModalState';
import { RespawnCardModal, TacticalChamferModal } from './RespawnCardModal';

export interface SupplyExchangeModalsProps {
  snapshot: MatchSnapshot;
  robot: MatchRobotSnapshot | undefined;
  viewerTeam: TeamSide;
  activeModal: SupplyModalMode;
  onModalChange?: (mode: SupplyModalMode) => void;
  pendingDelivery?: PendingDeliveryState | null;
  teamAmmoQuotaTotal?: number;
  teamAmmoQuotaUsed?: number;
  outOfCombatSeconds?: number;
  onPlayerAction?: (action: PlayerActionKind, amount?: number) => void;
}

const STEPPER_NEG = [-100, -50, -20, -10] as const;
const STEPPER_POS = [10, 20, 50, 100] as const;

/** O-key supply ammo modal, H-key remote exchange modal, and death/respawn card with official keybindings. */
export function SupplyExchangeModals({
  snapshot,
  robot,
  viewerTeam,
  activeModal,
  onModalChange,
  pendingDelivery,
  teamAmmoQuotaTotal = 1000,
  teamAmmoQuotaUsed,
  outOfCombatSeconds = 0,
  onPlayerAction,
}: SupplyExchangeModalsProps) {
  const [supplyAmount, setSupplyAmount] = useState(50);
  const [supplyStep2, setSupplyStep2] = useState(false);
  const [remotePending, setRemotePending] = useState<'hp' | 'ammo' | null>(null);

  useEffect(() => {
    setSupplyStep2(false);
    setRemotePending(null);
  }, [activeModal]);

  const derived = deriveSupplyModalsState({
    snapshot,
    robot,
    viewerTeam,
    activeModal,
    supplyAmount,
    pendingDelivery,
    teamAmmoQuotaTotal,
    teamAmmoQuotaUsed,
    outOfCombatSeconds,
  });

  const adjustStepper = (deltaOrAction: number | 'max' | 'clear') => {
    setSupplyAmount((cur) => computeSupplyStepper(cur, deltaOrAction, derived.maxPurchasable));
    setSupplyStep2(false);
  };

  const confirmLocalSupply = () => {
    if (derived.localSupplyError) return;
    onPlayerAction?.(
      robot?.inSupplyZone || derived.isPractice ? 'buy-ammo' : 'remote-ammo',
      derived.clampedSupplyAmount,
    );
    setSupplyStep2(false);
    onModalChange?.('none');
  };

  const confirmRemoteOrder = (order: 'hp' | 'ammo') => {
    if (order === 'hp') {
      if (derived.remoteHpError) return;
      onPlayerAction?.('buy-hp', derived.remoteHpRestoreAmount);
    } else {
      if (derived.remoteAmmoError) return;
      onPlayerAction?.('remote-ammo', REMOTE_AMMO_AMOUNT);
    }
    setRemotePending(null);
    onModalChange?.('none');
  };

  // Official keyboard shortcuts:
  // - O-key Supply: Enter -> Step 2, Y/Enter -> Confirm, N -> Back, Esc -> Close
  // - H-key Remote: Ctrl+1 -> HP, Ctrl+2 -> 17mm/42mm Ammo, Y/Enter -> Confirm, N -> Back, Esc -> Close
  // - RespawnCard: Y -> Free Respawn, F1 -> Buy Respawn, N/Esc -> Dismiss (when manual modal)
  // Keep a stable listener across 25Hz matchSnapshot ticks so sibling listeners cannot
  // flush React effects and tear down this listener mid-dispatch (React 18 SyncLane race).
  const modalKeyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  modalKeyHandlerRef.current = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;

    if (e.code === 'Escape' && activeModal !== 'none') {
      e.preventDefault();
      onModalChange?.('none');
      return;
    }

    if (activeModal === 'ammo') {
      if (supplyStep2) {
        if (e.code === 'KeyY' || e.code === 'Enter') {
          e.preventDefault();
          confirmLocalSupply();
        } else if (e.code === 'KeyN') {
          e.preventDefault();
          setSupplyStep2(false);
        }
      } else if (e.code === 'Enter' && !derived.localSupplyError) {
        e.preventDefault();
        setSupplyStep2(true);
      }
      return;
    }

    if (activeModal === 'hp') {
      if (remotePending) {
        if (e.code === 'KeyY' || e.code === 'Enter') {
          e.preventDefault();
          confirmRemoteOrder(remotePending);
        } else if (e.code === 'KeyN') {
          e.preventDefault();
          setRemotePending(null);
        }
      } else if (e.ctrlKey && (e.code === 'Digit1' || e.code === 'Numpad1')) {
        e.preventDefault();
        if (!derived.remoteHpError) setRemotePending('hp');
      } else if (e.ctrlKey && (e.code === 'Digit2' || e.code === 'Numpad2')) {
        e.preventDefault();
        if (!derived.remoteAmmoError) setRemotePending('ammo');
      }
      return;
    }

    if (derived.showRespawnModal) {
      if (e.code === 'KeyY') {
        e.preventDefault();
        if (derived.isDeadOverlay && derived.respawnReady) {
          onPlayerAction?.('confirm-respawn');
          onModalChange?.('none');
        } else if (!derived.isDeadOverlay && derived.canBuyImmediateRespawn) {
          onPlayerAction?.('buy-respawn');
          onModalChange?.('none');
        }
      } else if (e.code === 'F1' && derived.canBuyImmediateRespawn) {
        e.preventDefault();
        onPlayerAction?.('buy-respawn');
        onModalChange?.('none');
      } else if (e.code === 'KeyN' && !derived.isDeadOverlay) {
        e.preventDefault();
        onModalChange?.('none');
      }
    }
  };

  useEffect(() => {
    if (activeModal === 'none' && !derived.showRespawnModal) return;
    const onKeyDown = (e: KeyboardEvent) => modalKeyHandlerRef.current(e);
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeModal, derived.showRespawnModal]);

  return (
    <>
      {/* O-Key: Supply Ammo Modal */}
      {activeModal === 'ammo' && (
        <div className="pointer-events-auto fixed inset-0 z-40 flex items-center justify-center bg-[#050A12]/44 p-4 backdrop-blur-[2px]">
          <TacticalChamferModal
            width={516}
            accentColor="#3CC8E8"
            borderColor="rgba(138, 168, 196, 0.44)"
            ariaLabel={`${derived.caliberLabel} 补给兑换`}
            dataAttr="supply-ammo"
          >
            <div className="flex flex-col gap-[12px]">
              <div className="flex items-center justify-between">
                <h2 className="text-[17px] font-bold text-[#F4F8FC]">
                  {derived.caliberLabel} 补给兑换
                </h2>
                <button
                  type="button"
                  onClick={() => onModalChange?.('none')}
                  className="px-2 py-1 text-[12px] text-[#C4D0DF] transition hover:text-white"
                >
                  O键关闭面板
                </button>
              </div>

              <div className="h-px bg-[#324860]" />

              <div className="flex flex-col items-center gap-[5px]">
                <div className="flex items-center gap-[10px]">
                  <span className="h-px w-[42px] bg-[#465D78]" />
                  <span className="text-[12.2px] text-[#A2B8CE]">允许发弹量 · 已有 / 可兑换</span>
                  <span className="h-px w-[42px] bg-[#465D78]" />
                </div>
                <div className="font-mono text-[26px] font-black leading-tight text-white">
                  {robot ? `${robot.ammoRemaining} / ${derived.maxPurchasable}` : '未登录机器人'}
                </div>
                <div
                  className="text-[12.5px] font-semibold"
                  style={{ color: derived.localSupplyError ? '#FFDA65' : '#7CE6FC' }}
                >
                  {derived.localSupplyError ?? '确认后立即发放允许发弹量'}
                </div>
              </div>

              {/* 9-column stepper row */}
              <div className="grid grid-cols-[auto_auto_auto_auto_1fr_auto_auto_auto_auto] items-center gap-[3px]">
                {STEPPER_NEG.map((delta) => (
                  <button
                    key={delta}
                    type="button"
                    onClick={() => adjustStepper(delta)}
                    className="h-[36px] rounded-[3px] border border-[#3B5068] bg-[#1B2636] px-2 font-mono text-[12px] font-bold text-[#DCE6F2] transition hover:border-sky-400/70 hover:text-white"
                  >
                    {delta}
                  </button>
                ))}
                <div className="mx-[3px] flex h-[36px] min-w-[88px] items-center justify-center rounded-[3px] border border-[#4C86A8] bg-[#0C141F] px-2">
                  <span className="font-mono text-[17px] font-black text-[#7CE6FC]">
                    {derived.clampedSupplyAmount} 发
                  </span>
                </div>
                {STEPPER_POS.map((delta) => (
                  <button
                    key={delta}
                    type="button"
                    onClick={() => adjustStepper(delta)}
                    className="h-[36px] rounded-[3px] border border-[#3B5068] bg-[#1B2636] px-2 font-mono text-[12px] font-bold text-[#DCE6F2] transition hover:border-sky-400/70 hover:text-white"
                  >
                    +{delta}
                  </button>
                ))}
              </div>

              {!supplyStep2 ? (
                <div className="flex items-center justify-between gap-3 pt-1">
                  <div className="flex flex-col">
                    <span className="text-[15px] font-bold leading-tight text-[#F6C84C]">
                      消耗 {derived.clampedSupplyAmount} 金币
                    </span>
                    <span className="mt-0.5 font-mono text-[10.8px] text-[#7E96B2]">
                      金币 {derived.teamGold} · 剩余配额 {derived.quota.remaining}/{derived.quota.total}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onModalChange?.('none')}
                      className="h-[34px] min-w-[84px] rounded-[3px] border border-[#3C5066] bg-[#152030] px-4 text-[13px] font-bold text-slate-200 transition hover:bg-slate-800 cursor-pointer"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={Boolean(derived.localSupplyError)}
                      onClick={() => setSupplyStep2(true)}
                      className="h-[34px] min-w-[108px] px-5 text-[13.5px] font-bold text-[#05141C] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                      style={{
                        background: 'linear-gradient(180deg, #27C5E8 0%, #0E96BA 100%)',
                        clipPath: 'polygon(0 0, calc(100% - 8px) 0, 100% 8px, 100% 100%, 8px 100%, 0 calc(100% - 8px))',
                      }}
                    >
                      确定
                    </button>
                  </div>
                </div>
              ) : (
                <div
                  className="flex flex-col items-center gap-2.5 rounded-[4px] border border-[#52C8E8] bg-[#142838]/60 px-4 py-3"
                  data-supply-step2
                >
                  <div className="text-center text-[13.5px] font-bold text-[#F2F7FC]">
                    此次兑换将消耗 {derived.clampedSupplyAmount} 金币，请确认是否兑换 {derived.clampedSupplyAmount} 发 {derived.caliberCompact} 弹丸？
                  </div>
                  <div className="flex items-center gap-3.5">
                    <button
                      type="button"
                      onClick={confirmLocalSupply}
                      className="rounded-[3px] bg-[#36D97C] px-6 py-1.5 text-[13px] font-bold text-[#061410] hover:brightness-110"
                    >
                      [Y] 是
                    </button>
                    <button
                      type="button"
                      onClick={() => setSupplyStep2(false)}
                      className="rounded-[3px] bg-[#D9424A] px-6 py-1.5 text-[13px] font-bold text-white hover:brightness-110"
                    >
                      [N] 否
                    </button>
                  </div>
                </div>
              )}
            </div>
          </TacticalChamferModal>
        </div>
      )}

      {/* H-Key: 2-Card Remote Exchange Modal */}
      {activeModal === 'hp' && (
        <div className="pointer-events-auto fixed inset-0 z-40 flex items-center justify-center bg-[#050A12]/50 p-4 backdrop-blur-[2px]">
          <TacticalChamferModal
            width={472}
            accentColor="#38C8E8"
            borderColor="rgba(138, 168, 196, 0.48)"
            ariaLabel="远程兑换"
            dataAttr="remote-exchange"
          >
            <div className="flex flex-col gap-[14px]">
              <div>
                <div className="flex items-center justify-between">
                  <h2 className="text-[17px] font-bold text-[#F4F8FC]">远程兑换</h2>
                  <button
                    type="button"
                    onClick={() => onModalChange?.('none')}
                    className="px-2 py-1 text-[12px] text-[#C4D0DF] transition hover:text-white"
                  >
                    H键关闭面板
                  </button>
                </div>
                <div
                  className="mt-0.5 text-[12.5px] font-semibold"
                  style={{ color: derived.remoteAmmoError && derived.remoteHpError ? '#FFCE65' : '#6AF09E' }}
                >
                  {derived.remoteCommonError ?? `脱战就绪 · 可远程兑换（队伍金币 ${derived.teamGold}）`}
                </div>
              </div>

              <div className="h-px bg-[#324860]" />

              {!remotePending ? (
                <div className="grid grid-cols-2 gap-3.5">
                  <button
                    type="button"
                    disabled={Boolean(derived.remoteHpError)}
                    onClick={() => setRemotePending('hp')}
                    className="flex flex-col items-center gap-[7px] rounded-[4px] border border-[#4C6D8A] bg-[#182230]/85 px-3.5 py-3.5 transition hover:border-emerald-400/70 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <span className="flex h-[42px] w-[42px] items-center justify-center rounded-full border border-[#36D97C]/65 bg-[#36D97C]/16 text-[24px] font-black text-[#66F09A]">
                      +
                    </span>
                    <span className="text-[14.5px] font-bold text-[#F0F6FC]">
                      60%血量 (+{derived.remoteHpRestoreAmount})
                    </span>
                    <span className="font-mono text-[12.5px] font-semibold text-[#F6C84C]">
                      {derived.remoteHpCost} 金币
                    </span>
                    <span className="rounded-[3px] border border-[#52789A] bg-[#121A26]/70 px-2.5 py-0.5 font-mono text-[11.2px] font-bold text-[#6AF09E]">
                      CTRL + 1
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={Boolean(derived.remoteAmmoError)}
                    onClick={() => setRemotePending('ammo')}
                    className="flex flex-col items-center gap-[7px] rounded-[4px] border border-[#4C6D8A] bg-[#182230]/85 px-3.5 py-3.5 transition hover:border-sky-400/70 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <span className="flex h-[42px] w-[42px] items-center justify-center rounded-full border border-[#38C8E8]/65 bg-[#38C8E8]/16 font-mono text-[16px] font-black text-[#7CE6FC]">
                      {derived.isHero ? '42' : '17'}
                    </span>
                    <span className="text-[14.5px] font-bold text-[#F0F6FC]">
                      {derived.caliberCompact}弹丸
                    </span>
                    <span className="font-mono text-[12.5px] font-semibold text-[#F6C84C]">
                      {REMOTE_AMMO_AMOUNT} 发 · {REMOTE_AMMO_COST} 金币
                    </span>
                    <span className="rounded-[3px] border border-[#52789A] bg-[#121A26]/70 px-2.5 py-0.5 font-mono text-[11.2px] font-bold text-[#6AF09E]">
                      CTRL + 2
                    </span>
                  </button>
                </div>
              ) : (
                <div
                  className="flex flex-col items-center gap-3 rounded-[4px] border border-[#52C8E8] bg-[#162436]/65 px-4 py-3.5"
                  data-remote-step2
                >
                  <div className="text-center text-[14px] font-bold text-[#F4F8FC]">
                    {remotePending === 'hp'
                      ? `是否消耗 ${derived.remoteHpCost} 金币，远程兑换 60% 血量回复？`
                      : `是否消耗 ${REMOTE_AMMO_COST} 金币，远程兑换 ${REMOTE_AMMO_AMOUNT} 发 ${derived.caliberCompact} 弹丸？`}
                  </div>
                  <div className="flex items-center gap-4">
                    <button
                      type="button"
                      onClick={() => confirmRemoteOrder(remotePending)}
                      className="rounded-[3px] bg-[#36D97C] px-6 py-1.5 text-[13.5px] font-bold text-[#061410] hover:brightness-110"
                    >
                      [Y] 确定
                    </button>
                    <button
                      type="button"
                      onClick={() => setRemotePending(null)}
                      className="rounded-[3px] bg-[#D9424A] px-6 py-1.5 text-[13.5px] font-bold text-white hover:brightness-110"
                    >
                      [N] 取消
                    </button>
                  </div>
                </div>
              )}

              <div className="text-center text-[11.8px] text-[#8DA5BF]">确认后 6 秒生效</div>
            </div>
          </TacticalChamferModal>
        </div>
      )}

      {/* Respawn Card Modal */}
      {derived.showRespawnModal && (
        <RespawnCardModal
          is7v7={derived.is7v7}
          isDeadOverlay={derived.isDeadOverlay}
          timedRespawn={derived.timedRespawn}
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
