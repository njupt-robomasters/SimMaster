import { useEffect, useRef } from 'react';
import type { MatchSnapshot, TeamSide } from '@/contracts';
import type { WinReasonInfo } from '../hudUtils';
import { drawSettlementCrest, PLAQUE_COLOR, type BurstPalette } from './drawSettlementCrest';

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

function drawMist(ctx: CanvasRenderingContext2D, palette: BurstPalette, elapsedSec: number) {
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
}

function drawReason(ctx: CanvasRenderingContext2D, reasonZh: string, elapsedSec: number) {
  if (!reasonZh) return;
  const plaqueAlpha = Math.max(0, Math.min(1, (elapsedSec - 0.18) * 5));
  ctx.globalAlpha = plaqueAlpha;
  ctx.fillStyle = PLAQUE_COLOR;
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

export function SettlementBurstCanvas({
  winnerTeam,
  viewerTeam,
  reason,
  elapsedSec,
}: {
  winnerTeam: MatchSnapshot['winnerTeam'];
  viewerTeam: TeamSide;
  reason: WinReasonInfo;
  elapsedSec: number;
}) {
  const { titleZh, palette } = getOutcomeMeta(winnerTeam, viewerTeam, reason.isAborted);
  const reasonZh = reason.labelZh;
  const showWings = !reason.isAborted && winnerTeam !== 0;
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

    ctx.fillStyle = '#F5F5F5';
    ctx.fillRect(0, 0, cssW, cssH);

    const scale = Math.min(cssW / 1920, cssH / 1080);
    if (scale <= 0) return;

    ctx.save();
    ctx.translate(cssW * 0.5, cssH * 0.5 - 28 * scale);
    ctx.scale(scale, scale);
    drawMist(ctx, palette, elapsedSec);
    drawSettlementCrest(ctx, palette, showWings, titleZh, elapsedSec);
    drawReason(ctx, reasonZh, elapsedSec);
    ctx.restore();
  }, [elapsedSec, palette, reasonZh, showWings, titleZh]);

  return <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full" />;
}
