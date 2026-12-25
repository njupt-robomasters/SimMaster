import React, { useEffect, useRef, useState } from 'react';
import type { ArenaId, MatchSnapshot, TeamSide } from '@/contracts';
import type { ControlZoneDisplayItem, MinimapPing, MinimapRobotPose, MouseInputDisplayState } from './hudTypes';
import {
  computeHudScale, computeMinimapFieldRect, derive3v3ControlZones, filterVisibleRobotsForMinimap,
  getMinimapImageUrl, getRobotNumber, hasOfficial7v7Props, minimapPixelToWorld,
  RMUC_7V7_STRUCTURES, RMUL_3V3_CONTROL_ZONES, TACTICAL_COLORS, worldToMinimapPixel,
  worldYawToMinimapAngleRad,
} from './hudUtils';
import { ControlZoneStrip } from './ControlZoneStrip';
import { OfficialMouseInputStrip } from './OfficialMinimapCanvas';

/** Official RoboMaster 2026 Student Client minimap dimensions (`28:15` aspect = `1.869:1`). */
export const OFFICIAL_MINIMAP_WIDTH = 400;
export const OFFICIAL_MINIMAP_HEIGHT = 214;
export const OFFICIAL_MINIMAP_RIGHT_PX = 61;
export const OFFICIAL_MINIMAP_BOTTOM_PX = 94;

export interface MinimapOverlayProps {
  snapshot: MatchSnapshot;
  viewerTeam: TeamSide;
  minimapVisibility: number;
  robots: readonly MinimapRobotPose[];
  spottedRobotIds?: ReadonlySet<number>;
  observerPose?: { x: number; y: number; yawRad: number };
  pings?: readonly MinimapPing[];
  defaultCollapsed?: boolean;
  onPing?: (worldX: number, worldY: number, arenaId: ArenaId) => void;
  onTacticalMove?: (worldX: number, worldY: number, arenaId: ArenaId) => void;
  embedded?: boolean;
  canvasWidth?: number;
  canvasHeight?: number;
  controlZones?: readonly ControlZoneDisplayItem[];
  rightDockSlot?: React.ReactNode;
  bottomDockSlot?: React.ReactNode;
  mouseInput?: MouseInputDisplayState;
  showMouseStrip?: boolean;
  hudScale?: number;
}

function useLocalHudScale(override?: number): number {
  const [scale, setScale] = useState<number>(() =>
    override ?? (typeof window !== 'undefined' ? computeHudScale(window.innerWidth, window.innerHeight) : 1),
  );
  useEffect(() => {
    if (override !== undefined || typeof window === 'undefined') return;
    const onResize = () => setScale(computeHudScale(window.innerWidth, window.innerHeight));
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [override]);
  return override ?? scale;
}

function drawPolygon(ctx: CanvasRenderingContext2D, pts: ReadonlyArray<{ x: number; y: number }>, fill?: string, stroke?: string, lw = 1) {
  if (pts.length < 3) return;
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke(); }
}

function drawRegularPoly(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number, sides: number, rot: number, stroke?: string, fill?: string, lw = 1.2) {
  ctx.beginPath();
  for (let i = 0; i < sides; i++) {
    const a = (i * Math.PI * 2) / sides + rot;
    const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.closePath();
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke(); }
}

