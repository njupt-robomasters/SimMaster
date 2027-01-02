import React, { useEffect, useMemo, useId, useRef, useState } from 'react';
import type { ArenaId, MatchSnapshot, TeamSide } from '@/contracts';
import { useI18n } from '@/i18n';
import type { ControlZoneDisplayItem, MinimapPing, MinimapRobotPose, MouseInputDisplayState } from './hudTypes';
import {
  fortressStatus, type MinimapFieldRect, baseZonePixels, computeHudScale, computeMinimapFieldRect, filterVisibleRobotsForMinimap,
  getRobotNumber, hasOfficial7v7Props, minimapPixelToWorld,
  RMUC_7V7_STRUCTURES, TACTICAL_COLORS, worldToMinimapPixel,
  worldYawToMinimapAngleRad, resolveMapVisibility,
} from './hudUtils';
import { RefereeTerritoryKind } from '@/sim/referee/RuleSet2027';
import { getZonesForArena, ZoneKind } from '@/sim/referee/arenaGeometry2027';
import { MOUSE_STRIP_HEIGHT, OfficialMouseInputStrip } from '@/ui/arena/OfficialMouseInputStrip';
import { scoreboardTeam } from './scoreboard/bar/scoreboardState';
import { resolveOutpostRingState } from './scoreboard/scoreboardHelpers';
import { useMinimapImageUrl } from './useMinimapImageUrl';

const OFFICIAL_RED = '#E63946';
const OFFICIAL_RED_BRIGHT = '#FF4655';
const OFFICIAL_BLUE = '#1FA4F5';
const OFFICIAL_BLUE_BRIGHT = '#28B2FF';

/** Official RoboMaster 2026 Student Client minimap dimensions (`28:15` aspect = `1.869:1`). */
export const OFFICIAL_MINIMAP_WIDTH = 400;
export const OFFICIAL_MINIMAP_HEIGHT = 214;
export const OFFICIAL_MINIMAP_RIGHT_PX = 18;
export const OFFICIAL_MINIMAP_BOTTOM_PX = 94;
const NO_PINGS: readonly MinimapPing[] = [];
/** Persist decoded minimap background bitmaps across collapse/expand and remounts. */
const MINIMAP_IMAGE_CACHE = new Map<string, HTMLImageElement | null>();

export interface MinimapOverlayProps {
  snapshot: MatchSnapshot;
  viewerTeam: TeamSide;
  assistInfoEnhanced?: boolean;
  controlsOnly?: boolean;
  /** Hides the entire right dock via CSS without unmounting so decoded bitmaps and console state persist. */
  dockHidden?: boolean;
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

  const supply = getZonesForArena(arenaId).find(zone => zone.kind === ZoneKind.Supply)!;
  for (const team of ['red', 'blue'] as const) {
    const sign = team === 'red' ? 1 : -1;
    drawPolygon(ctx, supply.boundary.map(([x, y]) => p(sign * x, sign * y)), '#253244', teamColor[team]);
  }
  const center = p(0, 0);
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
  dockHidden = false,
  collapsed: controlledCollapsed, defaultCollapsed = false, onCollapsedChange,
  canvasWidth = OFFICIAL_MINIMAP_WIDTH, assistInfoEnhanced = true, ...mapProps
}: MinimapOverlayProps) {
  const scale = useLocalHudScale(hudScale);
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
      {controlsOnly ? (
        <div aria-hidden style={{ height: collapsed ? 28 : (mapProps.canvasHeight ?? OFFICIAL_MINIMAP_HEIGHT) }} />
      ) : (
        <InteractiveMinimap {...mapProps} assistInfoEnhanced={assistInfoEnhanced} canvasWidth={canvasWidth}
          dockHidden={dockHidden} collapsed={collapsed} onCollapsedChange={setCollapsed} />
      )}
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
    <div
      className={`pointer-events-none fixed z-20 ${dockHidden ? 'hidden' : ''}`}
      style={{
        right: Math.round(OFFICIAL_MINIMAP_RIGHT_PX * scale),
        bottom: bottomOffset,
        transform: `scale(${scale})`,
        transformOrigin: 'bottom right',
        ...(dockHidden ? { display: 'none' } : undefined),
      }}
      hidden={dockHidden}
      data-official-minimap-dock
      data-minimap-dock-hidden={dockHidden ? 'true' : undefined}
      aria-hidden={dockHidden || undefined}
    >
      {minimapBody}
    </div>
  );
}

