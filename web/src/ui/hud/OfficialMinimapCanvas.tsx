import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Crosshair, Eye } from 'lucide-react';
import type { ArenaId, MatchSnapshot, TeamSide } from '@/contracts';
import type { MinimapPing, MinimapRobotPose } from './hudTypes';
import {
  computeMinimapFieldRect,
  filterVisibleRobotsForMinimap,
  getArenaShortName,
  getMinimapImageUrl,
  getRobotNumber,
  hasOfficial7v7Props,
  minimapPixelToWorld,
  RMUC_7V7_STRUCTURES,
  RMUL_3V3_CONTROL_ZONES,
  TACTICAL_COLORS,
  worldToMinimapPixel,
  worldYawToMinimapAngleRad,
} from './hudUtils';

export interface OfficialMinimapCanvasProps {
  snapshot: MatchSnapshot;
  viewerTeam: TeamSide;
  minimapVisibility: number; // 0=official, 1=team, 2=all
  robots: readonly MinimapRobotPose[];
  spottedRobotIds?: ReadonlySet<number>;
  observerPose?: { x: number; y: number; yawRad: number };
  pings?: readonly MinimapPing[];
  defaultCollapsed?: boolean;
  onPing?: (worldX: number, worldY: number, arenaId: ArenaId) => void;
  rightDockSlot?: React.ReactNode;
}

const VISIBILITY_LABELS: Record<number, string> = {
  0: '官方视野',
  1: '仅友方',
  2: '全局视野',
};

function drawHex(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  stroke: string,
  fill?: string,
) {
  ctx.beginPath();
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3;
    const x = cx + Math.cos(a) * r;
    const y = cy + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 1.2;
  ctx.stroke();
}

