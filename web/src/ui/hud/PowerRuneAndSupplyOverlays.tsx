import React, { useEffect, useRef, useState } from 'react';
import type {
  MatchRobotSnapshot,
  MatchSnapshot,
  PlayerActionKind,
  TeamSide,
} from '@/contracts';
import { MatchStage } from '@/contracts';
import type {
  LargeRuneScoreState,
  PendingDeliveryState,
  SupplyModalMode,
} from './hudTypes';
import {
  computeAmmoQuotaStatus,
  computeImmediateRespawnCost,
  computeLargeRuneTableStats,
  computeRemoteHealthCost,
  computeSupplyStepper,
  hasOfficial7v7Props,
  REMOTE_AMMO_AMOUNT,
  REMOTE_AMMO_COST,
  SUPPLY_AMMO_STEP,
} from './hudUtils';

export interface PowerRuneAndSupplyOverlaysProps {
  snapshot: MatchSnapshot;
  robot: MatchRobotSnapshot | undefined;
  viewerTeam: TeamSide;
  /** External F-key hold progress 0..1 */
  externalHoldProgress?: number;
  /** Optional Large Power Rune 5-group hit ring table state */
  largeRuneDetails?: LargeRuneScoreState | null;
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
  onSelectPracticeRune?: (isLarge: boolean) => void;
  hudScale?: number;
}

const RUNE_HOLD_DURATION_MS = 1000;

/** 1:1 ChamferFrame visual shell matching `MainWindow.axaml` Supply / Remote / Respawn modals */
function TacticalChamferModal({
  width,
  accentColor,
  borderColor,
  children,
  ariaLabel,
  dataAttr,
}: {
  width: number;
  accentColor: string;
  borderColor: string;
  children: React.ReactNode;
  ariaLabel: string;
  dataAttr?: string;
}) {
  return (
    <div
      className="relative w-full text-slate-100 shadow-2xl"
      style={{
        maxWidth: width,
        background: 'rgba(13, 21, 33, 0.94)',
        border: `1px solid ${borderColor}`,
        boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.06), 0 20px 48px rgba(2, 6, 14, 0.72)',
        clipPath:
          'polygon(10px 0, calc(100% - 10px) 0, 100% 10px, 100% calc(100% - 10px), calc(100% - 10px) 100%, 10px 100%, 0 calc(100% - 10px), 0 10px)',
        padding: '16px 22px',
      }}
      role="dialog"
      aria-label={ariaLabel}
      data-hud-modal={dataAttr}
    >
      {/* Top glowing accent bar */}
      <div
        className="pointer-events-none absolute inset-x-3 top-0 h-[2px]"
        style={{ background: accentColor, boxShadow: `0 0 10px ${accentColor}` }}
      />
      {children}
    </div>
  );
}

