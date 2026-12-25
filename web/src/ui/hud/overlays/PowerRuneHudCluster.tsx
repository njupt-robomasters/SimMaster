import React, { useEffect, useRef, useState } from 'react';
import type { MatchRobotSnapshot, MatchSnapshot, TeamSide } from '@/contracts';
import { MatchStage } from '@/contracts';
import type { LargeRuneScoreState } from '../hudTypes';
import {
  computeLargeRuneTableStats,
  hasOfficial7v7Props,
  type LargeRuneTableStats,
} from '../hudUtils';

const RUNE_HOLD_DURATION_MS = 1000;

export interface PowerRuneHudClusterProps {
  snapshot: MatchSnapshot;
  robot: MatchRobotSnapshot | undefined;
  viewerTeam: TeamSide;
  externalHoldProgress?: number;
  largeRuneDetails?: LargeRuneScoreState | null;
  onTrigger?: () => void;
  onSelectPracticeRune?: (isLarge: boolean) => void;
  hudScale: number;
}

/** Power Rune F-key hold trigger card, standby practice toggle, and 5-group large-rune ring table. */
export function PowerRuneHudCluster({
  snapshot,
  robot,
  viewerTeam,
  externalHoldProgress,
  largeRuneDetails,
  onTrigger,
  onSelectPracticeRune,
  hudScale,
}: PowerRuneHudClusterProps) {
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

  const largeRings = largeRuneDetails?.rings ?? [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const largeStats = computeLargeRuneTableStats(
    largeRings,
    largeRuneDetails?.groups ?? 0,
    largeRuneDetails?.minimumRing ?? 1,
    largeRuneDetails?.blanking ?? false,
  );
  const showLargeTable = Boolean(isLarge && (stage === 1 || largeRuneDetails != null));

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

  const startPointerHold = () => {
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
  };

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
      {/* Practice small/large rune selector */}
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

      {/* F-key hold card + expandable 5-group large-rune table */}
      <div className="flex flex-col gap-[6px]">
        <div
          className="pointer-events-auto relative flex h-[56px] items-center gap-[10px] pl-[10px] pr-[12px]"
          style={{
            width: cardWidth,
            background: 'linear-gradient(180deg, rgba(37,57,78,0.94) 0%, rgba(10,20,33,0.92) 100%)',
            clipPath: 'polygon(0 0, calc(100% - 10px) 0, 100% 10px, 100% 100%, 10px 100%, 0 calc(100% - 10px))',
            border: '1px solid rgba(73,105,131,0.45)',
          }}
        >
          <span className="absolute left-0 top-[1px] h-[40px] w-[2px]" style={{ background: accent }} />
          <span className="absolute left-0 top-0 h-[1.5px] w-[58px]" style={{ background: accent }} />

          <button
            type="button"
            onPointerDown={startPointerHold}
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

        {showLargeTable && <LargeRuneScoreTable stats={largeStats} teamStroke={teamStroke} />}
      </div>
    </div>
  );
}

function LargeRuneScoreTable({
  stats,
  teamStroke,
}: {
  stats: LargeRuneTableStats;
  teamStroke: string;
}) {
  return (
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
      {/* Header: 5-blade windmill icon + average ring / hits / excluded rings */}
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
              {stats.average.toFixed(1)} / {stats.hits}
              <span className="ml-1.5 text-[11px] font-medium text-amber-200/80">
                (总{stats.totalScore})
              </span>
            </span>
          </div>
          <div className="flex items-baseline justify-between">
            <span className="text-[13px] font-medium text-[#93A8BA]">不可命中环数</span>
            <span className="font-mono text-[14px] font-semibold text-white">
              {stats.excludedRingsText}
            </span>
          </div>
        </div>
      </div>

      {/* 5 group rows */}
      <div className="flex flex-col">
        {stats.rows.map((row) => {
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
  );
}
