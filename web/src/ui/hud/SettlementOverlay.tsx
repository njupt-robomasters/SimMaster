import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Crown, RotateCcw } from 'lucide-react';
import type { MatchRobotSnapshot, MatchSnapshot, TeamSide } from '@/contracts';
import { MatchStage } from '@/contracts';
import {
  formatMatchClock,
  getRobotIconUrl,
  getRobotNumber,
  getRobotRoleLabel,
  getRobotShortCode,
  getWinReasonInfo,
  hasOfficial7v7Props,
  resolveSettlementMvpRobotId,
} from './hudUtils';

export interface SettlementOverlayProps {
  snapshot: MatchSnapshot;
  viewerTeam: TeamSide;
  /** Optional stage override (1 = dramatic burst, 2 = stats panel) */
  stageOverride?: 1 | 2;
  /** Whether local user is Host/Admin (or Solo) allowed to reset the match (defaults to true) */
  canManageRoom?: boolean;
  /** Whether currently in a multiplayer room (defaults to false) */
  isMultiplayer?: boolean;
  onRematch?: () => void;
  onClose?: () => void;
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

// Exact SVG comparison icons from SettlementControl.cs
const COMPARISON_ICONS = {
  baseHp: 'M2,21 V3 H6 V7 H10 V3 H14 V7 H18 V3 H22 V21 H15 V15 H9 V21 Z',
  outpostHp:
    'M4,21 H20 M8,21 L11,9 H13 L16,21 M7,15 H17 M8,4 Q4,7 8,10 M16,4 Q20,7 16,10 M4,1 Q-2,7 4,13 M20,1 Q26,7 20,13 M11,7 H13',
  controlPoints: 'M4,23 V2 H13 L15,5 H22 L19,10 22,15 H14 L12,12 H4',
  victoryPoints:
    'M6,3 H18 V9 Q18,15 12,15 Q6,15 6,9 Z M6,5 H2 Q2,11 7,11 M18,5 H22 Q22,11 17,11 M12,15 V21 M6,21 H18',
  shotsFired: 'M4,16 V8 L7,3 10,8 V16 Z M14,16 V8 L17,3 20,8 V16 Z M3,20 H11 M13,20 H21',
  damage: 'M14,1 L4,14 H11 L9,23 20,9 H13 Z',
  kills: 'M3,12 A9,9 0 1 1 21,12 A9,9 0 1 1 3,12 M0,12 H8 M16,12 H24 M12,0 V8 M12,16 V24',
  robotHp:
    'M12,21 L3,12 C-3,4 7,-1 12,6 C17,-1 27,4 21,12 Z M4,12 H9 L11,9 13,15 15,12 H20',
  economy: 'M12,2 A10,10 0 1 1 11.99,2 Z M9,8 H15 M9,12 H14 M10,8 V17',
} as const;

function getOutcomeMeta(
  winnerTeam: 0 | 1 | 2,
  viewerTeam: TeamSide,
  isAborted: boolean,
): { titleZh: string; palette: BurstPalette } {
  if (isAborted) {
    return { titleZh: '主裁判终止比赛', palette: BURST_STEEL };
  }
  if (winnerTeam === 0) {
    return { titleZh: '平局', palette: BURST_STEEL };
  }
  const winnerSide = winnerTeam === 1 ? 'red' : 'blue';
  const viewerWon = viewerTeam === 'spectator' || viewerTeam === winnerSide;
  const palette = !viewerWon
    ? BURST_STEEL
    : winnerSide === 'red'
      ? BURST_RED
      : BURST_BLUE;
  return {
    titleZh: winnerSide === 'red' ? '红方胜利' : '蓝方胜利',
    palette,
  };
}

function drawPolygonPath(
  ctx: CanvasRenderingContext2D,
  pts: ReadonlyArray<[number, number]>,
) {
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.closePath();
}

/**
 * 1:1 port of `SimMaster.Shell.Controls.SettlementBurst` (`09-native-settlement.png`):
 * - WhiteSmoke radiant mist explosion with 210 drifting cloud billows & 260 golden-spiral rays/sparks.
 * - Multi-faceted 3D metallic Shield + Wings + Blade + Feather + Chevron + iconic R Insignia.
 * - Italicized bold white headline with multi-pass dark shadow + bottom dark plaque for win reason.
 */
function SettlementBurstCanvas({
  titleZh,
  reasonZh,
  palette,
  showWings,
  elapsedSec,
}: {
  titleZh: string;
  reasonZh: string;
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

    // Exact WhiteSmoke base matching 09-native-settlement.png!
    ctx.fillStyle = '#F5F5F5';
    ctx.fillRect(0, 0, cssW, cssH);

    const scale = Math.min(cssW / 1920, cssH / 1080);
    if (scale <= 0) return;

    ctx.save();
    ctx.translate(cssW * 0.5, cssH * 0.5 - 28 * scale);
    ctx.scale(scale, scale);

    // Expanding radial mist billows + streaks + horizontal lens flare
    const expansion = 1 - Math.exp(-elapsedSec * 5);
    ctx.save();
    ctx.scale(0.2 + 0.8 * expansion, 0.4 + 0.6 * expansion);

    const cloud = ctx.createRadialGradient(0, 0, 20, 0, 0, 1440);
    cloud.addColorStop(0, palette.mist);
    cloud.addColorStop(0.48, `${palette.mist}96`);
    cloud.addColorStop(1, `${palette.mist}00`);
    ctx.fillStyle = cloud;
    ctx.beginPath();
    ctx.ellipse(0, 0, 1440, 710, 0, 0, Math.PI * 2);
    ctx.fill();

    // 210 golden-angle cloud billows
    for (let i = 0; i < 210; i++) {
      const a = i * 2.3999632;
      const radius = 200 + ((i * 57) % 590) + elapsedSec * (19 + (i % 32));
      const px = radius * Math.cos(a);
      const py = radius * Math.sin(a) * 0.56;
      const sz = 60 + ((i * 43) % 170);
      const op = 0.48 * Math.max(0, Math.min(1, (1000 - radius) / 510));
      if (op <= 0.01) continue;
      ctx.globalAlpha = op;
      const g = ctx.createRadialGradient(px, py, 0, px, py, sz);
      if (i % 4 === 0) {
        g.addColorStop(0, '#FFFFFF');
        g.addColorStop(0.24, 'rgba(255,255,255,0.72)');
        g.addColorStop(1, 'rgba(255,255,255,0)');
      } else {
        g.addColorStop(0, palette.mist);
        g.addColorStop(0.48, `${palette.mist}96`);
        g.addColorStop(1, `${palette.mist}00`);
      }
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.ellipse(px, py, sz, sz * 0.8, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    // 260 radial white streaks & sparks
    ctx.lineWidth = 2;
    for (let i = 0; i < 260; i++) {
      const angle = i * 2.3999632;
      const dx = Math.cos(angle);
      const dy = Math.sin(angle) * 0.58;
      const radius = 240 + ((i * 41 + elapsedSec * 240) % 720);
      const sx = radius * dx;
      const sy = radius * dy;
      const alpha = Math.max(0, Math.min(0.9, (960 - radius) / 710));
      ctx.globalAlpha = alpha;
      if (i % 3 === 0) {
        const len = 16 + (i % 8) * 23;
        ctx.strokeStyle = '#FFFFFF';
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.lineTo(sx + dx * len, sy + dy * len);
        ctx.stroke();
      } else {
        ctx.fillStyle = i % 2 === 0 ? '#FFFFFF' : palette.highlight;
        ctx.beginPath();
        ctx.ellipse(sx, sy, 2 + (i % 4), 2 + (i % 3), 0, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Horizontal blinding white flare band
    ctx.globalAlpha = 0.85;
    const flare = ctx.createRadialGradient(0, 0, 0, 0, 0, 1220);
    flare.addColorStop(0, '#FFFFFF');
    flare.addColorStop(0.24, 'rgba(255,255,255,0.72)');
    flare.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = flare;
    ctx.beginPath();
    ctx.ellipse(0, 0, 1220, 32, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.restore();

    // Multi-faceted 3D Crest + Wings + Chevron + R Insignia (exact SettlementBurst.cs paths)
    const zoom = 1 - Math.cos(elapsedSec * 11) * Math.exp(-elapsedSec * 6) * 0.48;
    ctx.save();
    ctx.scale(zoom, zoom);

    const enamel = ctx.createLinearGradient(0, -266, 0, 260);
    enamel.addColorStop(0, palette.body);
    enamel.addColorStop(1, palette.shadow);

    const metal = ctx.createLinearGradient(0, -266, 0, 260);
    metal.addColorStop(0, '#FFFFFF');
    metal.addColorStop(1, palette.highlight);

    const edgeGrad = ctx.createLinearGradient(0, -266, 0, 260);
    edgeGrad.addColorStop(0, palette.shadow);
    edgeGrad.addColorStop(1, palette.highlight);

    const darkPlaque = 'rgba(9, 16, 27, 0.86)';

    const shieldPts: [number, number][] = [
      [0, -266],
      [234, -158],
      [198, 107],
      [0, 260],
      [-198, 107],
      [-234, -158],
    ];
    const wingPts: [number, number][] = [
      [148, -92],
      [284, -137],
      [469, -137],
      [388, -36],
      [178, 54],
    ];
    const bladePts: [number, number][] = [
      [196, -70],
      [300, -111],
      [406, -111],
      [385, -89],
      [193, -24],
    ];
    const featherPts: [number, number][] = [
      [176, 63],
      [391, -23],
      [344, 34],
      [162, 108],
    ];
    const chevronPts: [number, number][] = [
      [-105, 85],
      [0, 140],
      [105, 85],
      [93, 122],
      [0, 190],
      [-93, 122],
    ];
    const insigniaPart1: [number, number][] = [
      [-59, -181],
      [41, -181],
      [61, -161],
      [54, -124],
      [30, -109],
      [53, -79],
      [15, -79],
      [-16, -128],
      [21, -128],
      [27, -150],
      [-64, -150],
    ];
    const insigniaPart2: [number, number][] = [
      [-44, -138],
      [-14, -138],
      [-28, -79],
      [-60, -79],
    ];

    if (showWings) {
      const wp = Math.max(0.05, Math.min(1, 1 - Math.exp(-elapsedSec * 8.5)));
      for (const sign of [-1, 1]) {
        ctx.save();
        ctx.scale(sign * wp, 1);
        drawPolygonPath(ctx, wingPts);
        ctx.fillStyle = edgeGrad;
        ctx.fill();
        ctx.strokeStyle = metal;
        ctx.lineWidth = 5;
        ctx.stroke();

        drawPolygonPath(ctx, bladePts);
        ctx.fillStyle = enamel;
        ctx.fill();
        ctx.strokeStyle = darkPlaque;
        ctx.lineWidth = 3;
        ctx.stroke();

        drawPolygonPath(ctx, featherPts);
        ctx.fillStyle = enamel;
        ctx.fill();
        ctx.strokeStyle = metal;
        ctx.lineWidth = 5;
        ctx.stroke();

        ctx.beginPath();
        ctx.moveTo(268, -114);
        ctx.lineTo(433, -123);
        ctx.strokeStyle = metal;
        ctx.lineWidth = 5;
        ctx.stroke();
        ctx.restore();
      }
    }

    // Outer shield + beveled facets
    drawPolygonPath(ctx, shieldPts);
    ctx.fillStyle = edgeGrad;
    ctx.fill();
    ctx.strokeStyle = metal;
    ctx.lineWidth = 5;
    ctx.stroke();

    for (const sign of [-1, 1]) {
      ctx.save();
      ctx.scale(sign, 1);
      drawPolygonPath(ctx, [
        [0, -266],
        [234, -158],
        [164, -115],
        [0, -202],
      ]);
      ctx.fillStyle = sign > 0 ? metal : enamel;
      ctx.fill();
      drawPolygonPath(ctx, [
        [198, 107],
        [0, 260],
        [0, 185],
        [146, 78],
      ]);
      ctx.fill();
      drawPolygonPath(ctx, [
        [234, -158],
        [198, 107],
        [146, 78],
        [164, -115],
      ]);
      ctx.fillStyle = sign > 0 ? enamel : metal;
      ctx.fill();
      ctx.restore();
    }

    // Nested inner shields
    ctx.save();
    ctx.scale(0.9, 0.9);
    drawPolygonPath(ctx, shieldPts);
    ctx.fillStyle = edgeGrad;
    ctx.fill();
    ctx.strokeStyle = darkPlaque;
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.scale(0.83, 0.83);
    drawPolygonPath(ctx, shieldPts);
    ctx.fillStyle = enamel;
    ctx.fill();
    ctx.strokeStyle = metal;
    ctx.lineWidth = 5;
    ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.scale(0.74, 0.74);
    drawPolygonPath(ctx, shieldPts);
    ctx.strokeStyle = edgeGrad;
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.restore();

    // Bottom Shield Chevron
    drawPolygonPath(ctx, chevronPts);
    ctx.fillStyle = edgeGrad;
    ctx.fill();
    ctx.strokeStyle = darkPlaque;
    ctx.lineWidth = 3;
    ctx.stroke();

    ctx.save();
    ctx.scale(0.69, 0.69);
    drawPolygonPath(ctx, chevronPts);
    ctx.fillStyle = metal;
    ctx.fill();
    ctx.restore();

    // Iconic RoboMaster R Insignia (3-pass shadow/bevel/metal)
    const drawInsignia = (fill: string | CanvasGradient, stroke?: string, lw = 2) => {
      for (const pts of [insigniaPart1, insigniaPart2]) {
        drawPolygonPath(ctx, pts);
        ctx.fillStyle = fill;
        ctx.fill();
        if (stroke) {
          ctx.strokeStyle = stroke;
          ctx.lineWidth = lw;
          ctx.stroke();
        }
      }
    };
    ctx.save();
    ctx.translate(4, 9);
    drawInsignia(darkPlaque, darkPlaque, 3);
    ctx.restore();
    ctx.save();
    ctx.translate(2, 5);
    drawInsignia(edgeGrad);
    ctx.restore();
    drawInsignia(metal, '#FFFFFF', 2);

    // Dramatic Italicized Headline (skewX -0.15)
    const titleSize = titleZh.length >= 6 ? 106 : 137;
    ctx.save();
    ctx.transform(1, 0, -0.15, 1, 0, 2);
    ctx.font = `900 ${titleSize}px "Microsoft YaHei UI", "PingFang SC", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = darkPlaque;
    for (let yOff = 2; yOff <= 9; yOff += 2) {
      ctx.fillText(titleZh, 3, yOff);
    }
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(titleZh, 0, 0);
    ctx.restore();

    ctx.restore(); // end zoom

    // Bottom Win Reason Plaque (650x54)
    if (reasonZh) {
      const plaqueAlpha = Math.max(0, Math.min(1, (elapsedSec - 0.18) * 5));
      ctx.globalAlpha = plaqueAlpha;
      ctx.fillStyle = darkPlaque;
      ctx.strokeStyle = 'rgba(142, 168, 196, 0.42)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.roundRect(-325, 282, 650, 54, 4);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#FFFFFF';
      ctx.font = '600 27px "Microsoft YaHei UI", "PingFang SC", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(reasonZh, 0, 309);
      ctx.globalAlpha = 1;
    }

    ctx.restore();
  }, [elapsedSec, palette, reasonZh, showWings, titleZh]);

  return <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full" />;
}

function RobotSettlementRow({
  robot,
  maxDamage,
  isMvp,
  alignRight,
}: {
  robot: MatchRobotSnapshot;
  maxDamage: number;
  isMvp: boolean;
  alignRight: boolean;
}) {
  const [iconErr, setIconErr] = useState(false);
  const isRed = robot.team === 'red';
  const teamCol = isRed ? '#FF625B' : '#56C3FF';
  const barPct =
    maxDamage > 0 && robot.damageDealt > 0
      ? Math.max(3, Math.min(100, (robot.damageDealt / maxDamage) * 100))
      : 0;
  const estHits = Math.max(robot.kills, Math.round(robot.damageDealt / 20));

  return (
    <div
      className={`flex items-center gap-3 rounded-[4px] px-2 py-1.5 ${alignRight ? 'flex-row-reverse text-right' : ''}`}
      style={{
        background: isMvp ? 'rgba(244, 196, 97, 0.10)' : 'rgba(15, 22, 34, 0.55)',
        border: isMvp ? '1px solid rgba(244, 196, 97, 0.55)' : '1px solid rgba(71, 85, 105, 0.25)',
      }}
    >
      {/* Official Shield-Crown Circular Badge matching SettlementControl.axaml Badge */}
      <div className="relative flex h-[62px] w-[54px] shrink-0 items-center justify-center">
        <div
          className="flex h-[48px] w-[48px] items-center justify-center overflow-hidden rounded-full border-2 bg-[#243142]"
          style={{ borderColor: teamCol }}
        >
          {!iconErr ? (
            <img
              src={getRobotIconUrl(robot.robotId)}
              alt={getRobotShortCode(robot.robotId)}
              onError={() => setIconErr(true)}
              className="h-9 w-9 object-contain"
            />
          ) : (
            <span className="text-xs font-bold text-slate-200">
              {getRobotRoleLabel(robot.robotId)}
            </span>
          )}
        </div>
        {/* Top Level Shield */}
        {!robot.hasCustomPerformanceOverride && (
          <div
            className="absolute -top-0.5 left-1/2 flex h-[18px] w-[26px] -translate-x-1/2 items-center justify-center font-mono text-[10.5px] font-black text-[#121821]"
            style={{
              background: teamCol,
              clipPath: 'polygon(0 0, 100% 0, 88% 68%, 50% 100%, 12% 68%)',
            }}
          >
            {robot.level}
          </div>
        )}
        {/* Bottom Short Code Pill */}
        <span className="absolute -bottom-0.5 left-1/2 -translate-x-1/2 rounded-full bg-[#08101B]/95 px-2 py-0.2 font-mono text-[10.5px] font-bold text-white">
          {getRobotShortCode(robot.robotId)}
        </span>
      </div>

      {/* Damage + Hits/Kills/HP + Glowing Meter */}
      <div className="min-w-0 flex-1">
        <div
          className={`flex items-center justify-between gap-1.5 ${alignRight ? 'flex-row-reverse' : ''}`}
        >
          <div className={`flex items-center gap-1.5 ${alignRight ? 'flex-row-reverse' : ''}`}>
            <span className="font-mono text-[18px] font-bold leading-none text-white">
              {robot.damageDealt}
            </span>
            {isMvp && (
              <span className="inline-flex items-center gap-0.5 rounded-[2px] bg-amber-400 px-1 py-[1px] font-mono text-[9.5px] font-black text-slate-950">
                <Crown className="h-2.5 w-2.5" />
                MVP
              </span>
            )}
          </div>
          <span className="font-mono text-[10.5px] text-slate-400">
            {robot.kills}杀 · {estHits}中 · {Math.max(0, robot.hp)}/{robot.maxHp}
          </span>
        </div>

        <div className="mt-1.5 h-[6px] w-full overflow-hidden bg-[#30474E]">
          <div
            className={`h-full ${alignRight ? 'ml-auto' : ''}`}
            style={{
              width: `${barPct.toFixed(1)}%`,
              background: '#7DF9EE',
              boxShadow: '0 0 8px rgba(92, 255, 236, 0.55)',
            }}
          />
        </div>
        <div
          className={`mt-0.5 text-[10px] text-slate-400 ${alignRight ? 'text-right' : 'text-left'}`}
        >
          {getRobotRoleLabel(robot.robotId)} #{getRobotNumber(robot.robotId)}
        </div>
      </div>
    </div>
  );
}

export function SettlementOverlay({
  snapshot,
  viewerTeam,
  stageOverride,
  canManageRoom = true,
  isMultiplayer = false,
  onRematch,
  onClose,
}: SettlementOverlayProps) {
  const [elapsedSec, setElapsedSec] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [skippedToStage2, setSkippedToStage2] = useState(false);
  const [emblemErr, setEmblemErr] = useState(false);
  const startMsRef = useRef<number | null>(null);
  const lastLive1v1AmmoRef = useRef<Map<number, number>>(new Map());
  const trackedResetSeqRef = useRef<number>(snapshot.resetSequence);

  const isSettled = snapshot.stage === MatchStage.Settlement;

  if (trackedResetSeqRef.current !== snapshot.resetSequence) {
    trackedResetSeqRef.current = snapshot.resetSequence;
    lastLive1v1AmmoRef.current.clear();
  }
  if (snapshot.arenaId === 'rmul2027_1v1' && snapshot.stage === MatchStage.InProgress) {
    for (const r of snapshot.robots) {
      lastLive1v1AmmoRef.current.set(r.robotId, r.ammoRemaining);
    }
  }

  useEffect(() => {
    setDismissed(false);
    setSkippedToStage2(false);
  }, [isSettled, snapshot.resetSequence, stageOverride]);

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

  useEffect(() => {
    if ((!isSettled && stageOverride === undefined) || dismissed) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.code === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        e.stopPropagation();
        setDismissed(true);
        onClose?.();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [isSettled, stageOverride, dismissed, onClose]);

  if ((!isSettled && stageOverride === undefined) || dismissed) return null;

  const reason = getWinReasonInfo(snapshot.winReasonCode);
  const outcome = getOutcomeMeta(snapshot.winnerTeam, viewerTeam, reason.isAborted);

  const effectiveTime =
    stageOverride === 1
      ? 1.05
      : stageOverride === 2 || skippedToStage2
        ? 3.0
        : elapsedSec;
  const panelFade = Math.max(0, Math.min(1, (effectiveTime - 2.32) / 0.32));
  const showBurst = panelFade < 1;
  const showPanel = panelFade > 0;

  const redRobots = snapshot.robots.filter((r) => r.team === 'red');
  const blueRobots = snapshot.robots.filter((r) => r.team === 'blue');
  const maxDamage = Math.max(1, ...snapshot.robots.map((r) => r.damageDealt));
  const mvpRobotId = resolveSettlementMvpRobotId(snapshot.robots, snapshot.winnerTeam);

  const redDamage = redRobots.reduce((s, r) => s + r.damageDealt, 0);
  const blueDamage = blueRobots.reduce((s, r) => s + r.damageDealt, 0);
  const redKills = redRobots.reduce((s, r) => s + r.kills, 0);
  const blueKills = blueRobots.reduce((s, r) => s + r.kills, 0);
  const redLivingHp = redRobots.filter((r) => r.isAlive).reduce((s, r) => s + Math.max(0, r.hp), 0);
  const blueLivingHp = blueRobots.filter((r) => r.isAlive).reduce((s, r) => s + Math.max(0, r.hp), 0);

  const extSnapshot = snapshot as MatchSnapshot & {
    redAmmoFired?: number;
    blueAmmoFired?: number;
    redShotsFired?: number;
    blueShotsFired?: number;
  };
  const resolveTeamShotsFired = (
    teamExplicit: number | undefined,
    teamRobots: readonly MatchRobotSnapshot[],
  ): number => {
    if (typeof teamExplicit === 'number' && Number.isFinite(teamExplicit)) {
      return Math.max(0, Math.round(teamExplicit));
    }
    let hasRobotField = false;
    let robotFieldSum = 0;
    for (const r of teamRobots) {
      const extR = r as MatchRobotSnapshot & { shotsFired?: number; ammoFired?: number };
      const val = extR.shotsFired ?? extR.ammoFired;
      if (typeof val === 'number' && Number.isFinite(val)) {
        hasRobotField = true;
        robotFieldSum += Math.max(0, Math.round(val));
      }
    }
    if (hasRobotField) return robotFieldSum;

    // 1V1 initial magazine is 200 rounds (RuleSet2027.ts): prefer live-tracked ammo delta
    // before settlement zeroes ammoRemaining, else infer from non-zero pre-settlement ammo or hits.
    const RMUL_1V1_INITIAL_AMMO = 200;
    return teamRobots.reduce((sum, r) => {
      const tracked = lastLive1v1AmmoRef.current.get(r.robotId);
      if (tracked !== undefined) {
        return sum + Math.max(0, RMUL_1V1_INITIAL_AMMO - tracked);
      }
      if (r.ammoRemaining > 0 && r.ammoRemaining <= RMUL_1V1_INITIAL_AMMO) {
        return sum + Math.max(0, RMUL_1V1_INITIAL_AMMO - r.ammoRemaining);
      }
      return sum + Math.max(r.kills, Math.round(r.damageDealt / 20));
    }, 0);
  };
  const redShots = resolveTeamShotsFired(
    extSnapshot.redAmmoFired ?? extSnapshot.redShotsFired,
    redRobots,
  );
  const blueShots = resolveTeamShotsFired(
    extSnapshot.blueAmmoFired ?? extSnapshot.blueShotsFired,
    blueRobots,
  );

  const rows: Array<{ label: string; iconPath: string; red: number; blue: number }> = [];
  if (hasOfficial7v7Props(snapshot.arenaId)) {
    rows.push(
      { label: '基地血量', iconPath: COMPARISON_ICONS.baseHp, red: snapshot.redBaseHp, blue: snapshot.blueBaseHp },
      { label: '前哨站血量', iconPath: COMPARISON_ICONS.outpostHp, red: snapshot.redOutpostHp, blue: snapshot.blueOutpostHp },
    );
  }
  if (snapshot.arenaId === 'rmul2027_3v3') {
    rows.push({ label: '胜利点', iconPath: COMPARISON_ICONS.victoryPoints, red: snapshot.redControl, blue: snapshot.blueControl });
  }
  if (snapshot.arenaId === 'rmul2027_1v1') {
    rows.push({ label: '发弹量', iconPath: COMPARISON_ICONS.shotsFired, red: redShots, blue: blueShots });
  }
  rows.push(
    { label: '伤害血量', iconPath: COMPARISON_ICONS.damage, red: redDamage, blue: blueDamage },
    { label: '击杀数', iconPath: COMPARISON_ICONS.kills, red: redKills, blue: blueKills },
    { label: '机器人血量', iconPath: COMPARISON_ICONS.robotHp, red: redLivingHp, blue: blueLivingHp },
  );
  if (hasOfficial7v7Props(snapshot.arenaId)) {
    rows.push(
      { label: '控制度', iconPath: COMPARISON_ICONS.controlPoints, red: snapshot.redControl, blue: snapshot.blueControl },
      { label: '剩余金币', iconPath: COMPARISON_ICONS.economy, red: snapshot.redGold, blue: snapshot.blueGold },
    );
  }

  const overlayContent = (
    <div
      className="pointer-events-auto fixed inset-0 z-[95] flex flex-col items-center justify-center overflow-hidden bg-[#02070E]/75"
      data-settlement-overlay
    >
      {/* Stage 1: Dramatic Radiant Crest Burst (click to skip to Stage 2) */}
      {showBurst && (
        <div
          className="absolute inset-0 cursor-pointer"
          style={{ opacity: 1 - panelFade }}
          onClick={() => setSkippedToStage2(true)}
          title="点击查看详细战绩"
        >
          <SettlementBurstCanvas
            titleZh={outcome.titleZh}
            reasonZh={reason.labelZh}
            palette={outcome.palette}
            showWings={!reason.isAborted && snapshot.winnerTeam !== 0}
            elapsedSec={effectiveTime}
          />
        </div>
      )}

      {/* Stage 2: 1:1 Chamfered Official Settlement Breakdown Card */}
      {showPanel && (
        <div
          className="relative mx-4 flex max-h-[90vh] w-full max-w-[1160px] flex-col overflow-y-auto px-6 py-5 text-[#F7FBFF] shadow-2xl"
          style={{
            opacity: panelFade,
            transform: `translateY(${((1 - panelFade) * 24).toFixed(1)}px)`,
            background:
              'linear-gradient(180deg, rgba(30,40,52,0.94) 0%, rgba(13,19,28,0.94) 38%, rgba(3,7,10,0.94) 100%)',
            clipPath:
              'polygon(20px 0, calc(100% - 20px) 0, 100% 20px, 100% calc(100% - 20px), calc(100% - 20px) 100%, 20px 100%, 0 calc(100% - 20px), 0 20px)',
            borderLeft: '3px solid #EF524C',
            borderRight: '3px solid #54BFFF',
            borderTop: '1px solid rgba(148, 163, 184, 0.25)',
            borderBottom: '1px solid rgba(148, 163, 184, 0.25)',
          }}
          role="dialog"
          aria-label="比赛结算统计"
          data-settlement-stage="2"
        >
          {/* Header Row: WINNER | Red Emblem | Red Score | Round & Duration | Blue Score | Blue Emblem | WINNER */}
          <div className="grid grid-cols-[1fr_auto_auto_auto_auto_auto_1fr] items-center gap-3 sm:gap-5">
            <div className="flex justify-end">
              {!reason.isAborted && snapshot.winnerTeam === 1 && (
                <span
                  className="bg-gradient-to-b from-[#FFFCE4] via-[#FFDF92] to-[#B27B3D] bg-clip-text font-mono text-2xl font-black italic tracking-wider text-transparent sm:text-4xl"
                  style={{ filter: 'drop-shadow(0 0 12px rgba(255,191,80,0.70))' }}
                >
                  WINNER
                </span>
              )}
            </div>

            <div className="flex h-[56px] w-[56px] items-center justify-center rounded-full bg-[#EB403A] sm:h-[66px] sm:w-[66px]">
              {!emblemErr ? (
                <img
                  src="./assets/images/brand/emblem.png"
                  alt="Red"
                  onError={() => setEmblemErr(true)}
                  className="h-10 w-10 object-contain"
                />
              ) : (
                <span className="font-mono text-2xl font-black italic text-white">S</span>
              )}
            </div>

            <span className="font-mono text-5xl font-black text-[#FF625B] sm:text-7xl">
              {snapshot.redScore}
            </span>

            <div className="flex flex-col items-center px-2">
              <span className="rounded-full bg-white px-4 py-0.5 text-sm font-black text-[#10151E]">
                第 {Math.max(1, snapshot.currentRound)}/{Math.max(1, snapshot.totalRounds)} 局
              </span>
              <span className="mt-1 text-[12px] text-[#B9C6CF]">本局用时</span>
              <span className="font-mono text-3xl font-black leading-tight text-white">
                {formatMatchClock(snapshot.elapsedSeconds)}
              </span>
            </div>

            <span className="font-mono text-5xl font-black text-[#56C3FF] sm:text-7xl">
              {snapshot.blueScore}
            </span>

            <div className="flex h-[56px] w-[56px] items-center justify-center rounded-full bg-[#148CDA] sm:h-[66px] sm:w-[66px]">
              {!emblemErr ? (
                <img
                  src="./assets/images/brand/emblem.png"
                  alt="Blue"
                  onError={() => setEmblemErr(true)}
                  className="h-10 w-10 object-contain"
                />
              ) : (
                <span className="font-mono text-2xl font-black italic text-white">S</span>
              )}
            </div>

            <div className="flex justify-start">
              {!reason.isAborted && snapshot.winnerTeam === 2 && (
                <span
                  className="bg-gradient-to-b from-[#FFFCE4] via-[#FFDF92] to-[#B27B3D] bg-clip-text font-mono text-2xl font-black italic tracking-wider text-transparent sm:text-4xl"
                  style={{ filter: 'drop-shadow(0 0 12px rgba(255,191,80,0.70))' }}
                >
                  WINNER
                </span>
              )}
            </div>
          </div>

          {/* Win Reason Divider */}
          <div className="my-3 flex items-center gap-4">
            <div className="h-px flex-1 bg-[#42505D]" />
            <span className="text-[16px] font-semibold text-[#F6DC96]">{reason.labelZh}</span>
            <div className="h-px flex-1 bg-[#42505D]" />
          </div>

          {/* 3-Column Stats Breakdown: Red Single-Robot Damage | Center Team Comparison | Blue Single-Robot Damage */}
          <div className="grid grid-cols-1 gap-5 md:grid-cols-[276px_1fr_276px]">
            {/* Red Roster */}
            <div className="space-y-2">
              <div className="text-[13px] font-semibold text-[#B0C2CE]">单兵伤害量 · 红方</div>
              {redRobots.map((r) => (
                <RobotSettlementRow
                  key={r.robotId}
                  robot={r}
                  maxDamage={maxDamage}
                  isMvp={mvpRobotId === r.robotId}
                  alignRight={false}
                />
              ))}
            </div>

            {/* Center Team Comparison Bars */}
            <div className="space-y-3 pt-1">
              {rows.map((row) => {
                const maxVal = Math.max(1, row.red, row.blue);
                const rPct = row.red > 0 ? Math.max(2, (row.red / maxVal) * 100) : 0;
                const bPct = row.blue > 0 ? Math.max(2, (row.blue / maxVal) * 100) : 0;
                return (
                  <div key={row.label} className="space-y-1">
                    <div className="grid grid-cols-[1fr_132px_1fr] items-center gap-3">
                      <span
                        className="text-right font-mono text-[20px] font-bold leading-none"
                        style={{
                          color:
                            row.red > row.blue
                              ? '#FFFFFF'
                              : row.red < row.blue
                                ? '#7E8E9E'
                                : '#E4EEF8',
                        }}
                      >
                        {row.red}
                      </span>
                      <div className="flex flex-col items-center gap-0.5">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
                          <path d={row.iconPath} stroke="#DBE9F2" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                        <span className="text-[12.5px] font-semibold text-[#DCE7F3]">{row.label}</span>
                      </div>
                      <span
                        className="text-left font-mono text-[20px] font-bold leading-none"
                        style={{
                          color:
                            row.blue > row.red
                              ? '#FFFFFF'
                              : row.blue < row.red
                                ? '#7E8E9E'
                                : '#E4EEF8',
                        }}
                      >
                        {row.blue}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-4">
                      <div className="h-[6px] overflow-hidden bg-[#30474E]">
                        <div
                          className="ml-auto h-full bg-[#7DF9EE]"
                          style={{
                            width: `${rPct.toFixed(1)}%`,
                            boxShadow: '0 0 8px rgba(92,255,236,0.55)',
                          }}
                        />
                      </div>
                      <div className="h-[6px] overflow-hidden bg-[#30474E]">
                        <div
                          className="h-full bg-[#7DF9EE]"
                          style={{
                            width: `${bPct.toFixed(1)}%`,
                            boxShadow: '0 0 8px rgba(92,255,236,0.55)',
                          }}
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Blue Roster */}
            <div className="space-y-2">
              <div className="text-right text-[13px] font-semibold text-[#B0C2CE]">单兵伤害量 · 蓝方</div>
              {blueRobots.map((r) => (
                <RobotSettlementRow
                  key={r.robotId}
                  robot={r}
                  maxDamage={maxDamage}
                  isMvp={mvpRobotId === r.robotId}
                  alignRight
                />
              ))}
            </div>
          </div>

          {/* Native-Aligned Footer: ESC-only panel close + Host/Solo reset or Guest wait status */}
          <div className="mt-5 flex flex-col items-center justify-center gap-2.5 border-t border-slate-600/40 pt-4">
            {canManageRoom && onRematch ? (
              <button
                type="button"
                onClick={onRematch}
                data-settlement-reset-btn
                className="inline-flex items-center gap-2 rounded-[4px] border border-sky-400/80 bg-sky-600/85 px-5 py-2 text-sm font-bold text-white transition hover:bg-sky-500 cursor-pointer"
              >
                <RotateCcw className="h-4 w-4" />
                重置比赛
              </button>
            ) : isMultiplayer && !canManageRoom ? (
              <div
                data-settlement-wait-host
                className="rounded-[4px] border border-amber-400/45 bg-amber-950/45 px-4 py-1.5 text-[13px] font-semibold text-amber-200"
              >
                等待房主重置比赛
              </div>
            ) : null}
            <div
              data-settlement-esc-hint
              className="text-center text-[12px] font-semibold tracking-wide text-slate-400"
            >
              按下 ESC 关闭该面板
            </div>
          </div>
        </div>
      )}
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(overlayContent, document.body);
  }
  return overlayContent;
}