function InteractiveMinimap({
  snapshot, viewerTeam, assistInfoEnhanced = true, dockHidden = false, robots, pings = NO_PINGS,
  collapsed, onCollapsedChange: setCollapsed, onPing, onTacticalMove, onToggleBigMap,
  canvasWidth = OFFICIAL_MINIMAP_WIDTH, canvasHeight = OFFICIAL_MINIMAP_HEIGHT,
}: MinimapOverlayProps & { collapsed: boolean; onCollapsedChange: (next: boolean) => void }) {
  const { t } = useI18n();
  const [localPings, setLocalPings] = useState<MinimapPing[]>([]);
  const rect = useMemo(
    () => computeMinimapFieldRect(canvasWidth, canvasHeight, snapshot.arenaId),
    [canvasWidth, canvasHeight, snapshot.arenaId],
  );
  const [imgTick, setImgTick] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pingSeqRef = useRef(1);

  const arenaId = snapshot.arenaId;
  const imgUrl = useMinimapImageUrl(arenaId);
  const mode = resolveMapVisibility(viewerTeam, assistInfoEnhanced);
  const isControlledPings = Boolean(onPing);
  const allPings = useMemo(
    () => {
      const marks = isControlledPings || !localPings.length ? pings : [...pings, ...localPings];
      return mode === 'team' ? marks.filter(p => p.team === viewerTeam) : marks;
    },
    [isControlledPings, pings, localPings, mode, viewerTeam],
  );

  useEffect(() => {
    setLocalPings((prev) => (prev.length === 0 ? prev : []));
  }, [arenaId]);

  useEffect(() => {
    if (!imgUrl || typeof Image === 'undefined') return;
    const cached = MINIMAP_IMAGE_CACHE.get(imgUrl);
    if (cached && cached.complete && cached.naturalWidth > 0) return;
    if (MINIMAP_IMAGE_CACHE.has(imgUrl)) return;
    MINIMAP_IMAGE_CACHE.set(imgUrl, null);
    const img = new Image();
    img.onload = () => { MINIMAP_IMAGE_CACHE.set(imgUrl, img); setImgTick((t) => t + 1); };
    img.onerror = () => { MINIMAP_IMAGE_CACHE.delete(imgUrl); };
    img.src = imgUrl;
  }, [imgUrl, collapsed, dockHidden]);

  const dpr = typeof window === 'undefined' ? 1 : Math.min(window.devicePixelRatio || 1, 2);
  useEffect(() => {
    if (collapsed || dockHidden) return;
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

    const drawRect = computeMinimapFieldRect(cssW, cssH, arenaId);
    const bgImg = imgUrl && MINIMAP_IMAGE_CACHE.get(imgUrl);

    if (bgImg && bgImg.complete && bgImg.naturalWidth > 0) {
      ctx.drawImage(bgImg, drawRect.x, drawRect.y, drawRect.width, drawRect.height);
    } else if (hasOfficial7v7Props(arenaId)) {
      drawRmucTerrainFallback(ctx, drawRect, arenaId);
    } else {
      ctx.fillStyle = '#0D131A';
      ctx.fillRect(drawRect.x, drawRect.y, drawRect.width, drawRect.height);
      ctx.strokeStyle = 'rgba(143,163,184,0.16)';
      ctx.lineWidth = 0.8;
      for (let i = 1; i < 4; i++) {
        const gx = drawRect.x + (drawRect.width * i) / 4;
        ctx.beginPath(); ctx.moveTo(gx, drawRect.y); ctx.lineTo(gx, drawRect.y + drawRect.height); ctx.stroke();
      }
      ctx.beginPath(); ctx.moveTo(drawRect.x, drawRect.y + drawRect.height * 0.5); ctx.lineTo(drawRect.x + drawRect.width, drawRect.y + drawRect.height * 0.5); ctx.stroke();
    }

    ctx.strokeStyle = 'rgba(130,150,174,0.34)'; ctx.lineWidth = 1; ctx.strokeRect(drawRect.x, drawRect.y, drawRect.width, drawRect.height);
  }, [arenaId, canvasHeight, canvasWidth, collapsed, dockHidden, imgTick, imgUrl, dpr]);

  const toWorldCoords = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const bounds = canvas.getBoundingClientRect();
    const x = (e.clientX - bounds.left) * canvasWidth / (bounds.width || canvasWidth);
    const y = (e.clientY - bounds.top) * canvasHeight / (bounds.height || canvasHeight);
    return minimapPixelToWorld(x, y, arenaId, rect);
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
    onToggleBigMap?.();
  };

  return collapsed ? (
    <button
      type="button"
      onClick={() => setCollapsed(false)}
      title={t('web.minimap.expand')}
      aria-label={t('web.minimap.expand')}
      className="pointer-events-auto flex items-center gap-1.5 rounded-[3px] border border-[#454950] bg-[#141922]/88 px-3 py-1 text-[12px] font-medium text-[#DAE2EC] shadow-[0_4px_14px_rgba(0,0,0,0.45)] hover:border-[#00DBFF]/70 hover:text-white transition cursor-pointer"
      data-minimap-expand-btn
    >
      <span>{t('web.minimap.label')}</span>
      <span className="text-[#7CE6FC]">▴</span>
    </button>
  ) : (
    <div className="pointer-events-auto group relative overflow-hidden rounded-[2px] ring-1 ring-[#454950]/75 bg-[#0D131A]/85 shadow-[0_6px_20px_rgba(0,0,0,0.45)]" style={{ width: canvasWidth }} data-official-minimap-frameless>
      <canvas ref={canvasRef} onClick={handleCanvasClick} onContextMenu={handleCanvasContextMenu} style={{ width: canvasWidth, height: canvasHeight }} className="block cursor-crosshair" aria-label={t('web.minimap.canvasAria')} />
      <svg className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden viewBox={`0 0 ${canvasWidth} ${canvasHeight}`}>
        <MapMarkers snapshot={snapshot} viewerTeam={viewerTeam} assistInfoEnhanced={assistInfoEnhanced} robots={robots} rect={rect} pings={allPings} />
      </svg>
      <div className="absolute right-1 top-1 flex items-center gap-1">
        {onToggleBigMap && <button
          type="button"
          onClick={handleToggleBigMap}
          title={t('web.minimap.openBigMapTitle')}
          aria-label={t('web.minimap.openBigMapAria')}
          data-minimap-bigmap-btn
          className="flex h-[20px] w-[20px] items-center justify-center rounded-[2px] bg-[#0B1018]/65 text-[11px] text-[#B8C6D6] opacity-65 transition hover:bg-[#0B1018]/92 hover:text-[#7CE6FC] group-hover:opacity-100 cursor-pointer"
        >
          ⤢
        </button>}
        <button
          type="button"
          onClick={() => setCollapsed(true)}
          title={t('web.minimap.collapse')}
          aria-label={t('web.minimap.collapse')}
          data-minimap-collapse-btn
          className="flex h-[20px] w-[20px] items-center justify-center rounded-[2px] bg-[#0B1018]/65 text-[11px] text-[#B8C6D6] opacity-65 transition hover:bg-[#0B1018]/92 hover:text-white group-hover:opacity-100 cursor-pointer"
        >
          ▾
        </button>
      </div>
    </div>
  );
}

