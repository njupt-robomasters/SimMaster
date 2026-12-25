import React, { useEffect, useRef, useState } from 'react';
import { Crosshair, Flag, HeartPulse, Home, RotateCcw, Shield, Trophy, Zap } from 'lucide-react';
import type { MatchRobotSnapshot, MatchSnapshot, TeamSide } from '@/contracts';
import { MatchStage } from '@/contracts';
import {
  formatMatchClock,
  getRobotNumber,
  getRobotRoleLabel,
  getRobotShortCode,
  getWinReasonInfo,
  hasOfficial7v7Props,
} from './hudUtils';

export interface SettlementOverlayProps {
  snapshot: MatchSnapshot;
  viewerTeam: TeamSide;
  /** Optional stage override (1 = dramatic banner, 2 = stats panel) */
  stageOverride?: 1 | 2;
  onRematch?: () => void;
  onReturnToLobby?: () => void;
}

interface BurstPalette {
  highlight: string;
  body: string;
  shadow: string;
  mist: string;
}

const BURST_RED: BurstPalette = {
  highlight: '#FFB88C',
  body: '#EC3432',
  shadow: '#780A20',
  mist: '#D8302A',
};

const BURST_BLUE: BurstPalette = {
  highlight: '#94F0FF',
  body: '#1492EE',
  shadow: '#0C2B7A',
  mist: '#148CE6',
};

const BURST_STEEL: BurstPalette = {
  highlight: '#E2ECF6',
  body: '#748496',
  shadow: '#253344',
  mist: '#687686',
};

function getOutcomeHeadline(
  winnerTeam: 0 | 1 | 2,
  viewerTeam: TeamSide,
  isAborted: boolean,
): { titleZh: string; titleEn: string; palette: BurstPalette } {
  if (isAborted) {
    return { titleZh: '比赛中止', titleEn: 'ABORTED', palette: BURST_STEEL };
  }
  if (winnerTeam === 0) {
    return { titleZh: '平局', titleEn: 'DRAW', palette: BURST_STEEL };
  }
  const winnerSide = winnerTeam === 1 ? 'red' : 'blue';
  const palette = winnerSide === 'red' ? BURST_RED : BURST_BLUE;
  if (viewerTeam === 'spectator') {
    return winnerSide === 'red'
      ? { titleZh: '红方胜利', titleEn: 'RED VICTORY', palette }
      : { titleZh: '蓝方胜利', titleEn: 'BLUE VICTORY', palette };
  }
  return viewerTeam === winnerSide
    ? { titleZh: '胜利', titleEn: 'VICTORY', palette }
    : { titleZh: '失败', titleEn: 'DEFEAT', palette: BURST_STEEL };
}

