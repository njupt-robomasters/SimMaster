import React, { useEffect, useRef, useState } from 'react';
import { Crosshair, HeartPulse, RefreshCw, ShieldAlert, Truck, X } from 'lucide-react';
import type {
  MatchRobotSnapshot,
  MatchSnapshot,
  PlayerActionKind,
  TeamSide,
} from '@/contracts';
import { MatchStage } from '@/contracts';
import type { PendingDeliveryState, SupplyModalMode } from './hudTypes';
import {
  computeAmmoQuotaStatus,
  computeImmediateRespawnCost,
  getRobotNumber,
  getRobotRoleLabel,
  hasOfficial7v7Props,
  TACTICAL_COLORS,
} from './hudUtils';

export interface PowerRuneAndSupplyOverlaysProps {
  snapshot: MatchSnapshot;
  robot: MatchRobotSnapshot | undefined;
  viewerTeam: TeamSide;
  /** External F-key hold progress 0..1 (optional; internal F key listener also runs when active) */
  externalHoldProgress?: number;
  /** Active supply modal: 'none' | 'ammo' | 'hp' | 'respawn' */
  activeModal: SupplyModalMode;
  onModalChange?: (mode: SupplyModalMode) => void;
  /** Active 6-second remote delivery countdown banner */
  pendingDelivery?: PendingDeliveryState | null;
  /** Team shared 17mm quota total (default 1000) */
  teamAmmoQuotaTotal?: number;
  /** Team shared 17mm quota already used */
  teamAmmoQuotaUsed?: number;
  /** Out-of-combat remaining seconds */
  outOfCombatSeconds?: number;
  onPlayerAction?: (action: PlayerActionKind, amount?: number) => void;
}

const RUNE_HOLD_DURATION_MS = 1000;
const AMMO_17MM_COST_PER_ROUND = 1; // 50 rounds = 50 gold, 100 rounds = 100 gold (official ref ratio)