function drawRmucTerrainFallback(ctx: CanvasRenderingContext2D, rect: ReturnType<typeof computeMinimapFieldRect>, arenaId: ArenaId) {
  const p = (wx: number, wy: number) => worldToMinimapPixel(wx, wy, arenaId, rect);
  ctx.fillStyle = '#0D131A';
  ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
  ctx.strokeStyle = 'rgba(143,163,184,0.12)';
  ctx.lineWidth = 0.7;
  for (let gx = -10; gx <= 10; gx += 5) {
    const a = p(gx, -8), b = p(gx, 8);
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
  }
  const midL = p(14, 0), midR = p(-14, 0);
  ctx.beginPath(); ctx.moveTo(midL.x, midL.y); ctx.lineTo(midR.x, midR.y); ctx.stroke();

  drawPolygon(ctx, [p(10, -7.6), p(1.4, -7.6), p(3.8, -3), p(10, -3)], '#1E2937', 'rgba(122,148,176,0.36)');
  drawPolygon(ctx, [p(-10, 7.6), p(-1.4, 7.6), p(-3.8, 3), p(-10, 3)], '#1E2937', 'rgba(122,148,176,0.36)');
  drawPolygon(ctx, [p(10.4, 7.6), p(2.4, 7.6), p(4.2, 3.4), p(10.4, 3.4)], '#182230', 'rgba(122,148,176,0.36)');
  drawPolygon(ctx, [p(-10.4, -7.6), p(-2.4, -7.6), p(-4.2, -3.4), p(-10.4, -3.4)], '#182230', 'rgba(122,148,176,0.36)');
  drawPolygon(ctx, [p(1, -6.9), p(-3.5, -6.9), p(-4.5, -2.2), p(-4.2, 1.8), p(-1, 6.9), p(3.5, 6.9), p(4.5, 2.2), p(4.2, -1.8)], '#223040', 'rgba(122,148,176,0.40)');

  const redSup = p(11.8, -5.1), blueSup = p(-11.8, 5.1), center = p(0, 0);
  drawRegularPoly(ctx, redSup.x, redSup.y, 1.8 * rect.scale, 8, Math.PI / 8, 'rgba(230,57,70,0.70)', '#253244');
  drawRegularPoly(ctx, blueSup.x, blueSup.y, 1.8 * rect.scale, 8, Math.PI / 8, 'rgba(31,168,232,0.70)', '#253244');
  drawRegularPoly(ctx, center.x, center.y, 0.92 * rect.scale, 8, Math.PI / 8, 'rgba(255,255,255,0.72)', '#111822');

  const rf = p(RMUC_7V7_STRUCTURES.redFortress.x, RMUC_7V7_STRUCTURES.redFortress.y);
  const bf = p(RMUC_7V7_STRUCTURES.blueFortress.x, RMUC_7V7_STRUCTURES.blueFortress.y);
  drawRegularPoly(ctx, rf.x, rf.y, 1.12 * rect.scale, 6, 0, 'rgba(230,57,70,0.82)', 'rgba(30,42,56,0.85)');
  drawRegularPoly(ctx, bf.x, bf.y, 1.12 * rect.scale, 6, 0, 'rgba(31,168,232,0.82)', 'rgba(30,42,56,0.85)');
}

/**
 * Frameless 1:1 Official Bottom-Right Minimap (`400 × 214 px`, 28:15 proportion)
 * anchored directly above the `触发 / 控制` strip (`right: 61px, bottom: 94px` at 1080p)
 * with unobtrusive corner collapse control and zero bulky title-bar chrome.
 */