/** 1:1 PowerRunePanel + Practice Small/Large Selector + 5-Group Large-Rune Hit Ring Table */
function PowerRuneHudCluster({
  snapshot,
  robot,
  viewerTeam,
  externalHoldProgress,
  largeRuneDetails,
  onTrigger,
  onSelectPracticeRune,
  hudScale,
}: {
  snapshot: MatchSnapshot;
  robot: MatchRobotSnapshot | undefined;
  viewerTeam: TeamSide;
  externalHoldProgress?: number;
  largeRuneDetails?: LargeRuneScoreState | null;
  onTrigger?: () => void;
  onSelectPracticeRune?: (isLarge: boolean) => void;
  hudScale: number;
}) {
  const [internalProgress, setInternalProgress] = useState(0);
  const [practiceLargeLocal, setPracticeLargeLocal] = useState(snapshot.rune.isLarge);
  const holdStartRef = useRef<number | null>(null);
  const pointerRafRef = useRef<number | null>(null);
  const firedRef = useRef(false);

  const is7v7 = hasOfficial7v7Props(snapshot.arenaId);
  const isBlue = robot ? robot.team === 'blue' : viewerTeam === 'blue';
  const stage = isBlue ? snapshot.rune.blueStage : snapshot.rune.redStage;
  const remainingSec = isBlue ? snapshot.rune.blueRemainingSec : snapshot.rune.redRemainingSec;
  const isWaiting = snapshot.stage === MatchStage.NotStarted;
  const isInfantry = Boolean(robot && (robot.robotId % 100 === 3 || robot.robotId % 100 === 4));
  const isLarge = isWaiting ? practiceLargeLocal : snapshot.rune.isLarge;

  useEffect(() => {
    setPracticeLargeLocal(snapshot.rune.isLarge);
  }, [snapshot.rune.isLarge]);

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
  const open = stage !== 0;
  const available = Boolean(
    stage === 0 &&
      (!robot || (robot.isOnline && robot.isAlive)) &&
      (snapshot.stage === MatchStage.NotStarted || snapshot.stage === MatchStage.InProgress),
  );
  const opportunities = largeRuneDetails?.opportunities ?? 1;

  // Resolve 5-group large-rune score table stats
  const largeRings = largeRuneDetails?.rings ?? [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const largeStats = computeLargeRuneTableStats(
    largeRings,
    largeRuneDetails?.groups ?? 0,
    largeRuneDetails?.minimumRing ?? 1,
    largeRuneDetails?.blanking ?? false,
  );
  const showLargeTable = Boolean(isLarge && (stage === 1 || largeRuneDetails !== undefined && largeRuneDetails !== null));

  const caption =
    stage === 0
      ? `长按开启${isLarge ? '大' : '小'}能量机关(${opportunities})`
      : largeRuneDetails?.noTimeout
        ? '已开启（无超时）'
        : stage === 1
          ? `已开启，${Math.ceil(Math.max(0, remainingSec))}s后结束`
          : isLarge
            ? `已激活 · 剩余${Math.ceil(Math.max(0, remainingSec))}s · 均${largeStats.average.toFixed(1)}环/${largeStats.hits}臂`
            : `已激活 · 剩余${Math.ceil(Math.max(0, remainingSec))}s`;

  const cardWidth = isLarge && (open || showLargeTable) ? 366 : 265;
  const accent = open || available ? '#89F3FF' : '#93A8BA';
  const pressing = progress > 0.01;
  const teamStroke = isBlue ? '#72BFFF' : '#FF8088';

  const bottomClearance = Math.max(42, Math.round(38 + 4 * hudScale));

  return (
    <div
      className="pointer-events-none fixed z-20 grid h-[332px] grid-rows-[38px_auto] content-start"
      style={{
        left: Math.round(20 * hudScale),
        bottom: bottomClearance + Math.round(422 * hudScale),
        transform: `scale(${hudScale})`,
        transformOrigin: 'bottom left',
      }}
      data-power-rune-panel
    >
      {/* Row 0 (38px reserved): Practice Small / Large Rune Segmented Selector (05-native: 小符 | 大符) */}
      <div className="flex items-start">
        {isWaiting && isInfantry && (
          <div className="pointer-events-auto grid h-[32px] w-[182px] grid-cols-2 overflow-hidden rounded-[3px] border border-[#46627C]/80 bg-[#0D1826]/90 p-[2px]">
            <button
              type="button"
              onClick={() => {
                setPracticeLargeLocal(false);
                onSelectPracticeRune?.(false);
              }}
              className="rounded-[2px] text-[12.5px] font-bold transition"
              style={{
                background: !isLarge ? '#1C6F8C' : 'transparent',
                color: !isLarge ? '#FFFFFF' : '#93A8BA',
              }}
            >
              小符
            </button>
            <button
              type="button"
              onClick={() => {
                setPracticeLargeLocal(true);
                onSelectPracticeRune?.(true);
              }}
              className="rounded-[2px] text-[12.5px] font-bold transition"
              style={{
                background: isLarge ? '#1C6F8C' : 'transparent',
                color: isLarge ? '#FFFFFF' : '#93A8BA',
              }}
            >
              大符
            </button>
          </div>
        )}
      </div>

      {/* Row 1 (294px reserved): F-Key Hold Card + Expandable 5-Group Large-Rune Table */}
      <div className="flex flex-col gap-[6px]">
        {/* Main Chamfered Power Rune F-Key Hold Card (265/366 x 56) */}
        <div
          className="pointer-events-auto relative flex h-[56px] items-center gap-[10px] pl-[10px] pr-[12px]"
          style={{
            width: cardWidth,
            background: 'linear-gradient(180deg, rgba(37,57,78,0.94) 0%, rgba(10,20,33,0.92) 100%)',
            clipPath: 'polygon(0 0, calc(100% - 10px) 0, 100% 10px, 100% 100%, 10px 100%, 0 calc(100% - 10px))',
            border: '1px solid rgba(73,105,131,0.45)',
          }}
        >
        {/* Left & Top Ice Accent Bars */}
        <span className="absolute left-0 top-[1px] h-[40px] w-[2px]" style={{ background: accent }} />
        <span className="absolute left-0 top-0 h-[1.5px] w-[58px]" style={{ background: accent }} />

        {/* F Keycap with radial clockwise hold sweep */}
        <button
          type="button"
          onPointerDown={() => {
            if (!available) return;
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
          className="relative flex h-[40px] w-[40px] shrink-0 items-center justify-center overflow-hidden rounded-[6px] transition active:scale-95"
          style={{
            background: pressing
              ? 'linear-gradient(180deg, #A6FAFF 0%, #39B9CC 100%)'
              : available
                ? 'linear-gradient(180deg, #51687A 0%, #112331 100%)'
                : '#19242F',
            border: `1.4px solid ${available ? '#89F3FF' : '#93A8BA'}`,
            boxShadow: available
              ? pressing
                ? '0 0 12px rgba(106, 255, 251, 0.55)'
                : '0 0 8px rgba(106, 255, 251, 0.25)'
              : undefined,
          }}
          aria-label="长按 F 触发能量机关"
        >
          {pressing && progress < 1 && (
            <div
              className="pointer-events-none absolute inset-0"
              style={{
                background: `conic-gradient(transparent ${(progress * 360).toFixed(1)}deg, rgba(36, 83, 111, 0.65) 0deg)`,
              }}
            />
          )}
          <span
            className="relative z-10 font-mono text-[23px] font-bold leading-none"
            style={{ color: pressing ? '#081018' : available ? '#FFFFFF' : '#93A8BA' }}
          >
            F
          </span>
        </button>

        <span
          className="min-w-0 flex-1 truncate text-[15.5px] font-semibold"
          style={{ color: open || available ? '#FFFFFF' : '#93A8BA' }}
        >
          {caption}
        </span>
      </div>

      {/* 5-Group Large-Rune Hit Ring Score Table (1:1 PowerRunePanel.DrawGroups 366x230) */}
      {showLargeTable && (
        <div
          className="pointer-events-none relative w-[366px] overflow-hidden"
          style={{
            height: 230,
            background: 'linear-gradient(180deg, rgba(37,57,78,0.94) 0%, rgba(10,20,33,0.92) 100%)',
            clipPath: 'polygon(0 0, calc(100% - 10px) 0, 100% 10px, 100% 100%, 10px 100%, 0 calc(100% - 10px))',
            border: '1px solid rgba(73,105,131,0.45)',
          }}
          data-large-rune-table
        >
          {/* Header: 5-blade Windmill Icon + Average Ring / Total Hits / Invalid Rings */}
          <div className="flex h-[66px] items-center px-[14px]">
            <svg width="52" height="52" viewBox="-28 -28 56 56" className="shrink-0">
              {[0, 1, 2, 3, 4].map((i) => (
                <path
                  key={i}
                  d="M 0,-5 L -5,-17 -3,-26 3,-26 5,-17 Z M -4,-18 L 4,-18"
                  fill="none"
                  stroke={teamStroke}
                  strokeWidth="1.8"
                  transform={`rotate(${i * 72})`}
                />
              ))}
              <circle cx="0" cy="0" r="3" fill="#FFFFFF" stroke={teamStroke} strokeWidth="1.5" />
            </svg>
            <div className="ml-[14px] flex flex-1 flex-col gap-[6px]">
              <div className="flex items-baseline justify-between">
                <span className="text-[14.5px] font-semibold text-white">平均环数/总臂数</span>
                <span className="font-mono text-[17.5px] font-bold text-[#FFE07A]">
                  {largeStats.average.toFixed(1)} / {largeStats.hits}
                  <span className="ml-1.5 text-[11px] font-medium text-amber-200/80">
                    (总{largeStats.totalScore})
                  </span>
                </span>
              </div>
              <div className="flex items-baseline justify-between">
                <span className="text-[13px] font-medium text-[#93A8BA]">不可命中环数</span>
                <span className="font-mono text-[14px] font-semibold text-white">
                  {largeStats.excludedRingsText}
                </span>
              </div>
            </div>
          </div>

          {/* 5 Group Rows (第1组 .. 第5组) */}
          <div className="flex flex-col">
            {largeStats.rows.map((row) => {
              const rowCol =
                row.state === 'current'
                  ? '#FFE07A'
                  : row.state === 'completed'
                    ? '#89F3FF'
                    : '#93A8BA';

              const formatHit = (val: number) => {
                if (val === 0 && row.state !== 'completed') return '';
                if (val < 0) return '无效';
                if (val > 0) return `+${val}`;
                return '—';
              };

              return (
                <div
                  key={row.groupIndex}
                  className="grid h-[32px] grid-cols-[64px_92px_1fr_1px_1fr] items-center border-t border-[#496983]/35 px-2"
                  style={{
                    background: row.state === 'current' ? 'rgba(255, 215, 107, 0.09)' : undefined,
                  }}
                >
                  <div className="flex items-center justify-center">
                    <span
                      className="flex h-[18px] w-[18px] items-center justify-center rounded-full"
                      style={{
                        background:
                          row.state === 'current' ? 'rgba(255, 215, 107, 0.28)' : 'transparent',
                        border: row.state === 'current' ? '1.5px solid #FFE07A' : 'none',
                      }}
                    >
                      <span
                        className="h-[8px] w-[8px] rounded-full"
                        style={{
                          background: row.state !== 'pending' ? rowCol : 'transparent',
                          border: `1.2px solid ${rowCol}`,
                        }}
                      />
                    </span>
                  </div>
                  <span className="text-[15px] font-semibold" style={{ color: rowCol }}>
                    {row.label}
                  </span>
                  <span
                    className="text-center font-mono text-[15px] font-bold"
                    style={{ color: row.hit1 < 0 ? '#FF808A' : rowCol }}
                  >
                    {formatHit(row.hit1)}
                  </span>
                  <span className="h-[18px] bg-[#496983]/45" />
                  <span
                    className="text-center font-mono text-[15px] font-bold"
                    style={{ color: row.hit2 < 0 ? '#FF808A' : rowCol }}
                  >
                    {formatHit(row.hit2)}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
      </div>
    </div>
  );
}

/** 1:1 Remote Delivery 6..1s Banner matching MainWindow.axaml `RemoteDeliveryBanner` */
function DeliveryCountdownBanner({
  delivery,
  hudScale,
}: {
  delivery: PendingDeliveryState;
  hudScale: number;
}) {
  const total = Math.max(0.1, delivery.totalSeconds);
  const rem = Math.max(0, delivery.remainingSeconds);
  const pct = Math.max(0, Math.min(100, (rem / total) * 100));
  const isHp = delivery.kind === 'hp';

  return (
    <div
      className="pointer-events-none fixed left-1/2 z-30 -translate-x-1/2"
      style={{
        top: Math.round(146 * hudScale),
        transform: `translateX(-50%) scale(${hudScale})`,
        transformOrigin: 'top center',
      }}
      role="status"
      data-remote-delivery-banner
    >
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
              {isHp
                ? `远程回血 (+${delivery.amount} HP) 生效倒计时`
                : `远程兑换 ${delivery.amount} 发弹丸生效倒计时`}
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
    </div>
  );
}

export function PowerRuneAndSupplyOverlays({
  snapshot,
  robot,
  viewerTeam,
  externalHoldProgress,
  largeRuneDetails,
  activeModal,
  onModalChange,
  pendingDelivery,
  teamAmmoQuotaTotal = 1000,
  teamAmmoQuotaUsed,
  outOfCombatSeconds = 0,
  onPlayerAction,
  onSelectPracticeRune,
  hudScale = 1,
}: PowerRuneAndSupplyOverlaysProps) {
  const [supplyAmount, setSupplyAmount] = useState(50);
  const [supplyStep2, setSupplyStep2] = useState(false);
  const [remotePending, setRemotePending] = useState<'hp' | 'ammo' | null>(null);

  // Reset confirmation steps whenever modal opens/switches
  useEffect(() => {
    setSupplyStep2(false);
    setRemotePending(null);
  }, [activeModal]);

  const is7v7 = hasOfficial7v7Props(snapshot.arenaId);
  const is1v1 = snapshot.arenaId === 'rmul2027_1v1';
  const isPractice =
    snapshot.arenaId === 'lab_flat' ||
    snapshot.stage === MatchStage.NotStarted ||
    snapshot.stage === MatchStage.Preparation ||
    snapshot.stage === MatchStage.SelfCheck ||
    snapshot.stage === MatchStage.Countdown5s;

  const isHero = Boolean(robot && robot.robotId % 100 === 1);
  const caliberLabel = isHero ? '42 mm' : '17 mm';
  const caliberCompact = isHero ? '42mm' : '17mm';

  const isTeamRed = robot ? robot.team === 'red' : viewerTeam === 'red';
  const teamGold = isTeamRed ? snapshot.redGold : snapshot.blueGold;
  // Sentry starts with its own free magazine and does not draw from the shared team supply quota
  const supplyQuotaRobots = snapshot.robots.filter(
    (r) => r.team === (isTeamRed ? 'red' : 'blue') && r.robotId % 100 !== 7,
  );
  const quota = computeAmmoQuotaStatus(supplyQuotaRobots, teamAmmoQuotaTotal, teamAmmoQuotaUsed);

  const budgetAvailable = isPractice ? teamAmmoQuotaTotal : Math.max(0, teamGold);
  const maxPurchasable =
    Math.floor(Math.min(budgetAvailable, quota.remaining) / SUPPLY_AMMO_STEP) * SUPPLY_AMMO_STEP;

  const clampedSupplyAmount = Math.max(
    SUPPLY_AMMO_STEP,
    Math.min(Math.max(SUPPLY_AMMO_STEP, maxPurchasable), supplyAmount),
  );

  // Validation matching SupplyDialog.cs
  const localSupplyError: string | null = !robot
    ? '请先按 P 登录机器人'
    : is1v1
      ? '1V1 赛场未开放兑换'
      : snapshot.stage === MatchStage.Paused || snapshot.stage === MatchStage.Settlement
        ? '仅正式比赛阶段可兑换'
        : !robot.isAlive
          ? '机器人战亡，复活后可兑换'
          : !isPractice && !robot.inSupplyZone
            ? '未在补给区或可补弹增益点'
            : quota.remaining < clampedSupplyAmount
              ? `超出本局全队购弹上限（剩余 ${quota.remaining} 发）`
              : !isPractice && teamGold < clampedSupplyAmount
                ? '队伍金币不足，无法兑换'
                : null;

  const remoteHpRestoreAmount = robot ? Math.round(robot.maxHp * 0.6) : 0;
  const remoteHpCost = computeRemoteHealthCost(snapshot.elapsedSeconds);
  const remoteCommonError: string | null = !robot
    ? '请先按 P 登录机器人'
    : !is7v7
      ? '远程兑换仅限 7V7 赛场'
      : snapshot.stage === MatchStage.Paused || snapshot.stage === MatchStage.Settlement
        ? '仅正式比赛阶段可兑换'
        : !robot.isAlive
          ? '机器人战亡，复活后可兑换'
          : outOfCombatSeconds > 0.05
            ? `未脱战（剩余 ${Math.ceil(outOfCombatSeconds)}s）`
            : pendingDelivery && pendingDelivery.remainingSeconds > 0.05
              ? `物资运送中（剩余 ${Math.ceil(pendingDelivery.remainingSeconds)}s）`
              : null;

  const remoteHpError =
    remoteCommonError ?? (!isPractice && teamGold < remoteHpCost ? '队伍金币不足，无法兑换' : null);
  const remoteAmmoError =
    remoteCommonError ??
    (quota.remaining < REMOTE_AMMO_AMOUNT
      ? '本次兑换将超过全队 1000 发购弹上限'
      : !isPractice && teamGold < REMOTE_AMMO_COST
        ? '队伍金币不足，无法兑换'
        : null);

  // Death / Respawn Card state
  const isDeadOverlay = Boolean(
    robot &&
      !robot.isAlive &&
      robot.isOnline &&
      !robot.isRedCardEjected &&
      snapshot.stage !== MatchStage.Settlement,
  );
  const showRespawnModal = isDeadOverlay || activeModal === 'respawn';
  const timedRespawn = !is1v1;
  const respawnCost = computeImmediateRespawnCost(snapshot.elapsedSeconds, robot?.level ?? 1);
  const respawnRemaining = Math.max(0, robot?.respawnRemainingSeconds ?? 0);
  const respawnTotal = Math.max(1, robot?.respawnTotalSeconds ?? 15);
  const respawnReady = !timedRespawn || respawnRemaining <= 0.05;
  const respawnPct = respawnReady
    ? 100
    : Math.max(0, Math.min(100, ((respawnTotal - respawnRemaining) / respawnTotal) * 100));
  const canBuyImmediateRespawn = Boolean(
    is7v7 &&
      robot &&
      (isPractice || teamGold >= respawnCost) &&
      snapshot.stage !== MatchStage.Settlement &&
      snapshot.stage !== MatchStage.Paused,
  );

  const adjustStepper = (deltaOrAction: number | 'max' | 'clear') => {
    setSupplyAmount((cur) => computeSupplyStepper(cur, deltaOrAction, maxPurchasable));
    setSupplyStep2(false);
  };

  const confirmLocalSupply = () => {
    if (localSupplyError) return;
    onPlayerAction?.(robot?.inSupplyZone || isPractice ? 'buy-ammo' : 'remote-ammo', clampedSupplyAmount);
    setSupplyStep2(false);
    onModalChange?.('none');
  };

  const confirmRemoteOrder = (order: 'hp' | 'ammo') => {
    if (order === 'hp') {
      if (remoteHpError) return;
      onPlayerAction?.('buy-hp', remoteHpRestoreAmount);
    } else {
      if (remoteAmmoError) return;
      onPlayerAction?.('remote-ammo', REMOTE_AMMO_AMOUNT);
    }
    setRemotePending(null);
    onModalChange?.('none');
  };

  // Official Keyboard Shortcuts (MainWindow.Popups.cs):
  // - O-key Supply: Enter -> Step 2, Y/Enter -> Confirm, N -> Back, Esc -> Close
  // - H-key Remote: Ctrl+1 -> HP, Ctrl+2 -> 17mm Ammo, Y/Enter -> Confirm, N -> Back, Esc -> Close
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
      } else if (e.code === 'Enter' && !localSupplyError) {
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
        if (!remoteHpError) setRemotePending('hp');
      } else if (e.ctrlKey && (e.code === 'Digit2' || e.code === 'Numpad2')) {
        e.preventDefault();
        if (!remoteAmmoError) setRemotePending('ammo');
      }
      return;
    }

    if (showRespawnModal) {
      if (e.code === 'KeyY') {
        e.preventDefault();
        if (isDeadOverlay && respawnReady) {
          onPlayerAction?.('confirm-respawn');
          onModalChange?.('none');
        } else if (!isDeadOverlay && canBuyImmediateRespawn) {
          onPlayerAction?.('buy-respawn');
          onModalChange?.('none');
        }
      } else if (e.code === 'F1' && canBuyImmediateRespawn) {
        e.preventDefault();
        onPlayerAction?.('buy-respawn');
        onModalChange?.('none');
      } else if (e.code === 'KeyN' && !isDeadOverlay) {
        e.preventDefault();
        onModalChange?.('none');
      }
    }
  };

  useEffect(() => {
    if (activeModal === 'none' && !showRespawnModal) return;
    const onKeyDown = (e: KeyboardEvent) => modalKeyHandlerRef.current(e);
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeModal, showRespawnModal]);

  return (
    <>
      {/* Left-Middle Power Rune F-Key Hold Panel + Practice Toggle + 5-Group Large Rune Table */}
      <PowerRuneHudCluster
        snapshot={snapshot}
        robot={robot}
        viewerTeam={viewerTeam}
        externalHoldProgress={externalHoldProgress}
        largeRuneDetails={largeRuneDetails}
        onTrigger={() => onPlayerAction?.('trigger-power-rune')}
        onSelectPracticeRune={onSelectPracticeRune}
        hudScale={hudScale}
      />

      {/* 6-second Remote Delivery Countdown Banner */}
      {pendingDelivery && pendingDelivery.remainingSeconds > 0 && (
        <DeliveryCountdownBanner delivery={pendingDelivery} hudScale={hudScale} />
      )}

      {/* O-Key: Official 17mm Supply Ammo Modal */}
      {activeModal === 'ammo' && (
        <div className="pointer-events-auto fixed inset-0 z-40 flex items-center justify-center bg-[#050A12]/44 p-4 backdrop-blur-[2px]">
          <TacticalChamferModal
            width={516}
            accentColor="#3CC8E8"
            borderColor="rgba(138, 168, 196, 0.44)"
            ariaLabel={`${caliberLabel} 补给兑换`}
            dataAttr="supply-ammo"
          >
            <div className="flex flex-col gap-[12px]">
              {/* Header */}
              <div className="flex items-center justify-between">
                <h2 className="text-[17px] font-bold text-[#F4F8FC]">
                  {caliberLabel} 补给兑换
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

              {/* Center Inventory / Available Readout */}
              <div className="flex flex-col items-center gap-[5px]">
                <div className="flex items-center gap-[10px]">
                  <span className="h-px w-[42px] bg-[#465D78]" />
                  <span className="text-[12.2px] text-[#A2B8CE]">允许发弹量 · 已有 / 可兑换</span>
                  <span className="h-px w-[42px] bg-[#465D78]" />
                </div>
                <div className="font-mono text-[26px] font-black leading-tight text-white">
                  {robot ? `${robot.ammoRemaining} / ${maxPurchasable}` : '未登录机器人'}
                </div>
                <div
                  className="text-[12.5px] font-semibold"
                  style={{ color: localSupplyError ? '#FFDA65' : '#7CE6FC' }}
                >
                  {localSupplyError ?? '确认后立即发放允许发弹量'}
                </div>
              </div>

              {/* Exact 9-Column Official Stepper Row (-100 -50 -20 -10 [ 50 发 ] +10 +20 +50 +100) */}
              <div className="grid grid-cols-[auto_auto_auto_auto_1fr_auto_auto_auto_auto] items-center gap-[3px]">
                {[-100, -50, -20, -10].map((delta) => (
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
                    {clampedSupplyAmount} 发
                  </span>
                </div>
                {[10, 20, 50, 100].map((delta) => (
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

              {/* Step 1 Actions OR Step 2 Official Y/N Confirmation */}
              {!supplyStep2 ? (
                <div className="flex items-center justify-between gap-3 pt-1">
                  <div className="flex flex-col">
                    <span className="text-[15px] font-bold leading-tight text-[#F6C84C]">
                      消耗 {clampedSupplyAmount} 金币
                    </span>
                    <span className="mt-0.5 font-mono text-[10.8px] text-[#7E96B2]">
                      金币 {teamGold} · 剩余配额 {quota.remaining}/{quota.total}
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
                      disabled={Boolean(localSupplyError)}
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
                    此次兑换将消耗 {clampedSupplyAmount} 金币，请确认是否兑换 {clampedSupplyAmount} 发 {caliberCompact} 弹丸？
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

      {/* H-Key: 1:1 Official 2-Card Remote Exchange Modal (Ctrl+1 HP | Ctrl+2 17mm/42mm Ammo) */}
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
              {/* Header + Out-of-Combat Status */}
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
                  style={{ color: remoteAmmoError && remoteHpError ? '#FFCE65' : '#6AF09E' }}
                >
                  {remoteCommonError ?? `脱战就绪 · 可远程兑换（队伍金币 ${teamGold}）`}
                </div>
              </div>

              <div className="h-px bg-[#324860]" />

              {/* Step 1: Official 2-Card Selection Grid OR Step 2 Y/N Confirmation */}
              {!remotePending ? (
                <div className="grid grid-cols-2 gap-3.5">
                  {/* Card 1: Ctrl+1 远程兑换 60% 血量 */}
                  <button
                    type="button"
                    disabled={Boolean(remoteHpError)}
                    onClick={() => setRemotePending('hp')}
                    className="flex flex-col items-center gap-[7px] rounded-[4px] border border-[#4C6D8A] bg-[#182230]/85 px-3.5 py-3.5 transition hover:border-emerald-400/70 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <span className="flex h-[42px] w-[42px] items-center justify-center rounded-full border border-[#36D97C]/65 bg-[#36D97C]/16 text-[24px] font-black text-[#66F09A]">
                      +
                    </span>
                    <span className="text-[14.5px] font-bold text-[#F0F6FC]">
                      60%血量 (+{remoteHpRestoreAmount})
                    </span>
                    <span className="font-mono text-[12.5px] font-semibold text-[#F6C84C]">
                      {remoteHpCost} 金币
                    </span>
                    <span className="rounded-[3px] border border-[#52789A] bg-[#121A26]/70 px-2.5 py-0.5 font-mono text-[11.2px] font-bold text-[#6AF09E]">
                      CTRL + 1
                    </span>
                  </button>

                  {/* Card 2: Ctrl+2 远程兑换 17mm/42mm 发弹量 */}
                  <button
                    type="button"
                    disabled={Boolean(remoteAmmoError)}
                    onClick={() => setRemotePending('ammo')}
                    className="flex flex-col items-center gap-[7px] rounded-[4px] border border-[#4C6D8A] bg-[#182230]/85 px-3.5 py-3.5 transition hover:border-sky-400/70 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <span className="flex h-[42px] w-[42px] items-center justify-center rounded-full border border-[#38C8E8]/65 bg-[#38C8E8]/16 font-mono text-[16px] font-black text-[#7CE6FC]">
                      {isHero ? '42' : '17'}
                    </span>
                    <span className="text-[14.5px] font-bold text-[#F0F6FC]">
                      {caliberCompact}弹丸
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
                      ? `是否消耗 ${remoteHpCost} 金币，远程兑换 60% 血量回复？`
                      : `是否消耗 ${REMOTE_AMMO_COST} 金币，远程兑换 ${REMOTE_AMMO_AMOUNT} 发 ${caliberCompact} 弹丸？`}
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

      {/* Official RespawnCard (1:1 OfficialArenaHudView.axaml RespawnCard) */}
      {showRespawnModal && (
        <div className="pointer-events-auto fixed inset-0 z-40 flex items-center justify-center bg-[#080C12]/55 p-4 backdrop-blur-[2px]">
          <TacticalChamferModal
            width={496}
            accentColor="#36D97C"
            borderColor="rgba(54, 217, 124, 0.48)"
            ariaLabel="复活确认"
            dataAttr="respawn-card"
          >
            <div className="flex flex-col gap-[16px]">
              {/* Title & Countdown */}
              <div className="flex items-center justify-center gap-2.5">
                <span className="text-[22px] font-bold text-[#F4F8FC]">
                  {respawnReady ? '复活读条完成' : '复活中'}
                </span>
                {!respawnReady && (
                  <span className="font-mono text-[22px] font-black text-[#48E89A]">
                    {Math.ceil(respawnRemaining)}s
                  </span>
                )}
              </div>

              {/* Sleek Full-Width Revival Progress Bar */}
              <div className="h-[10px] w-full rounded-[4px] bg-[#1D2A38] p-[1px]">
                <div
                  className="h-full rounded-[3px] bg-[#36D97C] transition-[width] duration-150"
                  style={{ width: `${respawnPct.toFixed(1)}%` }}
                />
              </div>

              {/* Dual Action Buttons: 立即复活(F1) | 免费复活(Y) */}
              <div className="grid grid-cols-2 gap-3.5">
                {is7v7 && (
                  <button
                    type="button"
                    disabled={!canBuyImmediateRespawn}
                    onClick={() => {
                      onPlayerAction?.('buy-respawn');
                      onModalChange?.('none');
                    }}
                    className="h-[40px] rounded-[4px] border border-[#D8A73C] bg-[#36280E] px-3 text-[13.5px] font-bold text-[#FFE599] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-42"
                  >
                    {respawnCost} 金币 · 立即复活 (F1)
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
                  className={`h-[40px] rounded-[4px] border border-[#3AD684] bg-[#18382C] px-3 text-[13.5px] font-bold text-[#E8FFF4] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-42 ${is7v7 ? '' : 'col-span-2'}`}
                >
                  {timedRespawn ? '免费复活 (Y)' : '确认复活 (Y)'}
                </button>
              </div>

              {/* Official TIPS Footer */}
              <div className="flex items-start gap-2.5 rounded-[4px] border border-[#334A62] bg-[#182434]/35 px-3 py-2.5">
                <span className="mt-0.5 shrink-0 rounded-[3px] bg-[#E88A2E] px-1.5 py-0.5 text-[10.5px] font-black text-[#10141B]">
                  TIPS
                </span>
                <div className="flex flex-1 flex-col gap-0.5 text-[11.5px] text-[#B4C6DA]">
                  <span>
                    {is7v7
                      ? '免费复活后进入虚弱与无敌状态，返回己方补给/前哨/基地解除'
                      : '免费复活后进入虚弱与无敌状态，返回己方补给区解除'}
                  </span>
                  {is7v7 && <span>立即复活后满血，无敌 3 秒，底盘功率翻倍 4 秒</span>}
                </div>
                {!isDeadOverlay && (
                  <button
                    type="button"
                    onClick={() => onModalChange?.('none')}
                    className="shrink-0 rounded border border-slate-500/60 bg-slate-800/80 px-2 py-0.5 text-[11px] font-semibold text-slate-200 hover:bg-slate-700"
                  >
                    关闭 (N)
                  </button>
                )}
              </div>
            </div>
          </TacticalChamferModal>
        </div>
      )}
    </>
  );
}