export function OfficialMinimapCanvas({
  snapshot,
  viewerTeam,
  minimapVisibility,
  robots,
  spottedRobotIds,
  observerPose,
  pings = [],
  defaultCollapsed = false,
  onPing,
  rightDockSlot,
}: OfficialMinimapCanvasProps) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [localPings, setLocalPings] = useState<MinimapPing[]>([]);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imageCacheRef = useRef<Map<string, HTMLImageElement | null>>(new Map());
  const pingSeqRef = useRef(1);
  const [imgTick, setImgTick] = useState(0);

  const arenaId = snapshot.arenaId;
  const imgUrl = getMinimapImageUrl(arenaId);

  // Lazy-load arena minimap.png and cache per URL
  useEffect(() => {
    if (typeof Image === 'undefined') return;
    if (imageCacheRef.current.has(imgUrl)) return;
    imageCacheRef.current.set(imgUrl, null);
    const img = new Image();
    img.onload = () => {
      imageCacheRef.current.set(imgUrl, img);
      setImgTick((t) => t + 1);
    };
    img.onerror = () => {
      imageCacheRef.current.set(imgUrl, null);
    };
    img.src = imgUrl;
  }, [imgUrl]);

  const allPings = [...pings, ...localPings];

  // Animate expiring pings
  useEffect(() => {
    if (localPings.length === 0 && pings.length === 0) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setLocalPings((prev) => prev.filter((p) => now - p.createdAtMs < (p.ttlMs ?? 3200)));
    }, 100);
    return () => window.clearInterval(timer);
  }, [localPings.length, pings.length]);

  useEffect(() => {
    if (collapsed) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = canvas.clientWidth || 308;
    const cssH = canvas.clientHeight || 176;
    const targetW = Math.max(1, Math.round(cssW * dpr));
    const targetH = Math.max(1, Math.round(cssH * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    // Panel background
    ctx.fillStyle = 'rgba(11, 16, 26, 0.90)';
    ctx.fillRect(0, 0, cssW, cssH);

    const rect = computeMinimapFieldRect(cssW, cssH, arenaId, 5);
    const bgImg = imageCacheRef.current.get(imgUrl);

    if (bgImg && bgImg.complete && bgImg.naturalWidth > 0) {
      ctx.drawImage(bgImg, rect.x, rect.y, rect.width, rect.height);
    } else {
      // Procedural tactical floor grid fallback
      ctx.fillStyle = '#141B24';
      ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
      ctx.strokeStyle = 'rgba(143, 163, 184, 0.16)';
      ctx.lineWidth = 0.8;
      for (let i = 1; i < 4; i++) {
        const gx = rect.x + (rect.width * i) / 4;
        ctx.beginPath();
        ctx.moveTo(gx, rect.y);
        ctx.lineTo(gx, rect.y + rect.height);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.moveTo(rect.x, rect.y + rect.height * 0.5);
      ctx.lineTo(rect.x + rect.width, rect.y + rect.height * 0.5);
      ctx.stroke();
    }

    // 7V7 Base & Outpost Rings
    if (hasOfficial7v7Props(arenaId)) {
      const rb = worldToMinimapPixel(
        RMUC_7V7_STRUCTURES.redBase.x,
        RMUC_7V7_STRUCTURES.redBase.y,
        arenaId,
        rect,
      );
      const bb = worldToMinimapPixel(
        RMUC_7V7_STRUCTURES.blueBase.x,
        RMUC_7V7_STRUCTURES.blueBase.y,
        arenaId,
        rect,
      );
      const ro = worldToMinimapPixel(
        RMUC_7V7_STRUCTURES.redOutpost.x,
        RMUC_7V7_STRUCTURES.redOutpost.y,
        arenaId,
        rect,
      );
      const bo = worldToMinimapPixel(
        RMUC_7V7_STRUCTURES.blueOutpost.x,
        RMUC_7V7_STRUCTURES.blueOutpost.y,
        arenaId,
        rect,
      );

      drawHex(ctx, rb.x, rb.y, 1.85 * rect.scale, 'rgba(230,57,70,0.85)', 'rgba(230,57,70,0.16)');
      drawHex(ctx, bb.x, bb.y, 1.85 * rect.scale, 'rgba(0,180,216,0.85)', 'rgba(0,180,216,0.16)');

      const drawOutpostRing = (px: number, py: number, hp: number, color: string) => {
        const r = Math.max(6, 0.7 * rect.scale);
        const pct = Math.max(0, Math.min(1, hp / 1000));
        ctx.beginPath();
        ctx.arc(px, py, r, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(11, 16, 26, 0.65)';
        ctx.fill();
        ctx.strokeStyle = 'rgba(148,163,184,0.35)';
        ctx.lineWidth = 1.6;
        ctx.stroke();
        if (pct > 0) {
          ctx.beginPath();
          ctx.arc(px, py, r, -Math.PI * 0.5, -Math.PI * 0.5 + Math.PI * 2 * pct);
          ctx.strokeStyle = color;
          ctx.lineWidth = 2.2;
          ctx.stroke();
        }
      };
      drawOutpostRing(ro.x, ro.y, snapshot.redOutpostHp, TACTICAL_COLORS.red);
      drawOutpostRing(bo.x, bo.y, snapshot.blueOutpostHp, TACTICAL_COLORS.blue);
    }

    // 3V3 Control Zone Overlays
    if (arenaId === 'rmul2027_3v3') {
      for (const zone of RMUL_3V3_CONTROL_ZONES) {
        const p0 = worldToMinimapPixel(zone.x - zone.halfW, zone.y - zone.halfD, arenaId, rect);
        const p1 = worldToMinimapPixel(zone.x + zone.halfW, zone.y + zone.halfD, arenaId, rect);
        const zx = Math.min(p0.x, p1.x);
        const zy = Math.min(p0.y, p1.y);
        const zw = Math.abs(p1.x - p0.x);
        const zh = Math.abs(p1.y - p0.y);
        ctx.fillStyle = 'rgba(138, 155, 176, 0.16)';
        ctx.strokeStyle = 'rgba(160, 180, 200, 0.55)';
        ctx.lineWidth = 1.1;
        ctx.fillRect(zx, zy, zw, zh);
        ctx.strokeRect(zx, zy, zw, zh);
      }
    }

    // Official fairness-filtered robot markers
    const visibleRobots = filterVisibleRobotsForMinimap(
      robots,
      viewerTeam,
      minimapVisibility,
      spottedRobotIds,
    );

    for (const r of visibleRobots) {
      const pt = worldToMinimapPixel(r.x, r.y, arenaId, rect);
      const isSelf = Boolean(r.isLocalPlayer);
      const teamColor = r.team === 'red' ? TACTICAL_COLORS.red : TACTICAL_COLORS.blue;
      const angle = worldYawToMinimapAngleRad(r.gimbalYawRad ?? r.yawRad);

      // Self direction frustum cone
      if (isSelf) {
        const spread = 0.44;
        const coneLen = 26;
        ctx.beginPath();
        ctx.moveTo(pt.x, pt.y);
        ctx.lineTo(pt.x + Math.cos(angle - spread) * coneLen, pt.y + Math.sin(angle - spread) * coneLen);
        ctx.lineTo(pt.x + Math.cos(angle + spread) * coneLen, pt.y + Math.sin(angle + spread) * coneLen);
        ctx.closePath();
        ctx.fillStyle = 'rgba(54, 217, 124, 0.34)';
        ctx.fill();
      }

      // Chassis dot
      const dotR = isSelf ? 5.6 : 4.8;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, dotR, 0, Math.PI * 2);
      ctx.fillStyle = r.isAlive ? teamColor : 'rgba(100, 116, 139, 0.72)';
      ctx.fill();
      ctx.strokeStyle = isSelf ? '#36D97C' : 'rgba(255,255,255,0.88)';
      ctx.lineWidth = isSelf ? 1.8 : 1.0;
      ctx.stroke();

      // Heading tick
      const chassisAngle = worldYawToMinimapAngleRad(r.yawRad);
      ctx.beginPath();
      ctx.moveTo(pt.x, pt.y);
      ctx.lineTo(pt.x + Math.cos(chassisAngle) * 10, pt.y + Math.sin(chassisAngle) * 10);
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 1.1;
      ctx.stroke();

      // Unit number
      ctx.font = '700 8px "Consolas", monospace';
      ctx.fillStyle = '#FFFFFF';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(getRobotNumber(r.robotId)), pt.x, pt.y + 0.5);
    }

    // Observer / camera frustum cone (when not already drawn on self robot)
    if (observerPose && !visibleRobots.some((r) => r.isLocalPlayer)) {
      const pt = worldToMinimapPixel(observerPose.x, observerPose.y, arenaId, rect);
      const angle = worldYawToMinimapAngleRad(observerPose.yawRad);
      const spread = 0.42;
      const coneLen = 22;
      ctx.beginPath();
      ctx.moveTo(pt.x, pt.y);
      ctx.lineTo(pt.x + Math.cos(angle - spread) * coneLen, pt.y + Math.sin(angle - spread) * coneLen);
      ctx.lineTo(pt.x + Math.cos(angle + spread) * coneLen, pt.y + Math.sin(angle + spread) * coneLen);
      ctx.closePath();
      ctx.fillStyle = 'rgba(54, 217, 124, 0.30)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 4, 0, Math.PI * 2);
      ctx.fillStyle = '#36D97C';
      ctx.fill();
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    // Clickable Tactical Pings
    const now = Date.now();
    for (const ping of allPings) {
      const age = now - ping.createdAtMs;
      const ttl = ping.ttlMs ?? 3200;
      if (age < 0 || age > ttl) continue;
      const t = age / ttl;
      const pt = worldToMinimapPixel(ping.x, ping.y, arenaId, rect);
      const ringColor =
        ping.team === 'red'
          ? TACTICAL_COLORS.redBright
          : ping.team === 'blue'
            ? TACTICAL_COLORS.blueBright
            : TACTICAL_COLORS.gold;
      const alpha = Math.max(0, 1 - t);
      const pulseR = 6 + ((age * 0.03) % 16);
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, pulseR, 0, Math.PI * 2);
      ctx.strokeStyle = ringColor;
      ctx.globalAlpha = alpha;
      ctx.lineWidth = 1.8;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 3.2, 0, Math.PI * 2);
      ctx.fillStyle = ringColor;
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    // Field border frame
    ctx.strokeStyle = 'rgba(122, 137, 155, 0.45)';
    ctx.lineWidth = 1;
    ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);
  }, [
    arenaId,
    collapsed,
    imgTick,
    imgUrl,
    minimapVisibility,
    observerPose,
    allPings,
    robots,
    snapshot.blueOutpostHp,
    snapshot.redOutpostHp,
    spottedRobotIds,
    viewerTeam,
  ]);

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const bounds = canvas.getBoundingClientRect();
    const px = e.clientX - bounds.left;
    const py = e.clientY - bounds.top;
    const fieldRect = computeMinimapFieldRect(bounds.width, bounds.height, arenaId, 5);
    const world = minimapPixelToWorld(px, py, arenaId, fieldRect);
    const ping: MinimapPing = {
      id: pingSeqRef.current++,
      x: world.x,
      y: world.y,
      team: viewerTeam,
      createdAtMs: Date.now(),
      ttlMs: 3200,
    };
    setLocalPings((prev) => [...prev.slice(-6), ping]);
    onPing?.(world.x, world.y, arenaId);
  };

  const visLabel = VISIBILITY_LABELS[Math.max(0, Math.min(2, Math.trunc(minimapVisibility)))] ?? '官方视野';

  return (
    <div className="pointer-events-none fixed bottom-2 right-2 z-20 flex origin-bottom-right flex-col items-end gap-1.5 scale-[0.76] sm:bottom-3 sm:right-3 sm:scale-[0.88] lg:scale-100">
      {rightDockSlot && <div className="pointer-events-auto">{rightDockSlot}</div>}

      <div
        className="pointer-events-auto overflow-hidden rounded-[4px] border border-slate-500/45 shadow-lg"
        style={{
          width: collapsed ? 170 : 324,
          background: 'rgba(15, 22, 34, 0.86)',
          backdropFilter: 'blur(12px)',
        }}
      >
        {/* Header Bar */}
        <div className="flex items-center justify-between gap-2 border-b border-slate-500/30 px-2.5 py-1">
          <div className="flex items-center gap-1.5">
            <Crosshair className="h-3.5 w-3.5 text-sky-400" />
            <span className="text-[11.5px] font-bold tracking-wide text-slate-100">
              {getArenaShortName(arenaId)}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            {!collapsed && (
              <span className="inline-flex items-center gap-0.5 rounded-[2px] border border-slate-500/40 bg-slate-900/75 px-1.5 py-0.2 text-[9.5px] font-medium text-slate-300">
                <Eye className="h-2.5 w-2.5 text-sky-300" />
                {visLabel}
              </span>
            )}
            <button
              type="button"
              onClick={() => setCollapsed((v) => !v)}
              className="rounded p-0.5 text-slate-300 transition hover:bg-slate-700/60 hover:text-white"
              aria-label={collapsed ? '展开小地图' : '收起小地图'}
            >
              {collapsed ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        </div>

        {/* Minimap Canvas */}
        {!collapsed && (
          <div className="relative p-1.5">
            <canvas
              ref={canvasRef}
              onClick={handleCanvasClick}
              className="block h-[176px] w-[312px] cursor-crosshair rounded-[2px]"
              aria-label="官方小地图"
            />
            <div className="pointer-events-none mt-1 flex items-center justify-between text-[9.5px] text-slate-400">
              <span>点击小地图发送战术标点</span>
              <span className="font-mono">Z-up</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
