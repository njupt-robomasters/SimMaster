import React, { useEffect, useMemo, useRef, useState } from 'react';
import { MinimapVisibilityMode, type ArenaId, type MatchSnapshot, type TeamSide } from '@/contracts';
import type { ControlZoneDisplayItem, MinimapPing, MinimapRobotPose, MouseInputDisplayState } from './hudTypes';
import {
  baseZonePixels, computeHudScale, computeMinimapFieldRect, filterVisibleRobotsForMinimap,
  getRobotNumber, hasOfficial7v7Props, minimapPixelToWorld,
  RMUC_7V7_STRUCTURES, TACTICAL_COLORS, worldToMinimapPixel,
  worldYawToMinimapAngleRad, resolveMapVisibility,
} from './hudUtils';
import { useMinimapImageUrl } from './useMinimapImageUrl';

const OFFICIAL_RED = '#E63946';
const OFFICIAL_RED_BRIGHT = '#FF4655';
const OFFICIAL_BLUE = '#1FA4F5';
const OFFICIAL_BLUE_BRIGHT = '#28B2FF';
import { MOUSE_STRIP_HEIGHT, OfficialMouseInputStrip } from '@/ui/arena/OfficialMouseInputStrip';

/** Official RoboMaster 2026 Student Client minimap dimensions (`28:15` aspect = `1.869:1`). */
export const OFFICIAL_MINIMAP_WIDTH = 400;
export const OFFICIAL_MINIMAP_HEIGHT = 214;
export const OFFICIAL_MINIMAP_RIGHT_PX = 18;
export const OFFICIAL_MINIMAP_BOTTOM_PX = 94;
const NO_PINGS: readonly MinimapPing[] = [];

export interface MinimapOverlayProps {
  snapshot: MatchSnapshot;
  viewerTeam: TeamSide;
  minimapVisibility: MinimapVisibilityMode;
  controlsOnly?: boolean;
  robots: readonly MinimapRobotPose[];
  observerPose?: { x: number; y: number; yawRad: number };
  pings?: readonly MinimapPing[];
  /** Controlled collapsed state for the minimap canvas (does NOT hide rightDockSlot / bottomDockSlot). */
  collapsed?: boolean;
  /** Uncontrolled initial collapsed state when `collapsed` is omitted. */
  defaultCollapsed?: boolean;
  /** Fired whenever the user clicks the minimap collapse (`▾`) or expand (`小地图 ▴`) button. */
  onCollapsedChange?: (collapsed: boolean) => void;
  onPing?: (worldX: number, worldY: number, arenaId: ArenaId) => void;
  onTacticalMove?: (worldX: number, worldY: number, arenaId: ArenaId) => void;
  onToggleBigMap?: () => void;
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
  drawRegularPoly(ctx, redSup.x, redSup.y, 1.8 * rect.scale, 8, Math.PI / 8, 'rgba(230,57,70,0.75)', '#253244');
  drawRegularPoly(ctx, blueSup.x, blueSup.y, 1.8 * rect.scale, 8, Math.PI / 8, 'rgba(31,164,245,0.75)', '#253244');
  drawRegularPoly(ctx, center.x, center.y, 0.92 * rect.scale, 8, Math.PI / 8, 'rgba(255,255,255,0.72)', '#111822');

  const rf = p(RMUC_7V7_STRUCTURES.redFortress.x, RMUC_7V7_STRUCTURES.redFortress.y);
  const bf = p(RMUC_7V7_STRUCTURES.blueFortress.x, RMUC_7V7_STRUCTURES.blueFortress.y);
  drawRegularPoly(ctx, rf.x, rf.y, 1.12 * rect.scale, 6, 0, 'rgba(230,57,70,0.85)', 'rgba(30,42,56,0.85)');
  drawRegularPoly(ctx, bf.x, bf.y, 1.12 * rect.scale, 6, 0, 'rgba(31,164,245,0.85)', 'rgba(30,42,56,0.85)');
}

/**
 * Frameless 1:1 Official Bottom-Right Minimap (`400 × 214 px`, 28:15 proportion)
 * anchored directly above the `触发 / 控制` strip (`right: 18px, bottom: 94px` at 1080p)
 * with unobtrusive corner collapse control and zero bulky title-bar chrome.
 */