const teamColor = { red: OFFICIAL_RED, blue: OFFICIAL_BLUE };

type MapMarkersProps = Pick<MinimapOverlayProps, 'snapshot' | 'robots' | 'viewerTeam'> & {
  assistInfoEnhanced: boolean;
  rect: MinimapFieldRect;
  large?: boolean;
  pings: readonly MinimapPing[];
};

function Ring({ radius, progress, color, width }: { radius: number; progress: number; color: string; width: number }) {
  return <g fill="none" strokeWidth={width}>
    <circle r={radius} stroke="#556170" />
    {progress > 0 && <circle r={radius} stroke={color} pathLength={1} strokeDasharray={Math.min(1, progress) + ' 1'} transform="rotate(-90)" />}
  </g>;
}

function Structures({ snapshot, rect, large, team }: Pick<MapMarkersProps, 'snapshot' | 'rect' | 'large'> & { team: 'red' | 'blue' }) {
  const { language } = useI18n();
  const color = teamColor[team];
  const enemy = team === 'red' ? OFFICIAL_BLUE_BRIGHT : OFFICIAL_RED_BRIGHT;
  const zone = snapshot.territories.find(t => t.team === team && t.kind === RefereeTerritoryKind.Base);
  const owner = zone && zone.temporaryOwner !== 'none' ? zone.temporaryOwner : zone?.fullOwner ?? team;
  const zoneActive = zone && (zone.temporaryOwner !== 'none' || zone.captureProgressSeconds > 0 || zone.fullOwner !== team);
  const { territory, metric, outpostHp, invincible } = scoreboardTeam(snapshot, team, true);
  const post = resolveOutpostRingState(team, territory, language);
  const isTempGlyph = post.glyph !== 'A';
  const rebuilds = snapshot[team === 'red' ? 'redOutpostRebuilds' : 'blueOutpostRebuilds'] ?? 0;
  const fort = fortressStatus(snapshot, team);
  const line = large ? 2.6 : 1.8;
  const r = rect.scale;
  const staticGeom = useMemo(() => {
    const project = ({ x, y }: { x: number; y: number }) => worldToMinimapPixel(x, y, snapshot.arenaId, rect);
    const base = project(RMUC_7V7_STRUCTURES[team === 'red' ? 'redBase' : 'blueBase']);
    const outpost = project(RMUC_7V7_STRUCTURES[team === 'red' ? 'redOutpost' : 'blueOutpost']);
    const fortress = project(RMUC_7V7_STRUCTURES[team === 'red' ? 'redFortress' : 'blueFortress']);
    const hex = Array.from({ length: 6 }, (_, i) => {
      const angle = i * Math.PI / 3;
      return [Math.cos(angle) * 1.2 * rect.scale, Math.sin(angle) * 1.2 * rect.scale].join(',');
    }).join(' ');
    const basePolyPoints = baseZonePixels(team, rect).map(pt => [pt.x, pt.y].join(',')).join(' ');
    return { base, outpost, fortress, hex, basePolyPoints };
  }, [snapshot.arenaId, team, rect.x, rect.y, rect.width, rect.height, rect.scale]);
  const { base, outpost, fortress, hex, basePolyPoints } = staticGeom;
  return <>
    <g data-bigmap-structure={large ? team + '-base' : undefined}>
      <polygon points={basePolyPoints}
        fill={teamColor[owner]} fillOpacity={zoneActive ? 0.29 : 0.1} stroke={teamColor[owner]} strokeWidth={zoneActive ? line : 1} />
      <g transform={`translate(${base.x} ${base.y})`}>
        <Ring radius={r * 0.94} progress={metric.value / metric.max} color={color} width={line} />
        {invincible && <circle r={r * 0.94 + line + 1} fill="none" stroke="#FFE195" strokeWidth={line * 0.72} />}
        {fort.open && <path d="M-3 -3L-6 0 -3 3 M3 -3L6 0 3 3" stroke={enemy} strokeWidth={2} fill="none" transform={large ? 'scale(2)' : undefined} />}
      </g>
    </g>
    <g transform={`translate(${fortress.x} ${fortress.y})`} data-bigmap-structure={large ? team + '-fortress' : undefined}>
      {(fort.defended || fort.open) && <polygon points={hex} fill="none" stroke={fort.open ? enemy : color} strokeWidth={line} />}
      {fort.progress > 0 && <Ring radius={0.82 * r} progress={fort.progress} width={line}
        color={fort.holding && !fort.open ? TACTICAL_COLORS.gold : enemy} />}
    </g>
    <g transform={`translate(${outpost.x} ${outpost.y})`} data-bigmap-structure={large ? team + '-outpost' : undefined}
      data-minimap-structure={large ? undefined : team + '-outpost'}
      textAnchor="middle" dominantBaseline="central" fontSize={large ? 15 : 10} fontWeight={700}>
      <circle r={0.7 * r} fill="#0B101AD9" />
      <Ring radius={0.7 * r} progress={outpostHp / 1000} color={teamColor[territory?.fullOwner ?? team]} width={line} />
      {post.mode !== 'full' && <Ring radius={0.7 * r + line + 1} progress={post.progress} color={post.activeColor} width={line} />}
      {isTempGlyph && <text fill={post.activeColor}>{post.glyph}</text>}
      {rebuilds > 0 && <text fill="white" stroke="#101722" paintOrder="stroke" strokeWidth={2}
        y={isTempGlyph ? 1.45 * r : 0}>×{rebuilds}</text>}
    </g>
  </>;
}