export function MinimapOverlay({
  snapshot, viewerTeam, minimapVisibility, robots, spottedRobotIds, observerPose, pings = [],
  defaultCollapsed = false, onPing, onTacticalMove, embedded = false,
  canvasWidth = OFFICIAL_MINIMAP_WIDTH, canvasHeight = OFFICIAL_MINIMAP_HEIGHT,
  controlZones, rightDockSlot, bottomDockSlot, mouseInput, showMouseStrip = true, hudScale,
}: MinimapOverlayProps) {
  const scale = useLocalHudScale(hudScale);
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [localPings, setLocalPings] = useState<MinimapPing[]>([]);
  const [imgTick, setImgTick] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imageCacheRef = useRef<Map<string, HTMLImageElement | null>>(new Map());
  const pingSeqRef = useRef(1);

  const arenaId = snapshot.arenaId;
  const imgUrl = getMinimapImageUrl(arenaId);
  const resolved3v3Zones = arenaId === 'rmul2027_3v3' ? derive3v3ControlZones(snapshot, controlZones) : [];
  const allPings = [...pings, ...localPings];

  useEffect(() => {
    if (typeof Image === 'undefined' || imageCacheRef.current.has(imgUrl)) return;
    imageCacheRef.current.set(imgUrl, null);
    const img = new Image();
    img.onload = () => { imageCacheRef.current.set(imgUrl, img); setImgTick((t) => t + 1); };
    img.onerror = () => { imageCacheRef.current.set(imgUrl, null); };
    img.src = imgUrl;
  }, [imgUrl]);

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
    const cssW = canvas.clientWidth || canvasWidth;
    const cssH = canvas.clientHeight || canvasHeight;
    const targetW = Math.max(1, Math.round(cssW * dpr));
    const targetH = Math.max(1, Math.round(cssH * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) { canvas.width = targetW; canvas.height = targetH; }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.fillStyle = 'rgba(13,19,26,0.84)';
    ctx.fillRect(0, 0, cssW, cssH);

    const rect = computeMinimapFieldRect(cssW, cssH, arenaId, 2);
    const bgImg = imageCacheRef.current.get(imgUrl);

    if (bgImg && bgImg.complete && bgImg.naturalWidth > 0) {
      ctx.drawImage(bgImg, rect.x, rect.y, rect.width, rect.height);
    } else if (hasOfficial7v7Props(arenaId)) {
      drawRmucTerrainFallback(ctx, rect, arenaId);
    } else {
      ctx.fillStyle = '#0D131A';
      ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
      ctx.strokeStyle = 'rgba(143,163,184,0.16)';
      ctx.lineWidth = 0.8;
      for (let i = 1; i < 4; i++) {
        const gx = rect.x + (rect.width * i) / 4;
        ctx.beginPath(); ctx.moveTo(gx, rect.y); ctx.lineTo(gx, rect.y + rect.height); ctx.stroke();
      }
      ctx.beginPath(); ctx.moveTo(rect.x, rect.y + rect.height * 0.5); ctx.lineTo(rect.x + rect.width, rect.y + rect.height * 0.5); ctx.stroke();
    }

    if (hasOfficial7v7Props(arenaId)) {
      const rb = worldToMinimapPixel(RMUC_7V7_STRUCTURES.redBase.x, RMUC_7V7_STRUCTURES.redBase.y, arenaId, rect);
      const bb = worldToMinimapPixel(RMUC_7V7_STRUCTURES.blueBase.x, RMUC_7V7_STRUCTURES.blueBase.y, arenaId, rect);
      const ro = worldToMinimapPixel(RMUC_7V7_STRUCTURES.redOutpost.x, RMUC_7V7_STRUCTURES.redOutpost.y, arenaId, rect);
      const bo = worldToMinimapPixel(RMUC_7V7_STRUCTURES.blueOutpost.x, RMUC_7V7_STRUCTURES.blueOutpost.y, arenaId, rect);
      const rf = worldToMinimapPixel(RMUC_7V7_STRUCTURES.redFortress.x, RMUC_7V7_STRUCTURES.redFortress.y, arenaId, rect);
      const bf = worldToMinimapPixel(RMUC_7V7_STRUCTURES.blueFortress.x, RMUC_7V7_STRUCTURES.blueFortress.y, arenaId, rect);

      const drawBaseHex = (px: number, py: number, hp: number, col: string) => {
        const r = 1.8 * rect.scale;
        drawRegularPoly(ctx, px, py, r, 6, 0, col, `${col}26`, 1.3);
        ctx.beginPath(); ctx.arc(px, py, r * 0.54, -Math.PI * 0.5, -Math.PI * 0.5 + Math.PI * 2 * Math.max(0, Math.min(1, hp / 10000)));
        ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.stroke();
      };
      drawBaseHex(rb.x, rb.y, snapshot.redBaseHp, TACTICAL_COLORS.red);
      drawBaseHex(bb.x, bb.y, snapshot.blueBaseHp, TACTICAL_COLORS.blue);

      for (const [team, pt] of [['red', rf], ['blue', bf]] as const) {
        const ft = snapshot.territories.find((t) => t.team === team && t.kind === 0);
        if (ft && (ft.captureProgressSeconds > 0 || ft.temporaryOwner !== 'none')) {
          drawRegularPoly(ctx, pt.x, pt.y, 1.15 * rect.scale, 6, 0, '#F4C461', 'rgba(244,196,97,0.22)', 1.5);
        }
      }

      const drawOutpost = (px: number, py: number, hp: number, col: string) => {
        const r = Math.max(5.5, 0.7 * rect.scale);
        const pct = Math.max(0, Math.min(1, hp / 1000));
        ctx.beginPath(); ctx.arc(px, py, r, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(11,16,26,0.68)'; ctx.fill();
        ctx.strokeStyle = 'rgba(148,163,184,0.34)'; ctx.lineWidth = 1.5; ctx.stroke();
        if (pct > 0) {
          ctx.beginPath(); ctx.arc(px, py, r, -Math.PI * 0.5, -Math.PI * 0.5 + Math.PI * 2 * pct);
          ctx.strokeStyle = col; ctx.lineWidth = 2.2; ctx.stroke();
        }
      };
      drawOutpost(ro.x, ro.y, snapshot.redOutpostHp, TACTICAL_COLORS.red);
      drawOutpost(bo.x, bo.y, snapshot.blueOutpostHp, TACTICAL_COLORS.blue);
    }

    if (arenaId === 'rmul2027_3v3') {
      for (const zone of RMUL_3V3_CONTROL_ZONES) {
        const p0 = worldToMinimapPixel(zone.x - zone.halfW, zone.y - zone.halfD, arenaId, rect);
        const p1 = worldToMinimapPixel(zone.x + zone.halfW, zone.y + zone.halfD, arenaId, rect);
        const zx = Math.min(p0.x, p1.x), zy = Math.min(p0.y, p1.y), zw = Math.abs(p1.x - p0.x), zh = Math.abs(p1.y - p0.y);
        const st = resolved3v3Zones.find((z) => z.id === zone.id);
        const owner = st?.owner ?? null;
        ctx.fillStyle = owner === 'red' ? 'rgba(230,57,70,0.25)' : owner === 'blue' ? 'rgba(31,168,232,0.25)' : 'rgba(138,155,176,0.16)';
        ctx.strokeStyle = st?.contested ? '#F4C461' : owner === 'red' ? 'rgba(230,57,70,0.85)' : owner === 'blue' ? 'rgba(31,168,232,0.85)' : 'rgba(160,180,200,0.55)';
        ctx.lineWidth = st?.contested ? 1.5 : 1.1;
        ctx.fillRect(zx, zy, zw, zh); ctx.strokeRect(zx, zy, zw, zh);
        if (st && st.progressSec > 0.05) {
          ctx.fillStyle = owner === 'blue' ? TACTICAL_COLORS.blue : TACTICAL_COLORS.red;
          ctx.fillRect(zx + 1.5, zy + zh - 4, Math.max(1, (zw - 3) * Math.min(1, st.progressSec / Math.max(0.1, st.maxProgressSec))), 3);
        }
      }
    }

    const visibleRobots = filterVisibleRobotsForMinimap(robots, viewerTeam, minimapVisibility, spottedRobotIds);
    for (const r of visibleRobots) {
      const pt = worldToMinimapPixel(r.x, r.y, arenaId, rect);
      const isSelf = Boolean(r.isLocalPlayer);
      const teamCol = r.team === 'red' ? TACTICAL_COLORS.red : TACTICAL_COLORS.blue;
      const angle = worldYawToMinimapAngleRad(r.gimbalYawRad ?? r.yawRad);
      if (isSelf) {
        ctx.beginPath(); ctx.moveTo(pt.x, pt.y);
        ctx.lineTo(pt.x + Math.cos(angle - 0.44) * 24, pt.y + Math.sin(angle - 0.44) * 24);
        ctx.lineTo(pt.x + Math.cos(angle + 0.44) * 24, pt.y + Math.sin(angle + 0.44) * 24);
        ctx.closePath(); ctx.fillStyle = 'rgba(168,253,45,0.28)'; ctx.fill();
      }
      const refUnit = snapshot.robots.find((u) => u.robotId === r.robotId);
      if (refUnit && (refUnit.rfidMask1 !== 0 || refUnit.rfidMask2 !== 0)) {
        ctx.beginPath(); ctx.arc(pt.x, pt.y, 9, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(74,245,232,0.78)'; ctx.lineWidth = 1.3; ctx.stroke();
      }
      ctx.beginPath(); ctx.arc(pt.x, pt.y, isSelf ? 5.6 : 4.8, 0, Math.PI * 2);
      ctx.fillStyle = r.isAlive ? teamCol : 'rgba(100,116,139,0.72)'; ctx.fill();
      ctx.strokeStyle = isSelf ? '#A8FD2D' : 'rgba(255,255,255,0.88)'; ctx.lineWidth = isSelf ? 1.8 : 1.0; ctx.stroke();
      const chAng = worldYawToMinimapAngleRad(r.yawRad);
      ctx.beginPath(); ctx.moveTo(pt.x, pt.y); ctx.lineTo(pt.x + Math.cos(chAng) * 10, pt.y + Math.sin(chAng) * 10);
      ctx.strokeStyle = '#FFFFFF'; ctx.lineWidth = 1.1; ctx.stroke();
      ctx.font = '700 8.5px "Consolas", monospace'; ctx.fillStyle = '#FFFFFF'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(String(getRobotNumber(r.robotId)), pt.x, pt.y + 0.5);
    }

    if (observerPose && !visibleRobots.some((r) => r.isLocalPlayer)) {
      const pt = worldToMinimapPixel(observerPose.x, observerPose.y, arenaId, rect);
      const a = worldYawToMinimapAngleRad(observerPose.yawRad);
      ctx.beginPath(); ctx.moveTo(pt.x, pt.y);
      ctx.lineTo(pt.x + Math.cos(a - 0.44) * 20, pt.y + Math.sin(a - 0.44) * 20);
      ctx.lineTo(pt.x + Math.cos(a + 0.44) * 20, pt.y + Math.sin(a + 0.44) * 20);
      ctx.closePath(); ctx.fillStyle = 'rgba(0,219,255,0.28)'; ctx.fill();
      ctx.beginPath(); ctx.arc(pt.x, pt.y, 3.8, 0, Math.PI * 2);
      ctx.fillStyle = '#00DBFF'; ctx.fill(); ctx.strokeStyle = '#FFFFFF'; ctx.lineWidth = 1.1; ctx.stroke();
    }

    const now = Date.now();
    for (const ping of allPings) {
      const age = now - ping.createdAtMs, ttl = ping.ttlMs ?? 3200;
      if (age < 0 || age > ttl) continue;
      const pt = worldToMinimapPixel(ping.x, ping.y, arenaId, rect);
      const col = ping.team === 'red' ? TACTICAL_COLORS.redBright : ping.team === 'blue' ? TACTICAL_COLORS.blueBright : TACTICAL_COLORS.gold;
      ctx.globalAlpha = Math.max(0, 1 - age / ttl);
      ctx.beginPath(); ctx.arc(pt.x, pt.y, 6 + ((age * 0.03) % 15), 0, Math.PI * 2); ctx.strokeStyle = col; ctx.lineWidth = 1.7; ctx.stroke();
      ctx.beginPath(); ctx.arc(pt.x, pt.y, 3, 0, Math.PI * 2); ctx.fillStyle = col; ctx.fill();
      ctx.globalAlpha = 1;
    }

    ctx.strokeStyle = 'rgba(130,150,174,0.34)'; ctx.lineWidth = 1; ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);
  }, [
    arenaId, canvasHeight, canvasWidth, collapsed, imgTick, imgUrl, minimapVisibility, observerPose,
    allPings, resolved3v3Zones, robots, snapshot.blueBaseHp, snapshot.blueOutpostHp,
    snapshot.redBaseHp, snapshot.redOutpostHp, snapshot.robots, snapshot.territories, spottedRobotIds, viewerTeam,
  ]);

  const toWorldCoords = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const bounds = canvas.getBoundingClientRect();
    const fieldRect = computeMinimapFieldRect(bounds.width, bounds.height, arenaId, 2);
    return minimapPixelToWorld(e.clientX - bounds.left, e.clientY - bounds.top, arenaId, fieldRect);
  };

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const world = toWorldCoords(e);
    if (!world) return;
    setLocalPings((prev) => [...prev.slice(-6), { id: pingSeqRef.current++, x: world.x, y: world.y, team: viewerTeam, createdAtMs: Date.now(), ttlMs: 3200 }]);
    onPing?.(world.x, world.y, arenaId);
    if (e.shiftKey) onTacticalMove?.(world.x, world.y, arenaId);
  };

  const handleCanvasContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!onTacticalMove) return;
    e.preventDefault();
    const world = toWorldCoords(e);
    if (world) onTacticalMove(world.x, world.y, arenaId);
  };

  const hasBottomStrip = Boolean(bottomDockSlot || (!embedded && showMouseStrip));
  const minimapBody = (
    <div className="flex flex-col items-end gap-[6px]">
      {rightDockSlot && <div className="pointer-events-auto">{rightDockSlot}</div>}
      {collapsed ? (
        <button type="button" onClick={() => setCollapsed(false)} className="pointer-events-auto rounded-[3px] border border-[#454950] bg-[#141922]/85 px-2.5 py-1 text-[12px] font-medium text-[#DAE2EC] hover:border-[#00DBFF]/70 hover:text-white transition cursor-pointer" data-minimap-expand-btn>
          小地图 ◂
        </button>
      ) : (
        <div className="pointer-events-auto group relative overflow-hidden rounded-[2px] border border-[#454950]/75 bg-[#0D131A]/85 shadow-[0_6px_20px_rgba(0,0,0,0.45)]" style={{ width: canvasWidth }} data-official-minimap-frameless>
          {arenaId === 'rmul2027_3v3' && resolved3v3Zones.length > 0 && <div className="px-1 pt-1"><ControlZoneStrip zones={resolved3v3Zones} /></div>}
          <canvas ref={canvasRef} onClick={handleCanvasClick} onContextMenu={handleCanvasContextMenu} style={{ width: canvasWidth, height: canvasHeight }} className="block cursor-crosshair" aria-label="官方小地图" />
          <button type="button" onClick={() => setCollapsed(true)} title="收起小地图" aria-label="收起小地图" className="absolute right-1 top-1 flex h-[20px] w-[20px] items-center justify-center rounded-[2px] bg-[#0B1018]/65 text-[11px] text-[#B8C6D6] opacity-55 transition hover:bg-[#0B1018]/92 hover:text-white group-hover:opacity-100 cursor-pointer">▾</button>
        </div>
      )}
      {bottomDockSlot ? <div className="pointer-events-auto">{bottomDockSlot}</div> : !embedded && showMouseStrip ? <OfficialMouseInputStrip mouseInput={mouseInput} width={canvasWidth} height={44} /> : null}
    </div>
  );

  if (embedded) return minimapBody;
  const bottomOffset = hasBottomStrip ? Math.max(42, Math.round((OFFICIAL_MINIMAP_BOTTOM_PX - 50) * scale)) : Math.max(42, Math.round(OFFICIAL_MINIMAP_BOTTOM_PX * scale));
  return (
    <div className="pointer-events-none fixed z-20" style={{ right: Math.round(OFFICIAL_MINIMAP_RIGHT_PX * scale), bottom: bottomOffset, transform: `scale(${scale})`, transformOrigin: 'bottom right' }} data-official-minimap-dock>
      {minimapBody}
    </div>
  );
}