function PowerRuneHoldPanel({
  snapshot,
  viewerTeam,
  externalHoldProgress,
  onTrigger,
}: {
  snapshot: MatchSnapshot;
  viewerTeam: TeamSide;
  externalHoldProgress?: number;
  onTrigger?: () => void;
}) {
  const [internalProgress, setInternalProgress] = useState(0);
  const holdStartRef = useRef<number | null>(null);
  const pointerRafRef = useRef<number | null>(null);
  const firedRef = useRef(false);

  const is7v7 = hasOfficial7v7Props(snapshot.arenaId);
  const isBlue = viewerTeam === 'blue';
  const stage = isBlue ? snapshot.rune.blueStage : snapshot.rune.redStage;
  const remainingSec = isBlue ? snapshot.rune.blueRemainingSec : snapshot.rune.redRemainingSec;
  const isLarge = snapshot.rune.isLarge;

  const stopHold = () => {
    holdStartRef.current = null;
    firedRef.current = false;
    setInternalProgress(0);
    if (pointerRafRef.current !== null) {
      window.cancelAnimationFrame(pointerRafRef.current);
      pointerRafRef.current = null;
    }
  };

  useEffect(() => {
    if (!is7v7 || externalHoldProgress !== undefined) return;

    const tick = () => {
      if (holdStartRef.current === null) return;
      const elapsed = performance.now() - holdStartRef.current;
      const prog = Math.max(0, Math.min(1, elapsed / RUNE_HOLD_DURATION_MS));
      setInternalProgress(prog);
      if (prog >= 1 && !firedRef.current) {
        firedRef.current = true;
        pointerRafRef.current = null;
        onTrigger?.();
      } else {
        pointerRafRef.current = window.requestAnimationFrame(tick);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'KeyF' || e.repeat) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      holdStartRef.current = performance.now();
      firedRef.current = false;
      pointerRafRef.current = window.requestAnimationFrame(tick);
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code !== 'KeyF') return;
      stopHold();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      if (pointerRafRef.current !== null) {
        window.cancelAnimationFrame(pointerRafRef.current);
        pointerRafRef.current = null;
      }
      holdStartRef.current = null;
    };
  }, [is7v7, externalHoldProgress, onTrigger]);

  if (!is7v7 || viewerTeam === 'spectator') return null;

  const progress = Math.max(0, Math.min(1, externalHoldProgress ?? internalProgress));
  const ringR = 17;
  const circ = 2 * Math.PI * ringR;
  const runeLabel = isLarge ? '大能量机关' : '小能量机关';
  const statusText =
    stage === 0
      ? `长按 F 触发${runeLabel}`
      : stage === 1
        ? `激活中 · 剩余 ${Math.ceil(Math.max(0, remainingSec))}s`
        : `已激活 · 剩余 ${Math.ceil(Math.max(0, remainingSec))}s`;
  const litMask = isBlue ? snapshot.rune.blueLitMask : snapshot.rune.redLitMask;
  const litCount = [0, 1, 2, 3, 4].reduce((c, i) => c + ((litMask >> i) & 1), 0);

  return (
    <div
      className="pointer-events-auto fixed bottom-[216px] left-2 z-20 flex items-center gap-2.5 rounded-[4px] border px-2.5 py-2 sm:bottom-[232px] sm:left-3"
      style={{
        background: 'linear-gradient(180deg, rgba(37,57,78,0.88) 0%, rgba(10,20,33,0.92) 100%)',
        borderColor: progress > 0 || stage > 0 ? 'rgba(137,243,255,0.75)' : 'rgba(82,105,131,0.55)',
        backdropFilter: 'blur(10px)',
      }}
    >
      {/* F-key 1-second hold progress ring */}
      <button
        type="button"
        onPointerDown={() => {
          stopHold();
          holdStartRef.current = performance.now();
          firedRef.current = false;
          const step = () => {
            if (holdStartRef.current === null) return;
            const p = Math.min(1, (performance.now() - holdStartRef.current) / RUNE_HOLD_DURATION_MS);
            setInternalProgress(p);
            if (p >= 1 && !firedRef.current) {
              firedRef.current = true;
              pointerRafRef.current = null;
              onTrigger?.();
            } else {
              pointerRafRef.current = window.requestAnimationFrame(step);
            }
          };
          pointerRafRef.current = window.requestAnimationFrame(step);
        }}
        onPointerUp={stopHold}
        onPointerLeave={stopHold}
        className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-sky-300/60 bg-slate-950/80 transition active:scale-95"
        aria-label="长按 F 触发能量机关"
      >
        <svg className="absolute inset-0 h-10 w-10 -rotate-90" viewBox="0 0 40 40">
          <circle cx="20" cy="20" r={ringR} fill="none" stroke="rgba(148,163,184,0.28)" strokeWidth="3" />
          <circle
            cx="20"
            cy="20"
            r={ringR}
            fill="none"
            stroke="#89F3FF"
            strokeWidth="3"
            strokeDasharray={circ}
            strokeDashoffset={circ * (1 - progress)}
          />
        </svg>
        <span className="font-mono text-sm font-black text-white">F</span>
      </button>

      <div className="flex flex-col gap-0.5 pr-1">
        <div className="flex items-center gap-2">
          <span className="text-[12px] font-bold text-slate-100">{statusText}</span>
          {progress > 0 && progress < 1 && (
            <span className="font-mono text-[10px] font-bold text-sky-300">
              {Math.round(progress * 100)}%
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {[0, 1, 2, 3, 4].map((idx) => {
            const lit = Boolean((litMask >> idx) & 1);
            return (
              <span
                key={idx}
                className="h-1.5 w-4 rounded-full transition-colors"
                style={{
                  background: lit
                    ? isBlue
                      ? '#38BDF8'
                      : '#FF5A63'
                    : 'rgba(100,116,139,0.4)',
                  boxShadow: lit ? '0 0 6px rgba(137,243,255,0.55)' : undefined,
                }}
              />
            );
          })}
          <span className="font-mono text-[9.5px] text-slate-400">{litCount}/5</span>
        </div>
      </div>
    </div>
  );
}

function DeliveryCountdownBanner({ delivery }: { delivery: PendingDeliveryState }) {
  const total = Math.max(0.1, delivery.totalSeconds);
  const rem = Math.max(0, delivery.remainingSeconds);
  const pct = Math.max(0, Math.min(100, ((total - rem) / total) * 100));
  const isHp = delivery.kind === 'hp';

  return (
    <div
      className="pointer-events-none fixed left-1/2 top-[116px] z-30 flex w-[280px] -translate-x-1/2 flex-col gap-1 rounded-[4px] border px-3 py-2 shadow-xl"
      style={{
        background: 'rgba(11, 16, 26, 0.92)',
        borderColor: isHp ? 'rgba(46, 204, 113, 0.72)' : 'rgba(244, 196, 97, 0.72)',
        backdropFilter: 'blur(10px)',
      }}
      role="status"
    >
      <div className="flex items-center justify-between text-[11.5px] font-bold">
        <span className="inline-flex items-center gap-1.5 text-slate-100">
          <Truck className={`h-3.5 w-3.5 ${isHp ? 'text-emerald-400' : 'text-amber-300'}`} />
          {isHp ? `远程回血 (+${delivery.amount} HP)` : `弹药空投 (+${delivery.amount} 发)`}
        </span>
        <span className="font-mono text-sky-300">{Math.ceil(rem)}s</span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
        <div
          className="h-full transition-[width] duration-100"
          style={{
            width: `${pct.toFixed(1)}%`,
            background: isHp ? TACTICAL_COLORS.green : TACTICAL_COLORS.gold,
          }}
        />
      </div>
    </div>
  );
}

export function PowerRuneAndSupplyOverlays({
  snapshot,
  robot,
  viewerTeam,
  externalHoldProgress,
  activeModal,
  onModalChange,
  pendingDelivery,
  teamAmmoQuotaTotal = 1000,
  teamAmmoQuotaUsed,
  outOfCombatSeconds = 0,
  onPlayerAction,
}: PowerRuneAndSupplyOverlaysProps) {
  const is7v7 = hasOfficial7v7Props(snapshot.arenaId);
  const isTeamRed = robot ? robot.team === 'red' : viewerTeam === 'red';
  const teamGold = isTeamRed ? snapshot.redGold : snapshot.blueGold;
  const teamRobots = snapshot.robots.filter((r) => r.team === (isTeamRed ? 'red' : 'blue'));
  const quota = computeAmmoQuotaStatus(teamRobots, teamAmmoQuotaTotal, teamAmmoQuotaUsed);

  const isDeadOverlay = Boolean(
    robot &&
      !robot.isAlive &&
      robot.isOnline &&
      !robot.isRedCardEjected &&
      snapshot.stage !== MatchStage.Settlement,
  );
  const showRespawnModal = isDeadOverlay || activeModal === 'respawn';

  const respawnCost = computeImmediateRespawnCost(snapshot.elapsedSeconds, robot?.level ?? 1);
  const respawnRemaining = Math.max(0, robot?.respawnRemainingSeconds ?? 0);
  const respawnTotal = Math.max(1, robot?.respawnTotalSeconds ?? 15);
  const respawnReady = respawnRemaining <= 0.05;
  const respawnPct = respawnReady
    ? 100
    : Math.max(0, Math.min(100, ((respawnTotal - respawnRemaining) / respawnTotal) * 100));

  const remoteHpRestoreAmount = robot ? Math.round(robot.maxHp * 0.6) : 0;
  const remoteHpCost = is7v7 ? 150 : 0;
  const canBuyRemoteHp = is7v7 && teamGold >= remoteHpCost && outOfCombatSeconds <= 0.05;
  const canBuyImmediateRespawn = Boolean(
    is7v7 && robot && teamGold >= respawnCost && snapshot.stage !== MatchStage.Settlement,
  );

  // Keyboard shortcuts: Y/N for respawn confirmation, Escape to close modal
  useEffect(() => {
    if (activeModal === 'none' && !showRespawnModal) return;

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;

      if (e.code === 'Escape' && activeModal !== 'none') {
        e.preventDefault();
        onModalChange?.('none');
        return;
      }

      if (showRespawnModal) {
        if (e.code === 'KeyY') {
          e.preventDefault();
          if (activeModal === 'respawn' && robot?.isAlive) {
            if (canBuyImmediateRespawn) onPlayerAction?.('buy-respawn');
          } else if (respawnReady) {
            onPlayerAction?.('confirm-respawn');
          }
          onModalChange?.('none');
        } else if (e.code === 'KeyN') {
          e.preventDefault();
          onModalChange?.('none');
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeModal,
    canBuyImmediateRespawn,
    onModalChange,
    onPlayerAction,
    respawnReady,
    robot?.isAlive,
    showRespawnModal,
  ]);

  return (
    <>
      {/* F-key 1-second hold progress panel */}
      <PowerRuneHoldPanel
        snapshot={snapshot}
        viewerTeam={viewerTeam}
        externalHoldProgress={externalHoldProgress}
        onTrigger={() => onPlayerAction?.('trigger-power-rune')}
      />

      {/* 6-second Remote Delivery Countdown Banner */}
      {pendingDelivery && pendingDelivery.remainingSeconds > 0 && (
        <DeliveryCountdownBanner delivery={pendingDelivery} />
      )}

      {/* O — 17mm Ammo Purchase Modal */}
      {activeModal === 'ammo' && (
        <div className="pointer-events-auto fixed inset-0 z-40 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-[2px]">
          <div
            className="w-full max-w-[420px] rounded-[6px] border border-amber-400/60 p-5 text-slate-100 shadow-2xl"
            style={{ background: 'rgba(11, 16, 26, 0.96)' }}
            role="dialog"
            aria-label="购买 17mm 弹药"
          >
            <div className="flex items-center justify-between border-b border-slate-600/40 pb-2.5">
              <div className="flex items-center gap-2">
                <Crosshair className="h-4 w-4 text-amber-300" />
                <h2 className="text-base font-bold">17mm 弹丸补给 (O)</h2>
              </div>
              <button
                type="button"
                onClick={() => onModalChange?.('none')}
                className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                aria-label="关闭"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-3 space-y-3 text-sm">
              <div className="flex items-center justify-between rounded bg-slate-900/80 px-3 py-2">
                <span className="text-slate-400">当前队伍金币</span>
                <span className="font-mono text-base font-black text-amber-300">{teamGold}</span>
              </div>

              {/* Team 1000-round quota bar */}
              <div className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-slate-400">全队 17mm 共享配额</span>
                  <span className="font-mono font-bold text-sky-300">
                    剩余 {quota.remaining} / {quota.total} 发 (已用 {quota.used})
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className="h-full transition-all"
                    style={{
                      width: `${(quota.ratio * 100).toFixed(1)}%`,
                      background: quota.remaining < 150 ? TACTICAL_COLORS.red : TACTICAL_COLORS.blue,
                    }}
                  />
                </div>
              </div>

              {outOfCombatSeconds > 0.05 && (
                <div className="rounded border border-amber-500/40 bg-amber-950/40 px-3 py-1.5 text-xs text-amber-200">
                  脱战倒计时：<span className="font-mono font-bold">{Math.ceil(outOfCombatSeconds)}s</span>（远程补给需在 6s 空投后到账）
                </div>
              )}

              <div className="grid grid-cols-2 gap-2.5 pt-1">
                {[50, 100].map((amount) => {
                  const cost = amount * AMMO_17MM_COST_PER_ROUND;
                  const affordable = teamGold >= cost && quota.remaining >= amount;
                  return (
                    <button
                      key={amount}
                      type="button"
                      disabled={!affordable}
                      onClick={() => {
                        onPlayerAction?.(robot?.inSupplyZone ? 'buy-ammo' : 'remote-ammo', amount);
                        onModalChange?.('none');
                      }}
                      className="flex flex-col items-center justify-center rounded-[4px] border px-3 py-2.5 font-bold transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"
                      style={{
                        background: 'rgba(54, 40, 14, 0.85)',
                        borderColor: 'rgba(244, 196, 97, 0.72)',
                        color: '#FFE599',
                      }}
                    >
                      <span className="text-sm">+{amount} 发</span>
                      <span className="font-mono text-[11px] text-amber-200/80">{cost} 金币</span>
                    </button>
                  );
                })}
              </div>
              <p className="text-[11px] text-slate-400">
                {robot?.inSupplyZone
                  ? '当前位于补给区，购买后立即发弹。'
                  : '当前位于补给区外，购买后将以 6 秒远程补给空投形式送达。'}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* H — Remote 60% HP Restore Modal (7V7 only) */}
      {activeModal === 'hp' && (
        <div className="pointer-events-auto fixed inset-0 z-40 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-[2px]">
          <div
            className="w-full max-w-[420px] rounded-[6px] border border-emerald-400/60 p-5 text-slate-100 shadow-2xl"
            style={{ background: 'rgba(11, 16, 26, 0.96)' }}
            role="dialog"
            aria-label="远程血量补给"
          >
            <div className="flex items-center justify-between border-b border-slate-600/40 pb-2.5">
              <div className="flex items-center gap-2">
                <HeartPulse className="h-4 w-4 text-emerald-400" />
                <h2 className="text-base font-bold">60% 远程血量补给 (H)</h2>
              </div>
              <button
                type="button"
                onClick={() => onModalChange?.('none')}
                className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                aria-label="关闭"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-3 space-y-3 text-sm">
              {!is7v7 ? (
                <div className="rounded border border-slate-600/60 bg-slate-900/80 px-3 py-3 text-center text-xs text-slate-300">
                  远程血量补给仅在 RMUC 7V7 赛制开放。
                </div>
              ) : (
                <>
                  <div className="flex items-center justify-between rounded bg-slate-900/80 px-3 py-2">
                    <span className="text-slate-400">预计恢复血量 (60%)</span>
                    <span className="font-mono text-base font-black text-emerald-400">
                      +{remoteHpRestoreAmount} HP
                    </span>
                  </div>
                  <div className="flex items-center justify-between rounded bg-slate-900/80 px-3 py-2">
                    <span className="text-slate-400">队伍金币 / 费用</span>
                    <span className="font-mono text-sm font-bold text-amber-300">
                      {teamGold} / {remoteHpCost}
                    </span>
                  </div>
                  {outOfCombatSeconds > 0.05 && (
                    <div className="rounded border border-amber-500/40 bg-amber-950/40 px-3 py-1.5 text-xs text-amber-200">
                      需等待脱战倒计时结束：<span className="font-mono font-bold">{Math.ceil(outOfCombatSeconds)}s</span>
                    </div>
                  )}
                  <p className="text-[11px] text-slate-400">
                    确认后进入 6 秒空投送达倒计时，送达时按最大生命值的 60% 恢复。
                  </p>
                  <button
                    type="button"
                    disabled={!canBuyRemoteHp}
                    onClick={() => {
                      onPlayerAction?.('buy-hp', remoteHpRestoreAmount);
                      onModalChange?.('none');
                    }}
                    className="w-full rounded-[4px] border border-emerald-400/80 bg-emerald-900/60 py-2.5 font-bold text-emerald-100 transition hover:bg-emerald-800/70 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    确认购买远程回血（6s 送达）
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* F1 / Death Immediate Respawn Confirmation Card (Y / N keyboard shortcuts) */}
      {showRespawnModal && (
        <div className="pointer-events-auto fixed inset-0 z-40 flex items-center justify-center bg-slate-950/55 p-4 backdrop-blur-[2px]">
          <div
            className="w-full max-w-[460px] rounded-[6px] border border-emerald-400/65 p-5 text-slate-100 shadow-2xl"
            style={{ background: 'rgba(14, 22, 34, 0.96)' }}
            role="dialog"
            aria-label="复活确认"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                {isDeadOverlay ? (
                  <RefreshCw className="h-5 w-5 text-emerald-400" />
                ) : (
                  <ShieldAlert className="h-5 w-5 text-amber-300" />
                )}
                <h2 className="text-lg font-bold">
                  {isDeadOverlay
                    ? respawnReady
                      ? '复活读条完成'
                      : `复活中 · ${Math.ceil(respawnRemaining)}s`
                    : `立即复活确认 (F1) · ${robot ? `${getRobotRoleLabel(robot.robotId)} #${getRobotNumber(robot.robotId)}` : ''}`}
                </h2>
              </div>
              {!isDeadOverlay && (
                <button
                  type="button"
                  onClick={() => onModalChange?.('none')}
                  className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                  aria-label="取消"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>

            {isDeadOverlay && (
              <div className="mt-3 h-2.5 w-full overflow-hidden rounded-full bg-slate-800 p-0.5">
                <div
                  className="h-full rounded-full bg-emerald-400 transition-[width] duration-150"
                  style={{ width: `${respawnPct.toFixed(1)}%` }}
                />
              </div>
            )}

            <div className="mt-4 grid grid-cols-2 gap-3">
              {is7v7 && (
                <button
                  type="button"
                  disabled={!canBuyImmediateRespawn}
                  onClick={() => {
                    onPlayerAction?.('buy-respawn');
                    onModalChange?.('none');
                  }}
                  className="rounded-[4px] border border-amber-400/80 bg-[#36280E] px-3 py-2.5 text-sm font-bold text-amber-200 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {respawnCost} 金币立即复活 (F1)
                </button>
              )}
              <button
                type="button"
                disabled={isDeadOverlay && !respawnReady}
                onClick={() => {
                  if (isDeadOverlay) onPlayerAction?.('confirm-respawn');
                  else if (canBuyImmediateRespawn) onPlayerAction?.('buy-respawn');
                  onModalChange?.('none');
                }}
                className={`rounded-[4px] border border-emerald-400/80 bg-[#18382C] px-3 py-2.5 text-sm font-bold text-emerald-100 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40 ${is7v7 ? '' : 'col-span-2'}`}
              >
                {isDeadOverlay ? '确认复活 (Y)' : '确认 (Y)'}
              </button>
            </div>

            <div className="mt-3 flex items-center justify-between rounded-[4px] border border-slate-600/40 bg-slate-900/70 px-3 py-2 text-[11.5px] text-slate-300">
              <span>
                {outOfCombatSeconds > 0.05
                  ? `脱战倒计时：${Math.ceil(outOfCombatSeconds)}s`
                  : is7v7
                    ? '金币复活将满血复活并获得 3 秒无敌护盾。'
                    : '免费复活后请返回己方补给区恢复状态。'}
              </span>
              {!isDeadOverlay && (
                <button
                  type="button"
                  onClick={() => onModalChange?.('none')}
                  className="ml-2 shrink-0 rounded border border-slate-500/50 bg-slate-800 px-2.5 py-0.5 text-[11px] font-bold text-slate-200 hover:bg-slate-700"
                >
                  取消 (N)
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