function PingMarker({ ping, large, x, y }: { ping: MinimapPing; large?: boolean; x: number; y: number }) {
  const group = useRef<SVGGElement>(null);
  const ring = useRef<SVGCircleElement>(null);
  const { createdAtMs, ttlMs = 3200 } = ping;
  const [expired, setExpired] = useState(() => Date.now() >= createdAtMs + ttlMs);
  useEffect(() => {
    if (expired) return;
    let frame: number;
    const draw = () => {
      const age = Math.max(0, Date.now() - createdAtMs);
      if (age >= ttlMs) {
        setExpired(true);
        return;
      }
      if (!group.current || !ring.current) return;
      group.current.style.opacity = String(1 - age / ttlMs);
      ring.current.setAttribute('r', String((large ? 9 : 6) + (age * 0.03) % (large ? 20 : 15)));
      frame = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(frame);
  }, [createdAtMs, ttlMs, large, expired]);
  if (expired) return null;
  const color = ping.team === 'red' ? OFFICIAL_RED_BRIGHT : ping.team === 'blue' ? OFFICIAL_BLUE_BRIGHT : TACTICAL_COLORS.gold;
  return <g ref={group} data-bigmap-ping={large ? ping.id : undefined} data-minimap-ping={large ? undefined : ping.id}>
    <circle ref={ring} cx={x} cy={y} fill="none" stroke={color} strokeWidth={large ? 2 : 1.7} />
    <circle cx={x} cy={y} r={large ? 3.8 : 3} fill={color} />
    {large && ping.label && <text x={x} y={y - 12} textAnchor="middle" fill={color} fontSize={10} fontWeight={700}>{ping.label}</text>}
  </g>;
}

export function MapMarkers({ snapshot, robots, viewerTeam, assistInfoEnhanced, rect, large, pings }: MapMarkersProps) {
  const gradient = useId();
  const visible = filterVisibleRobotsForMinimap(robots, viewerTeam, assistInfoEnhanced);
  const degrees = (yaw: number) => worldYawToMinimapAngleRad(yaw) * 180 / Math.PI;
  return <>
    {hasOfficial7v7Props(snapshot.arenaId) && (['red', 'blue'] as const).map(team =>
      <Structures key={team} team={team} snapshot={snapshot} rect={rect} large={large} />)}
    <defs>
      <radialGradient id={gradient} gradientUnits="userSpaceOnUse" cx="0" cy="0" r="25">
        <stop stopColor="#A8FD2D" stopOpacity="0.46" />
        <stop offset="1" stopColor="#A8FD2D" stopOpacity="0" />
      </radialGradient>
    </defs>
    {visible.map(robot => {
      const { x, y } = worldToMinimapPixel(robot.x, robot.y, snapshot.arenaId, rect);
      const { robotId, isAlive, isLocalPlayer, yawRad, team } = robot;
      const stroke = isLocalPlayer ? '#A8FD2D' : isAlive ? 'white' : '#99A3AE';
      return <g key={robotId} data-bigmap-robot={large ? robotId : undefined} data-bigmap-team={large ? team : undefined}
        data-bigmap-local={large && isLocalPlayer ? true : undefined} data-minimap-robot={large ? undefined : robotId}
        transform={`translate(${x} ${y}) scale(${large ? 1.55 : 1})`}>
        {isLocalPlayer && isAlive && <path d="M0 0 L22.6 -10.65 A25 25 0 0 1 22.6 10.65 Z" fill={`url(#${gradient})`}
          transform={`rotate(${degrees(robot.gimbalYawRad ?? yawRad)})`} />}
        {isAlive && <path d="M7 -3 L12 0 7 3Z" fill={stroke} stroke="#131922" strokeWidth={0.5} transform={`rotate(${degrees(yawRad)})`} />}
        <circle r={isLocalPlayer ? 6 : 5.4} fill={isAlive ? teamColor[team] : '#303A46'} stroke={stroke} strokeWidth={isLocalPlayer ? 1.6 : 1} />
        <text textAnchor="middle" dominantBaseline="central" fill={isAlive ? 'white' : '#B7C1CF'} fontFamily="Consolas, monospace"
          fontSize={isAlive ? 9 : 11} fontWeight={800}>{isAlive ? getRobotNumber(robotId) : '×'}</text>
      </g>;
    })}
    {pings.map(ping => <PingMarker key={[ping.id, ping.createdAtMs, ping.ttlMs].join(':')} ping={ping} large={large}
      {...worldToMinimapPixel(ping.x, ping.y, snapshot.arenaId, rect)} />)}
  </>;
}