export function MinimapOverlay({
  rightDockSlot, bottomDockSlot, mouseInput, showMouseStrip = true, hudScale, embedded = false, controlsOnly = false,
  collapsed: controlledCollapsed, defaultCollapsed = false, onCollapsedChange,
  canvasWidth = OFFICIAL_MINIMAP_WIDTH, ...mapProps
}: MinimapOverlayProps) {
  const scale = useLocalHudScale(hudScale);
  const mode = resolveMapVisibility(mapProps.viewerTeam, mapProps.minimapVisibility);
  const [internalCollapsed, setInternalCollapsed] = useState(defaultCollapsed);
  const isControlledCollapsed = controlledCollapsed !== undefined;
  const collapsed = isControlledCollapsed ? controlledCollapsed : internalCollapsed;
  const setCollapsed = (next: boolean) => {
    if (!isControlledCollapsed) {
      setInternalCollapsed(next);
    }
    onCollapsedChange?.(next);
  };
  const hasBottomStrip = Boolean(bottomDockSlot || (!embedded && showMouseStrip));
  const minimapBody = (
    <div className="flex flex-col items-end gap-[6px]">
      {rightDockSlot && <div className="pointer-events-auto">{rightDockSlot}</div>}
      {/* Keep the console under the pointer as the competition surface disappears. */}
      {mode !== MinimapVisibilityMode.Off && (controlsOnly ? (
        <div aria-hidden style={{ height: collapsed ? 28 : (mapProps.canvasHeight ?? OFFICIAL_MINIMAP_HEIGHT) + 2 }} />
      ) : (
        <InteractiveMinimap {...mapProps} minimapVisibility={mode} canvasWidth={canvasWidth}
          collapsed={collapsed} onCollapsedChange={setCollapsed} />
      ))}
      {controlsOnly ? (
        hasBottomStrip && <div aria-hidden style={{ height: MOUSE_STRIP_HEIGHT }} />
      ) : bottomDockSlot ? (
        <div className="pointer-events-auto">{bottomDockSlot}</div>
      ) : !embedded && showMouseStrip ? (
        <OfficialMouseInputStrip
          leftHeld={Boolean(mouseInput?.left)}
          rightHeld={Boolean(mouseInput?.right)}
          middleHeld={Boolean(mouseInput?.middle)}
          connected={mouseInput?.connected !== false}
          triggerText={mouseInput?.triggerLabel}
          controlText={mouseInput?.controlLabel}
          width={canvasWidth}
        />
      ) : null}
    </div>
  );

  if (embedded) return minimapBody;
  const bottomOffset = hasBottomStrip ? Math.max(42, Math.round((OFFICIAL_MINIMAP_BOTTOM_PX - MOUSE_STRIP_HEIGHT) * scale)) : Math.max(42, Math.round(OFFICIAL_MINIMAP_BOTTOM_PX * scale));
  return (
    <div className="pointer-events-none fixed z-20" style={{ right: Math.round(OFFICIAL_MINIMAP_RIGHT_PX * scale), bottom: bottomOffset, transform: `scale(${scale})`, transformOrigin: 'bottom right' }} data-official-minimap-dock>
      {minimapBody}
    </div>
  );
}

