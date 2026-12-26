import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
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

const STEPPER_17MM_NEG = [-100, -50, -20, -10] as const;
const STEPPER_17MM_POS = [10, 20, 50, 100] as const;
const STEPPER_42MM_NEG = [-10, -5, -2, -1] as const;
const STEPPER_42MM_POS = [1, 2, 5, 10] as const;

type RemoteOrderKind = 'hp' | 'ammo17' | 'ammo42';

/** O/I-key supply ammo modal, H-key 3-card remote exchange modal, and death/respawn card with official keybindings. */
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
  const isHeavySeat = Boolean(robot && robot.robotId % 100 === 1);
  const [supplyAmount, setSupplyAmount] = useState(isHeavySeat ? 5 : 50);
  const [supplyStep2, setSupplyStep2] = useState(false);
  const [remotePending, setRemotePending] = useState<RemoteOrderKind | null>(null);

  useEffect(() => {
    setSupplyAmount(isHeavySeat ? 5 : 50);
    setSupplyStep2(false);
    setRemotePending(null);
  }, [activeModal, isHeavySeat]);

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

  const stepperNeg = derived.isHero ? STEPPER_42MM_NEG : STEPPER_17MM_NEG;
  const stepperPos = derived.isHero ? STEPPER_42MM_POS : STEPPER_17MM_POS;
  const supplyPanelTitle = derived.isHero ? '42mm弹丸补给面板' : '17mm弹丸补给面板';
  const supplyCloseHint = derived.isHero ? 'I键关闭面板' : 'O键关闭面板';

  const adjustStepper = (deltaOrAction: number | 'max' | 'clear') => {
    setSupplyAmount((cur) =>
      computeSupplyAmountStepper(cur, deltaOrAction, derived.maxPurchasable, derived.supplyStep),
    );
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

  const confirmRemoteOrder = (order: RemoteOrderKind) => {
    if (order === 'hp') {
      if (derived.remoteHpError) return;
      onPlayerAction?.('buy-hp', derived.remoteHpRestoreAmount);
    } else if (order === 'ammo17') {
      if (derived.remoteAmmo17Error) return;
      onPlayerAction?.('remote-ammo', derived.remoteAmmo17Amount);
    } else {
      if (derived.remoteAmmo42Error) return;
      onPlayerAction?.('remote-ammo', derived.remoteAmmo42Amount);
    }
    setRemotePending(null);
    onModalChange?.('none');
  };

  // Official keyboard shortcuts:
  // - O/I-key Supply: Enter -> Step 2, Y/Enter -> Confirm, N -> Back, O/I/Esc -> Close
  // - H-key Remote: Ctrl+1 -> HP, Ctrl+2 -> 17mm (100), Ctrl+3 -> 42mm (10), Y/Enter -> Confirm, N -> Back, H/Esc -> Close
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
      if (
        !e.repeat &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.metaKey &&
        (e.code === 'KeyO' || (derived.isHero && e.code === 'KeyI'))
      ) {
        e.preventDefault();
        onModalChange?.('none');
        return;
      }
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
      if (!e.repeat && !e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyH') {
        e.preventDefault();
        onModalChange?.('none');
        return;
      }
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
        if (!derived.remoteAmmo17Error) setRemotePending('ammo17');
      } else if (e.ctrlKey && (e.code === 'Digit3' || e.code === 'Numpad3')) {
        e.preventDefault();
        if (!derived.remoteAmmo42Error) setRemotePending('ammo42');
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

  const isSpectatorViewer = viewerTeam === 'spectator';

  useEffect(() => {
    if (isSpectatorViewer || (activeModal === 'none' && !derived.showRespawnModal)) return;
    const onKeyDown = (e: KeyboardEvent) => modalKeyHandlerRef.current(e);
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isSpectatorViewer, activeModal, derived.showRespawnModal]);

  if (isSpectatorViewer) return null;

  return (
    <>
      {/* O/I-Key: Official 17mm / 42mm Supply Ammo Modal */}
      {activeModal === 'ammo' && !derived.isDeadOverlay && (
        <div
          className="pointer-events-auto fixed inset-0 z-40 flex items-center justify-center bg-[#050A12]/44 p-4 backdrop-blur-[2px]"
          onClick={(e) => {
            if (e.target === e.currentTarget) onModalChange?.('none');
          }}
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
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onModalChange?.('none')}
                    className="px-2 py-1 text-[12px] text-[#C4D0DF] transition hover:text-white cursor-pointer"
                  >
                    {supplyCloseHint}
                  </button>
                  <button
                    type="button"
                    onClick={() => onModalChange?.('none')}
                    data-supply-close-btn
                    aria-label="关闭弹丸补给面板"
                    title="关闭 (ESC)"
                    className="inline-flex h-[26px] w-[26px] items-center justify-center rounded-[3px] border border-[#3B5068] bg-[#162231] text-[#C4D0DF] transition hover:border-[#6D8CAE] hover:bg-[#1E2E42] hover:text-white cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              <div className="h-px bg-[#324860]" />

              <div className="flex flex-col items-center gap-[5px]">
                <div className="flex items-center gap-[10px]">
                  <span className="h-px w-[42px] bg-[#465D78]" />
                  <span className="text-[12.2px] text-[#A2B8CE]">已有/可兑换允许发弹量</span>
                  <span className="h-px w-[42px] bg-[#465D78]" />
                </div>
                <div className="font-mono text-[26px] font-black leading-tight text-white">
                  {robot ? `${robot.ammoRemaining} / ${derived.maxPurchasable}` : '未登录机器人'}
                </div>
                <div
                  className="text-[12.5px] font-semibold"
                  style={{ color: derived.localSupplyError ? '#FF6B6B' : '#7CE6FC' }}
                >
                  {derived.localSupplyError ?? '确认后立即发放允许发弹量'}
                </div>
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
                    {derived.clampedSupplyAmount} 发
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
                <div className="flex items-center justify-between gap-3 pt-1">
                  <div className="flex flex-col">
                    <span className="text-[15px] font-bold leading-tight text-[#F6C84C]">
                      消耗 {derived.localSupplyCost} 金币
                    </span>
                    <span className="mt-0.5 font-mono text-[10.8px] text-[#7E96B2]">
                      金币 {derived.teamGold} · 单价 {derived.unitCost} 金币/发 · 剩余配额 {derived.quota.remaining}/{derived.quota.total}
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
                      className="h-[34px] min-w-[108px] rounded-[4px] px-5 text-[13.5px] font-bold text-[#05141C] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                      style={{
                        background: 'linear-gradient(180deg, #27C5E8 0%, #0E96BA 100%)',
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
                    此次兑换将消耗 {derived.localSupplyCost} 金币，请确认是否兑换 {derived.clampedSupplyAmount} 发 {derived.caliberCompact} 弹丸？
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

      {/* H-Key: Official 3-Card Remote Exchange Modal (CTRL+1 HP, CTRL+2 17mm, CTRL+3 42mm) */}
      {activeModal === 'hp' && !derived.isDeadOverlay && (
        <div
          className="pointer-events-auto fixed inset-0 z-40 flex items-center justify-center bg-[#050A12]/50 p-4 backdrop-blur-[2px]"
          onClick={(e) => {
            if (e.target === e.currentTarget) onModalChange?.('none');
          }}
        >
          <TacticalChamferModal
            width={560}
            accentColor="#38C8E8"
            borderColor="rgba(138, 168, 196, 0.48)"
            ariaLabel="远程兑换"
            dataAttr="remote-exchange"
          >
            <div className="flex flex-col gap-[14px]">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-[17px] font-bold text-[#F4F8FC]">远程兑换</h2>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onModalChange?.('none')}
                      className="px-2 py-1 text-[12px] text-[#C4D0DF] transition hover:text-white cursor-pointer"
                    >
                      H键关闭面板
                    </button>
                    <button
                      type="button"
                      onClick={() => onModalChange?.('none')}
                      data-remote-exchange-close-btn
                      aria-label="关闭远程兑换面板"
                      title="关闭 (H / ESC)"
                      className="inline-flex h-[26px] w-[26px] items-center justify-center rounded-[3px] border border-[#3B5068] bg-[#162231] text-[#C4D0DF] transition hover:border-[#6D8CAE] hover:bg-[#1E2E42] hover:text-white cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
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
                <div className="grid grid-cols-3 gap-3">
                  {/* CTRL + 1: 60% HP */}
                  <button
                    type="button"
                    data-remote-card="hp"
                    disabled={Boolean(derived.remoteHpError)}
                    title={derived.remoteHpError ?? undefined}
                    onClick={() => setRemotePending('hp')}
                    className="flex flex-col items-center gap-[7px] rounded-[4px] border border-[#4C6D8A] bg-[#182230]/85 px-3 py-3.5 transition hover:border-emerald-400/70 disabled:cursor-not-allowed disabled:opacity-38"
                  >
                    <span className="flex h-[42px] w-[42px] items-center justify-center rounded-full border border-[#DCE6F2]/50 bg-[#EBF5FF]/12">
                      <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
                        <path
                          d="M12 2.5 C12 2.5 5.5 9.8 5.5 14.5 A6.5 6.5 0 0 0 18.5 14.5 C18.5 9.8 12 2.5 12 2.5 Z"
                          fill="#F2F7FC"
                        />
                        <path
                          d="M12 10.6 V17.4 M8.6 14 H15.4"
                          stroke="#14202E"
                          strokeWidth="2.3"
                          strokeLinecap="round"
                        />
                      </svg>
                    </span>
                    <span className="text-[14px] font-bold text-[#F0F6FC]">
                      60%血量 (+{derived.remoteHpRestoreAmount})
                    </span>
                    <span className="font-mono text-[12px] font-semibold text-[#F6C84C]">
                      {derived.remoteHpCost} 金币
                    </span>
                    <span
                      className={`rounded-[3px] border px-2.5 py-0.5 font-mono text-[11.2px] font-bold ${
                        derived.remoteHpError
                          ? 'border-[#3E4B5B] bg-[#121820]/60 text-[#7A8899]'
                          : 'border-[#52789A] bg-[#121A26]/70 text-[#6AF09E]'
                      }`}
                    >
                      CTRL + 1
                    </span>
                  </button>

                  {/* CTRL + 2: 100 rounds 17mm */}
                  <button
                    type="button"
                    data-remote-card="ammo17"
                    disabled={Boolean(derived.remoteAmmo17Error)}
                    title={derived.remoteAmmo17Error ?? undefined}
                    onClick={() => setRemotePending('ammo17')}
                    className="flex flex-col items-center gap-[7px] rounded-[4px] border border-[#4C6D8A] bg-[#182230]/85 px-3 py-3.5 transition hover:border-emerald-400/70 disabled:cursor-not-allowed disabled:opacity-38"
                  >
                    <span className="flex h-[42px] w-[42px] items-center justify-center rounded-full border-2 border-[#45D795]/75 bg-[#45D795]/16 font-mono text-[16px] font-black text-[#6BF0AA]">
                      17
                    </span>
                    <span className="text-[14px] font-bold text-[#F0F6FC]">
                      17mm弹丸
                    </span>
                    <span className="font-mono text-[12px] font-semibold text-[#F6C84C]">
                      {derived.remoteAmmo17Amount} 发 · {derived.remoteAmmo17Cost} 金币
                    </span>
                    <span
                      className={`rounded-[3px] border px-2.5 py-0.5 font-mono text-[11.2px] font-bold ${
                        derived.remoteAmmo17Error
                          ? 'border-[#3E4B5B] bg-[#121820]/60 text-[#7A8899]'
                          : 'border-[#52789A] bg-[#121A26]/70 text-[#6AF09E]'
                      }`}
                    >
                      CTRL + 2
                    </span>
                  </button>

                  {/* CTRL + 3: 10 rounds 42mm */}
                  <button
                    type="button"
                    data-remote-card="ammo42"
                    disabled={Boolean(derived.remoteAmmo42Error)}
                    title={derived.remoteAmmo42Error ?? undefined}
                    onClick={() => setRemotePending('ammo42')}
                    className="flex flex-col items-center gap-[7px] rounded-[4px] border border-[#4C6D8A] bg-[#182230]/85 px-3 py-3.5 transition hover:border-amber-400/70 disabled:cursor-not-allowed disabled:opacity-38"
                  >
                    <span className="flex h-[42px] w-[42px] items-center justify-center rounded-full border-2 border-[#F4A261]/80 bg-[#F4A261]/18 font-mono text-[16px] font-black text-[#FFC07A]">
                      42
                    </span>
                    <span className="text-[14px] font-bold text-[#F0F6FC]">
                      42mm弹丸
                    </span>
                    <span className="font-mono text-[12px] font-semibold text-[#F6C84C]">
                      {derived.remoteAmmo42Amount} 发 · {derived.remoteAmmo42Cost} 金币
                    </span>
                    <span
                      className={`rounded-[3px] border px-2.5 py-0.5 font-mono text-[11.2px] font-bold ${
                        derived.remoteAmmo42Error
                          ? 'border-[#3E4B5B] bg-[#121820]/60 text-[#7A8899]'
                          : 'border-[#52789A] bg-[#121A26]/70 text-[#6AF09E]'
                      }`}
                    >
                      CTRL + 3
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
                      : remotePending === 'ammo17'
                        ? `是否消耗 ${derived.remoteAmmo17Cost} 金币，远程兑换 ${derived.remoteAmmo17Amount} 发 17mm 弹丸？`
                        : `是否消耗 ${derived.remoteAmmo42Cost} 金币，远程兑换 ${derived.remoteAmmo42Amount} 发 42mm 弹丸？`}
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

              <div className="flex items-center justify-between gap-3 pt-0.5">
                <span className="text-[11.8px] text-[#8DA5BF]">确认后 6 秒生效</span>
                <button
                  type="button"
                  data-remote-exchange-cancel-btn
                  onClick={() => onModalChange?.('none')}
                  className="h-[32px] min-w-[78px] rounded-[3px] border border-[#3C5066] bg-[#152030] px-4 text-[12.5px] font-bold text-slate-200 transition hover:bg-slate-800 cursor-pointer"
                >
                  取消
                </button>
              </div>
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