function SettlementBurstCanvas({
  titleZh,
  titleEn,
  reasonZh,
  reasonEn,
  palette,
  showWings,
  elapsedSec,
}: {
  titleZh: string;
  titleEn: string;
  reasonZh: string;
  reasonEn: string;
  palette: BurstPalette;
  showWings: boolean;
  elapsedSec: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = canvas.clientWidth || window.innerWidth;
    const cssH = canvas.clientHeight || window.innerHeight;
    canvas.width = Math.max(1, Math.round(cssW * dpr));
    canvas.height = Math.max(1, Math.round(cssH * dpr));

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    // Subtle dark vignette backdrop
    ctx.fillStyle = 'rgba(4, 9, 16, 0.80)';
    ctx.fillRect(0, 0, cssW, cssH);

    const scale = Math.min(cssW / 1920, cssH / 1080);
    ctx.save();
    ctx.translate(cssW * 0.5, cssH * 0.5 - 24 * scale);
    ctx.scale(scale, scale);

    // Expanding radial mist & sparks
    const expansion = 1 - Math.exp(-elapsedSec * 5);
    const cloud = ctx.createRadialGradient(0, 0, 40, 0, 0, 960 * (0.35 + 0.65 * expansion));
    cloud.addColorStop(0, palette.mist);
    cloud.addColorStop(0.5, `${palette.mist}70`);
    cloud.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = cloud;
    ctx.beginPath();
    ctx.ellipse(0, 0, 1280, 620, 0, 0, Math.PI * 2);
    ctx.fill();

    // Rays & sparks (deterministic golden-angle spiral)
    for (let i = 0; i < 96; i++) {
      const angle = i * 2.3999632;
      const dx = Math.cos(angle);
      const dy = Math.sin(angle) * 0.58;
      const r = 220 + ((i * 53 + elapsedSec * 240) % 660);
      const alpha = Math.max(0, Math.min(0.85, (920 - r) / 680));
      ctx.globalAlpha = alpha;
      if (i % 3 === 0) {
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.moveTo(dx * r, dy * r);
        ctx.lineTo(dx * (r + 36 + (i % 5) * 18), dy * (r + 36 + (i % 5) * 18));
        ctx.stroke();
      } else {
        ctx.fillStyle = i % 2 === 0 ? '#FFFFFF' : palette.highlight;
        ctx.beginPath();
        ctx.arc(dx * r, dy * r, 2.5 + (i % 3), 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;

    // Crest Shield + Wings
    const zoom = 1 - Math.cos(elapsedSec * 10) * Math.exp(-elapsedSec * 5.8) * 0.42;
    ctx.save();
    ctx.scale(zoom, zoom);

    const enamel = ctx.createLinearGradient(0, -260, 0, 260);
    enamel.addColorStop(0, palette.body);
    enamel.addColorStop(1, palette.shadow);

    if (showWings) {
      const wp = Math.max(0.1, Math.min(1, 1 - Math.exp(-elapsedSec * 8)));
      for (const sign of [-1, 1]) {
        ctx.save();
        ctx.scale(sign * wp, 1);
        ctx.beginPath();
        ctx.moveTo(148, -92);
        ctx.lineTo(284, -137);
        ctx.lineTo(469, -137);
        ctx.lineTo(388, -36);
        ctx.lineTo(178, 54);
        ctx.closePath();
        ctx.fillStyle = enamel;
        ctx.fill();
        ctx.strokeStyle = palette.highlight;
        ctx.lineWidth = 4;
        ctx.stroke();
        ctx.restore();
      }
    }

    // Center shield
    ctx.beginPath();
    ctx.moveTo(0, -240);
    ctx.lineTo(212, -142);
    ctx.lineTo(178, 98);
    ctx.lineTo(0, 232);
    ctx.lineTo(-178, 98);
    ctx.lineTo(-212, -142);
    ctx.closePath();
    ctx.fillStyle = enamel;
    ctx.fill();
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 5;
    ctx.stroke();

    // Inner beveled shield
    ctx.beginPath();
    ctx.moveTo(0, -206);
    ctx.lineTo(178, -120);
    ctx.lineTo(148, 80);
    ctx.lineTo(0, 194);
    ctx.lineTo(-148, 80);
    ctx.lineTo(-178, -120);
    ctx.closePath();
    ctx.strokeStyle = palette.highlight;
    ctx.lineWidth = 2.5;
    ctx.stroke();

    // Dramatic Headline Text
    ctx.fillStyle = 'rgba(7,11,18,0.85)';
    ctx.font = '900 128px "Microsoft YaHei", "PingFang SC", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(titleZh, 5, 10);

    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(titleZh, 0, 0);

    ctx.font = '800 32px "Consolas", "Cascadia Mono", monospace';
    ctx.fillStyle = palette.highlight;
    ctx.fillText(titleEn, 0, 88);

    ctx.restore();

    // Win reason plaque
    const plaqueAlpha = Math.max(0, Math.min(1, (elapsedSec - 0.16) * 4.5));
    ctx.globalAlpha = plaqueAlpha;
    ctx.fillStyle = 'rgba(9, 16, 27, 0.90)';
    ctx.strokeStyle = 'rgba(142, 168, 196, 0.55)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(-380, 268, 760, 74, 6);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#F6DC96';
    ctx.font = '700 28px "Microsoft YaHei", "PingFang SC", sans-serif';
    ctx.fillText(reasonZh, 0, 294);
    ctx.fillStyle = '#B4C6DA';
    ctx.font = '600 18px "Consolas", "Cascadia Mono", sans-serif';
    ctx.fillText(reasonEn, 0, 323);

    ctx.globalAlpha = 1;
    ctx.restore();
  }, [elapsedSec, palette, reasonEn, reasonZh, showWings, titleEn, titleZh]);

  return <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full" />;
}

interface StatComparisonRow {
  label: string;
  red: number;
  blue: number;
  icon: React.ReactNode;
}

function RobotStatRow({
  robot,
  maxDamage,
  alignRight,
}: {
  robot: MatchRobotSnapshot;
  maxDamage: number;
  alignRight: boolean;
}) {
  const isRed = robot.team === 'red';
  const color = isRed ? '#E63946' : '#00B4D8';
  const barPct = maxDamage > 0 ? Math.max(2, Math.min(100, (robot.damageDealt / maxDamage) * 100)) : 0;
  return (
    <div
      className={`flex items-center gap-2 rounded bg-slate-900/60 px-2 py-1.5 ${alignRight ? 'flex-row-reverse text-right' : ''}`}
    >
      <div
        className="flex h-9 w-9 shrink-0 flex-col items-center justify-center rounded-full border-2 text-[10px] font-black text-white"
        style={{ borderColor: color, background: '#1A2433' }}
      >
        <span>{getRobotShortCode(robot.robotId)}</span>
        <span className="text-[8px] font-normal text-amber-200">L{robot.level}</span>
      </div>
      <div className="min-w-0 flex-1">
        <div
          className={`flex items-baseline justify-between gap-2 text-xs ${alignRight ? 'flex-row-reverse' : ''}`}
        >
          <span className="font-semibold text-slate-200">
            {getRobotRoleLabel(robot.robotId)} #{getRobotNumber(robot.robotId)}
          </span>
          <span className="font-mono text-[11px] font-bold text-white">
            {robot.damageDealt} <span className="text-[10px] text-slate-400">({robot.kills}K)</span>
          </span>
        </div>
        <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
          <div
            className={`h-full ${alignRight ? 'ml-auto' : ''}`}
            style={{
              width: `${barPct.toFixed(1)}%`,
              background: '#7DF9EE',
              boxShadow: '0 0 6px rgba(92,255,236,0.55)',
            }}
          />
        </div>
      </div>
    </div>
  );
}

export function SettlementOverlay({
  snapshot,
  viewerTeam,
  stageOverride,
  onRematch,
  onReturnToLobby,
}: SettlementOverlayProps) {
  const [elapsedSec, setElapsedSec] = useState(0);
  const startMsRef = useRef<number | null>(null);

  const isSettled = snapshot.stage === MatchStage.Settlement;

  useEffect(() => {
    if (!isSettled || stageOverride !== undefined) {
      startMsRef.current = null;
      setElapsedSec(0);
      return;
    }
    startMsRef.current = performance.now();
    let rafId = 0;
    const tick = () => {
      if (startMsRef.current === null) return;
      const t = (performance.now() - startMsRef.current) / 1000;
      setElapsedSec(t);
      if (t < 2.75) {
        rafId = window.requestAnimationFrame(tick);
      }
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isSettled, snapshot.resetSequence, stageOverride]);

  if (!isSettled && stageOverride === undefined) return null;

  const reason = getWinReasonInfo(snapshot.winReasonCode);
  const outcome = getOutcomeHeadline(snapshot.winnerTeam, viewerTeam, reason.isAborted);

  const effectiveTime = stageOverride === 1 ? 1.05 : stageOverride === 2 ? 3.0 : elapsedSec;
  const panelFade = Math.max(0, Math.min(1, (effectiveTime - 2.32) / 0.32));
  const showBurst = panelFade < 1;
  const showPanel = panelFade > 0;

  const redRobots = snapshot.robots.filter((r) => r.team === 'red');
  const blueRobots = snapshot.robots.filter((r) => r.team === 'blue');
  const maxDamage = Math.max(1, ...snapshot.robots.map((r) => r.damageDealt));

  const redDamage = redRobots.reduce((s, r) => s + r.damageDealt, 0);
  const blueDamage = blueRobots.reduce((s, r) => s + r.damageDealt, 0);
  const redKills = redRobots.reduce((s, r) => s + r.kills, 0);
  const blueKills = blueRobots.reduce((s, r) => s + r.kills, 0);
  const redLivingHp = redRobots.filter((r) => r.isAlive).reduce((s, r) => s + Math.max(0, r.hp), 0);
  const blueLivingHp = blueRobots.filter((r) => r.isAlive).reduce((s, r) => s + Math.max(0, r.hp), 0);
  const redShots = redRobots.reduce((s, r) => s + Math.max(0, r.ammoReserve), 0);
  const blueShots = blueRobots.reduce((s, r) => s + Math.max(0, r.ammoReserve), 0);

  const rows: StatComparisonRow[] = [];
  if (hasOfficial7v7Props(snapshot.arenaId)) {
    rows.push(
      { label: '基地血量', red: snapshot.redBaseHp, blue: snapshot.blueBaseHp, icon: <Shield className="h-3.5 w-3.5" /> },
      { label: '前哨站血量', red: snapshot.redOutpostHp, blue: snapshot.blueOutpostHp, icon: <Flag className="h-3.5 w-3.5" /> },
      { label: '控制区得分', red: snapshot.redControl, blue: snapshot.blueControl, icon: <Trophy className="h-3.5 w-3.5" /> },
    );
  } else if (snapshot.arenaId === 'rmul2027_3v3') {
    rows.push({
      label: '胜利点 / 控制分',
      red: snapshot.redControl,
      blue: snapshot.blueControl,
      icon: <Trophy className="h-3.5 w-3.5" />,
    });
  } else if (snapshot.arenaId === 'rmul2027_1v1') {
    rows.push({
      label: '备弹 / 发射统计',
      red: redShots,
      blue: blueShots,
      icon: <Zap className="h-3.5 w-3.5" />,
    });
  }
  rows.push(
    { label: '总伤害', red: redDamage, blue: blueDamage, icon: <Zap className="h-3.5 w-3.5" /> },
    { label: '击杀数', red: redKills, blue: blueKills, icon: <Crosshair className="h-3.5 w-3.5" /> },
    { label: '存活总血量', red: redLivingHp, blue: blueLivingHp, icon: <HeartPulse className="h-3.5 w-3.5" /> },
  );

  return (
    <div className="pointer-events-auto fixed inset-0 z-50 flex items-center justify-center overflow-hidden bg-[#02070E]/65">
      {/* Stage 1: Dramatic Crest Burst */}
      {showBurst && (
        <div className="absolute inset-0" style={{ opacity: 1 - panelFade }}>
          <SettlementBurstCanvas
            titleZh={outcome.titleZh}
            titleEn={outcome.titleEn}
            reasonZh={reason.labelZh}
            reasonEn={reason.labelEn}
            palette={outcome.palette}
            showWings={!reason.isAborted && snapshot.winnerTeam !== 0}
            elapsedSec={effectiveTime}
          />
        </div>
      )}

      {/* Stage 2: Full Stats Breakdown Card */}
      {showPanel && (
        <div
          className="relative mx-4 flex max-h-[92vh] w-full max-w-[1040px] flex-col overflow-y-auto rounded-[6px] border-x-[3px] border-y border-y-slate-500/40 p-5 text-slate-100 shadow-2xl"
          style={{
            opacity: panelFade,
            transform: `translateY(${((1 - panelFade) * 20).toFixed(1)}px)`,
            background:
              'linear-gradient(180deg, rgba(30,40,52,0.95) 0%, rgba(13,19,28,0.96) 40%, rgba(3,7,10,0.96) 100%)',
            borderLeftColor: '#EF524C',
            borderRightColor: '#54BFFF',
          }}
          role="dialog"
          aria-label="比赛结算统计"
        >
          {/* Header Row */}
          <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-4">
            <div className="flex items-center justify-end gap-4">
              {!reason.isAborted && snapshot.winnerTeam === 1 && (
                <span className="font-mono text-2xl font-black italic tracking-wider text-amber-200 drop-shadow-[0_0_12px_rgba(255,191,80,0.65)] sm:text-3xl">
                  WINNER
                </span>
              )}
              <span className="font-mono text-5xl font-black text-[#FF625B] sm:text-6xl">
                {snapshot.redScore}
              </span>
            </div>

            <div className="flex flex-col items-center">
              <span className="rounded-full bg-white px-4 py-0.5 text-xs font-black text-slate-900">
                Round {Math.max(1, snapshot.currentRound)}/{Math.max(1, snapshot.totalRounds)}
              </span>
              <span className="mt-1 text-[11px] text-slate-400">比赛时长</span>
              <span className="font-mono text-2xl font-black text-white">
                {formatMatchClock(snapshot.elapsedSeconds)}
              </span>
            </div>

            <div className="flex items-center justify-start gap-4">
              <span className="font-mono text-5xl font-black text-[#56C3FF] sm:text-6xl">
                {snapshot.blueScore}
              </span>
              {!reason.isAborted && snapshot.winnerTeam === 2 && (
                <span className="font-mono text-2xl font-black italic tracking-wider text-amber-200 drop-shadow-[0_0_12px_rgba(255,191,80,0.65)] sm:text-3xl">
                  WINNER
                </span>
              )}
            </div>
          </div>

          {/* Win Reason Divider */}
          <div className="my-3 flex items-center gap-3">
            <div className="h-px flex-1 bg-slate-600/60" />
            <div className="text-center">
              <div className="text-sm font-bold text-[#F6DC96]">{reason.labelZh}</div>
              <div className="font-mono text-[11px] text-slate-400">{reason.labelEn}</div>
            </div>
            <div className="h-px flex-1 bg-slate-600/60" />
          </div>

          {/* Stats Breakdown Grid */}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-[240px_1fr_240px]">
            {/* Red Roster */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-bold uppercase tracking-wider text-rose-300">
                红方机器人战绩
              </div>
              {redRobots.map((r) => (
                <RobotStatRow key={r.robotId} robot={r} maxDamage={maxDamage} alignRight={false} />
              ))}
            </div>

            {/* Center Team Comparison Bars */}
            <div className="space-y-3">
              {rows.map((row) => {
                const maxVal = Math.max(1, row.red, row.blue);
                const rPct = row.red > 0 ? Math.max(3, (row.red / maxVal) * 100) : 0;
                const bPct = row.blue > 0 ? Math.max(3, (row.blue / maxVal) * 100) : 0;
                return (
                  <div key={row.label} className="space-y-1">
                    <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3">
                      <span
                        className="text-right font-mono text-lg font-bold"
                        style={{
                          color: row.red > row.blue ? '#FFFFFF' : row.red < row.blue ? '#7E8E9E' : '#E4EEF8',
                        }}
                      >
                        {row.red}
                      </span>
                      <div className="flex items-center gap-1 text-xs font-semibold text-slate-300">
                        {row.icon}
                        <span>{row.label}</span>
                      </div>
                      <span
                        className="text-left font-mono text-lg font-bold"
                        style={{
                          color: row.blue > row.red ? '#FFFFFF' : row.blue < row.red ? '#7E8E9E' : '#E4EEF8',
                        }}
                      >
                        {row.blue}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div className="h-1.5 overflow-hidden bg-[#30474E]">
                        <div
                          className="ml-auto h-full bg-[#7DF9EE]"
                          style={{ width: `${rPct.toFixed(1)}%` }}
                        />
                      </div>
                      <div className="h-1.5 overflow-hidden bg-[#30474E]">
                        <div
                          className="h-full bg-[#7DF9EE]"
                          style={{ width: `${bPct.toFixed(1)}%` }}
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Blue Roster */}
            <div className="space-y-1.5">
              <div className="text-right text-[11px] font-bold uppercase tracking-wider text-sky-300">
                蓝方机器人战绩
              </div>
              {blueRobots.map((r) => (
                <RobotStatRow key={r.robotId} robot={r} maxDamage={maxDamage} alignRight />
              ))}
            </div>
          </div>

          {/* Action Buttons */}
          <div className="mt-5 flex flex-wrap items-center justify-center gap-3 border-t border-slate-600/40 pt-4">
            <button
              type="button"
              onClick={onRematch}
              className="inline-flex items-center gap-2 rounded-[4px] border border-sky-400/80 bg-sky-600/85 px-5 py-2 text-sm font-bold text-white transition hover:bg-sky-500"
            >
              <RotateCcw className="h-4 w-4" />
              再来一局
            </button>
            <button
              type="button"
              onClick={onReturnToLobby}
              className="inline-flex items-center gap-2 rounded-[4px] border border-slate-500/70 bg-slate-800/90 px-5 py-2 text-sm font-bold text-slate-100 transition hover:bg-slate-700"
            >
              <Home className="h-4 w-4" />
              返回大厅
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