function InteractiveMinimap({
  snapshot, viewerTeam, minimapVisibility, robots, pings = NO_PINGS,
  collapsed, onCollapsedChange: setCollapsed, onPing, onTacticalMove, onToggleBigMap,
  canvasWidth = OFFICIAL_MINIMAP_WIDTH, canvasHeight = OFFICIAL_MINIMAP_HEIGHT,
}: MinimapOverlayProps & { collapsed: boolean; onCollapsedChange: (next: boolean) => void }) {
  const [localPings, setLocalPings] = useState<MinimapPing[]>([]);
  const [pingAnimTick, setPingAnimTick] = useState(0);
  const [imgTick, setImgTick] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imageCacheRef = useRef<Map<string, HTMLImageElement | null>>(new Map());
  const pingSeqRef = useRef(1);

  const arenaId = snapshot.arenaId;
  const imgUrl = useMinimapImageUrl(arenaId);
  const isControlledPings = Boolean(onPing);
  const allPings = useMemo(
    () => {
      const marks = isControlledPings || !localPings.length ? pings : [...pings, ...localPings];
      return minimapVisibility === MinimapVisibilityMode.TeamOnly ? marks.filter(p => p.team === viewerTeam) : marks;
    },
    [isControlledPings, pings, localPings, minimapVisibility, viewerTeam],
  );

  useEffect(() => {
    setLocalPings((prev) => (prev.length === 0 ? prev : []));
  }, [arenaId]);

  useEffect(() => {
    if (!imgUrl || typeof Image === 'undefined' || imageCacheRef.current.has(imgUrl)) return;
    imageCacheRef.current.set(imgUrl, null);
    const img = new Image();
    img.onload = () => { imageCacheRef.current.set(imgUrl, img); setImgTick((t) => t + 1); };
    img.onerror = () => { imageCacheRef.current.set(imgUrl, null); };
    img.src = imgUrl;
  }, [imgUrl]);

  const pingDeadline = allPings.reduce((end, ping) => Math.max(end, ping.createdAtMs + (ping.ttlMs ?? 3200)), 0);
  useEffect(() => {
    if (collapsed || pingDeadline <= Date.now()) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      if (now >= pingDeadline) window.clearInterval(timer);
      if (!isControlledPings) {
        setLocalPings((prev) => prev.filter((p) => now - p.createdAtMs < (p.ttlMs ?? 3200)));
      }
      setPingAnimTick((t) => (t + 1) % 10000);
    }, 100);
    return () => window.clearInterval(timer);
  }, [pingDeadline, isControlledPings, collapsed]);

  // Only ownership and fortress highlighting affect the map. The referee rebuilds
  // territory records every tick, including while the map is completely still.
  const redOutpostOwner = snapshot.territories.find((t) => t.team === 'red' && t.kind === 0)?.fullOwner ?? 'red';
  const blueOutpostOwner = snapshot.territories.find((t) => t.team === 'blue' && t.kind === 0)?.fullOwner ?? 'blue';
  const highlightFortress = (team: 'red' | 'blue') => {
    const ft = snapshot.territories.find((t) => t.team === team && t.kind === 1);
    return Boolean(ft && (ft.captureProgressSeconds > 0 || ft.temporaryOwner !== 'none'));
  };
  const redHighlight = highlightFortress('red'), blueHighlight = highlightFortress('blue');
  const dpr = typeof window === 'undefined' ? 1 : Math.min(window.devicePixelRatio || 1, 2);
  useEffect(() => {
    if (collapsed) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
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
    const bgImg = imgUrl && imageCacheRef.current.get(imgUrl);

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

      const drawBase = (team: 'red' | 'blue', px: number, py: number, hp: number, col: string) => {
        const r = 1.8 * rect.scale;
        drawPolygon(ctx, baseZonePixels(team, rect), `${col}26`, col, 1.3);
        ctx.beginPath(); ctx.arc(px, py, r * 0.54, -Math.PI * 0.5, -Math.PI * 0.5 + Math.PI * 2 * Math.max(0, Math.min(1, hp / 10000)));
        ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.stroke();
      };
      drawBase('red', rb.x, rb.y, snapshot.redBaseHp, OFFICIAL_RED);
      drawBase('blue', bb.x, bb.y, snapshot.blueBaseHp, OFFICIAL_BLUE);

      for (const [highlight, pt] of [[redHighlight, rf], [blueHighlight, bf]] as const) {
        if (highlight) {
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
      drawOutpost(
        ro.x,
        ro.y,
        snapshot.redOutpostHp,
        redOutpostOwner === 'red' ? OFFICIAL_RED : OFFICIAL_BLUE,
      );
      drawOutpost(
        bo.x,
        bo.y,
        snapshot.blueOutpostHp,
        blueOutpostOwner === 'red' ? OFFICIAL_RED : OFFICIAL_BLUE,
      );
    }

    const visibleRobots = filterVisibleRobotsForMinimap(robots, viewerTeam, minimapVisibility);
    for (const r of visibleRobots) {
      const pt = worldToMinimapPixel(r.x, r.y, arenaId, rect);
      const isSelf = Boolean(r.isLocalPlayer);
      const teamCol = r.team === 'red' ? OFFICIAL_RED : OFFICIAL_BLUE;
      const angle = worldYawToMinimapAngleRad(r.gimbalYawRad ?? r.yawRad);
      if (isSelf) {
        ctx.beginPath(); ctx.moveTo(pt.x, pt.y);
        ctx.lineTo(pt.x + Math.cos(angle - 0.44) * 24, pt.y + Math.sin(angle - 0.44) * 24);
        ctx.lineTo(pt.x + Math.cos(angle + 0.44) * 24, pt.y + Math.sin(angle + 0.44) * 24);
        ctx.closePath(); ctx.fillStyle = 'rgba(168,253,45,0.28)'; ctx.fill();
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

    const now = Date.now();
    for (const ping of allPings) {
      const age = now - ping.createdAtMs, ttl = ping.ttlMs ?? 3200;
      if (age < 0 || age > ttl) continue;
      const pt = worldToMinimapPixel(ping.x, ping.y, arenaId, rect);
      const col = ping.team === 'red' ? OFFICIAL_RED_BRIGHT : ping.team === 'blue' ? OFFICIAL_BLUE_BRIGHT : TACTICAL_COLORS.gold;
      ctx.globalAlpha = Math.max(0, 1 - age / ttl);
      ctx.beginPath(); ctx.arc(pt.x, pt.y, 6 + ((age * 0.03) % 15), 0, Math.PI * 2); ctx.strokeStyle = col; ctx.lineWidth = 1.7; ctx.stroke();
      ctx.beginPath(); ctx.arc(pt.x, pt.y, 3, 0, Math.PI * 2); ctx.fillStyle = col; ctx.fill();
      ctx.globalAlpha = 1;
    }

    ctx.strokeStyle = 'rgba(130,150,174,0.34)'; ctx.lineWidth = 1; ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);
  }, [
    arenaId, canvasHeight, canvasWidth, collapsed, imgTick, imgUrl, minimapVisibility,
    allPings, pingAnimTick, robots, snapshot.blueBaseHp, snapshot.blueOutpostHp,
    snapshot.redBaseHp, snapshot.redOutpostHp, redOutpostOwner, blueOutpostOwner,
    redHighlight, blueHighlight, dpr, viewerTeam,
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
    if (onPing) {
      onPing(world.x, world.y, arenaId);
    } else {
      setLocalPings((prev) => [
        ...prev.slice(-6),
        { id: pingSeqRef.current++, x: world.x, y: world.y, team: viewerTeam, createdAtMs: Date.now(), ttlMs: 3200 },
      ]);
    }
    if (e.shiftKey) onTacticalMove?.(world.x, world.y, arenaId);
  };

  const handleCanvasContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!onTacticalMove) return;
    e.preventDefault();
    const world = toWorldCoords(e);
    if (world) onTacticalMove(world.x, world.y, arenaId);
  };

  const handleToggleBigMap = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    e.currentTarget.blur();
    if (onToggleBigMap) {
      onToggleBigMap();
      return;
    }
    if (typeof window !== 'undefined') {
      const init: KeyboardEventInit = { key: 'm', code: 'KeyM', bubbles: true, cancelable: true };
      window.dispatchEvent(new KeyboardEvent('keydown', init));
      window.dispatchEvent(new KeyboardEvent('keyup', init));
    }
  };

  return collapsed ? (
    <button
      type="button"
      onClick={() => setCollapsed(false)}
      title="展开小地图"
      aria-label="展开小地图"
      className="pointer-events-auto flex items-center gap-1.5 rounded-[3px] border border-[#454950] bg-[#141922]/88 px-3 py-1 text-[12px] font-medium text-[#DAE2EC] shadow-[0_4px_14px_rgba(0,0,0,0.45)] hover:border-[#00DBFF]/70 hover:text-white transition cursor-pointer"
      data-minimap-expand-btn
    >
      <span>小地图</span>
      <span className="text-[#7CE6FC]">▴</span>
    </button>
  ) : (
    <div className="pointer-events-auto group relative overflow-hidden rounded-[2px] border border-[#454950]/75 bg-[#0D131A]/85 shadow-[0_6px_20px_rgba(0,0,0,0.45)]" style={{ width: canvasWidth }} data-official-minimap-frameless>
      <canvas ref={canvasRef} onClick={handleCanvasClick} onContextMenu={handleCanvasContextMenu} style={{ width: canvasWidth, height: canvasHeight }} className="block cursor-crosshair" aria-label="官方小地图" />
      <div className="absolute right-1 top-1 flex items-center gap-1">
        <button
          type="button"
          onClick={handleToggleBigMap}
          title="展开战术大地图 (M)"
          aria-label="展开战术大地图"
          data-minimap-bigmap-btn
          className="flex h-[20px] w-[20px] items-center justify-center rounded-[2px] bg-[#0B1018]/65 text-[11px] text-[#B8C6D6] opacity-65 transition hover:bg-[#0B1018]/92 hover:text-[#7CE6FC] group-hover:opacity-100 cursor-pointer"
        >
          ⤢
        </button>
        <button
          type="button"
          onClick={() => setCollapsed(true)}
          title="收起小地图"
          aria-label="收起小地图"
          data-minimap-collapse-btn
          className="flex h-[20px] w-[20px] items-center justify-center rounded-[2px] bg-[#0B1018]/65 text-[11px] text-[#B8C6D6] opacity-65 transition hover:bg-[#0B1018]/92 hover:text-white group-hover:opacity-100 cursor-pointer"
        >
          ▾
        </button>
      </div>
    </div>
  );
}
