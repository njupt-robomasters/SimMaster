import React, { useEffect, useRef, useState } from 'react';
import type { ArenaId, MatchSnapshot, TeamSide } from '@/contracts';
import type {
  ControlZoneDisplayItem,
  MinimapPing,
  MinimapRobotPose,
  MouseInputDisplayState,
} from './hudTypes';
import {
  computeMinimapFieldRect,
  derive3v3ControlZones,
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
import { ControlZoneStrip } from './ControlZoneStrip';

export interface OfficialMouseInputStripProps {
  mouseInput?: MouseInputDisplayState;
  width?: number;
  height?: number;
}

/**
 * 1:1 port of `SimMaster.DesignSystem.Controls.OfficialMouseInputStrip` (`418×44` right below minimap):
 * Shows Trigger (`触发`) + Control (`控制`) horizontal telemetry bars + vector mouse glyph + connection pip.
 */
export function OfficialMouseInputStrip({
  mouseInput = { left: false, middle: false, right: false, connected: true },
  width = 418,
  height = 44,
}: OfficialMouseInputStripProps) {
  const connected = mouseInput.connected !== false;

  return (
    <svg
      width={width}
      height={height}
      viewBox="0 0 282 32"
      className="pointer-events-none block shrink-0"
      data-official-mouse-input-strip
      aria-label="键鼠触发与控制状态"
    >
      {/* Row 1: 触发 */}
      <text
        x="0.6"
        y="8.7"
        fill="rgba(6,9,15,0.8)"
        fontSize="9.2"
        fontWeight="500"
        fontFamily='"Microsoft YaHei UI", sans-serif'
      >
        触发
      </text>
      <text
        x="0"
        y="8"
        fill="#B5C2D2"
        fontSize="9.2"
        fontWeight="500"
        fontFamily='"Microsoft YaHei UI", sans-serif'
      >
        触发
      </text>
      <rect x="40" y="1" width="203" height="13" rx="2" fill="rgba(16, 28, 41, 0.68)" />
      {mouseInput.triggerLabel && (
        <text
          x="44"
          y="10.2"
          fill="#E4EEF8"
          fontSize="9.2"
          fontFamily='"Consolas", "Cascadia Mono", monospace'
        >
          {mouseInput.triggerLabel}
        </text>
      )}

      {/* Row 2: 控制 */}
      <text
        x="0.6"
        y="24.2"
        fill="rgba(6,9,15,0.8)"
        fontSize="9.2"
        fontWeight="500"
        fontFamily='"Microsoft YaHei UI", sans-serif'
      >
        控制
      </text>
      <text
        x="0"
        y="23.5"
        fill="#B5C2D2"
        fontSize="9.2"
        fontWeight="500"
        fontFamily='"Microsoft YaHei UI", sans-serif'
      >
        控制
      </text>
      <rect x="40" y="16.5" width="203" height="13" rx="2" fill="rgba(16, 28, 41, 0.68)" />
      {mouseInput.controlLabel && (
        <text
          x="44"
          y="25.7"
          fill="#60D7FC"
          fontSize="9.2"
          fontFamily='"Consolas", "Cascadia Mono", monospace'
        >
          {mouseInput.controlLabel}
        </text>
      )}

      {/* Right-side Vector Mouse Glyph (x=254, y=3, 16.5x24) */}
      <rect
        x="254"
        y="3"
        width="16.5"
        height="24"
        rx="7.8"
        fill="rgba(29, 36, 48, 0.72)"
        stroke="#B4C8DC"
        strokeWidth="1.1"
      />
      {mouseInput.left && (
        <rect x="255.2" y="4.2" width="6.65" height="9.5" rx="3" fill="#F4C461" />
      )}
      {mouseInput.right && (
        <rect x="262.65" y="4.2" width="6.65" height="9.5" rx="3" fill="#FF6B6B" />
      )}
      <line x1="262.25" y1="4" x2="262.25" y2="14.5" stroke="rgba(168,192,212,0.53)" strokeWidth="0.9" />
      <line x1="255" y1="14.5" x2="269.5" y2="14.5" stroke="rgba(168,192,212,0.53)" strokeWidth="0.9" />
      <rect
        x="260.45"
        y="6.2"
        width="3.6"
        height="6.4"
        rx="1"
        fill={mouseInput.middle ? '#39E2FF' : '#90A5BD'}
      />

      {/* Rightmost Connection Status Vertical Pip */}
      <rect
        x="276"
        y="7"
        width="2.2"
        height="16"
        rx="1"
        fill={connected ? '#36D97C' : '#647488'}
      />
    </svg>
  );
}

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
  /** Optional tactical top-down click-to-move handler (triggered on right-click or tactical top-down mode) */
  onTacticalMove?: (worldX: number, worldY: number, arenaId: ArenaId) => void;
  /** Render embedded (without fixed bottom-right positioning) for external right-dock composition */
  embedded?: boolean;
  /** Exact canonical canvas dimensions (default 396x226 matching OfficialMinimapControl) */
  canvasWidth?: number;
  canvasHeight?: number;
  /** Optional 3V3 control zones bar rendered above minimap canvas */
  controlZones?: readonly ControlZoneDisplayItem[];
  /** Optional slot stacked cleanly ABOVE the minimap (e.g. HudConsole) */
  rightDockSlot?: React.ReactNode;
  /** Optional slot stacked cleanly BELOW the minimap (e.g. OfficialMouseInputStrip) */
  bottomDockSlot?: React.ReactNode;
  /** Mouse input state used when rendering default OfficialMouseInputStrip */
  mouseInput?: MouseInputDisplayState;
  showMouseStrip?: boolean;
  hudScale?: number;
}

const VISIBILITY_LABELS: Record<number, string> = {
  0: '官方视野',
  1: '仅友方',
  2: '全局视野',
};

function drawPolygon(
  ctx: CanvasRenderingContext2D,
  pts: ReadonlyArray<{ x: number; y: number }>,
  fill?: string,
  stroke?: string,
  lineWidth = 1,
) {
  if (pts.length < 3) return;
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
}

function drawRegularPoly(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  sides: number,
  rotOffset: number,
  stroke?: string,
  fill?: string,
  lineWidth = 1.2,
) {
  ctx.beginPath();
  for (let i = 0; i < sides; i++) {
    const a = (i * Math.PI * 2) / sides + rotOffset;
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
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
}

function drawRmuc2027ProceduralTerrain(
  ctx: CanvasRenderingContext2D,
  rect: ReturnType<typeof computeMinimapFieldRect>,
  arenaId: ArenaId,
) {
  const p = (wx: number, wy: number) => worldToMinimapPixel(wx, wy, arenaId, rect);

  ctx.fillStyle = '#141B24';
  ctx.fillRect(rect.x, rect.y, rect.width, rect.height);

  // Subtle tactical grid
  ctx.strokeStyle = 'rgba(143, 163, 184, 0.11)';
  ctx.lineWidth = 0.7;
  for (let gx = -10; gx <= 10; gx += 5) {
    const a = p(gx, -8);
    const b = p(gx, 8);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  const midL = p(14, 0);
  const midR = p(-14, 0);
  ctx.beginPath();
  ctx.moveTo(midL.x, midL.y);
  ctx.lineTo(midR.x, midR.y);
  ctx.stroke();

  // Highlands & Stepped Ramps
  drawPolygon(ctx, [p(10, -7.6), p(1.4, -7.6), p(3.8, -3), p(10, -3)], '#232F3E', 'rgba(122,148,176,0.38)');
  drawPolygon(ctx, [p(-10, 7.6), p(-1.4, 7.6), p(-3.8, 3), p(-10, 3)], '#232F3E', 'rgba(122,148,176,0.38)');
  drawPolygon(ctx, [p(10.4, 7.6), p(2.4, 7.6), p(4.2, 3.4), p(10.4, 3.4)], '#1C2736', 'rgba(122,148,176,0.38)');
  drawPolygon(ctx, [p(-10.4, -7.6), p(-2.4, -7.6), p(-4.2, -3.4), p(-10.4, -3.4)], '#1C2736', 'rgba(122,148,176,0.38)');

  // Corner Octagonal Supply Platforms
  const redSupply = p(11.8, -5.1);
  const blueSupply = p(-11.8, 5.1);
  drawRegularPoly(ctx, redSupply.x, redSupply.y, 1.85 * rect.scale, 8, Math.PI / 8, 'rgba(230,57,70,0.72)', '#2B394B');
  drawRegularPoly(ctx, blueSupply.x, blueSupply.y, 1.85 * rect.scale, 8, Math.PI / 8, 'rgba(31,168,232,0.72)', '#2B394B');

  // Central Hexagonal Highland Island & Energy Core
  drawPolygon(
    ctx,
    [p(1, -6.9), p(-3.5, -6.9), p(-4.5, -2.2), p(-4.2, 1.8), p(-1, 6.9), p(3.5, 6.9), p(4.5, 2.2), p(4.2, -1.8)],
    '#273545',
    'rgba(122,148,176,0.42)',
  );
  const center = p(0, 0);
  drawRegularPoly(ctx, center.x, center.y, 0.95 * rect.scale, 8, Math.PI / 8, 'rgba(255,255,255,0.75)', '#151C26');

  // Fortress RFID Buff Pads
  const rf = p(RMUC_7V7_STRUCTURES.redFortress.x, RMUC_7V7_STRUCTURES.redFortress.y);
  const bf = p(RMUC_7V7_STRUCTURES.blueFortress.x, RMUC_7V7_STRUCTURES.blueFortress.y);
  drawRegularPoly(ctx, rf.x, rf.y, 1.15 * rect.scale, 6, 0, 'rgba(230,57,70,0.82)', 'rgba(35,47,62,0.85)');
  drawRegularPoly(ctx, bf.x, bf.y, 1.15 * rect.scale, 6, 0, 'rgba(31,168,232,0.82)', 'rgba(35,47,62,0.85)');
}

/**
 * 1:1 port of `SimMaster.Shell.Controls.OfficialMinimapControl` + `HudConsole.axaml` minimap block:
 * - Exact `418px` card width housing the `396×226` tactical canvas.
 * - Red-left (+X) / Blue-right (-X) orientation with `minimap.png` + rich procedural terrain fallback.
 * - Live robot dots with unit numbers & facing cones, outpost/base HP rings, RFID buff highlights,
 *   3V3 control zones, click-to-ping & Tactical Top click-to-move, respecting `minimapVisibility`.
 */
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
  onTacticalMove,
  embedded = false,
  canvasWidth = 396,
  canvasHeight = 226,
  controlZones,
  rightDockSlot,
  bottomDockSlot,
  mouseInput,
  showMouseStrip = true,
  hudScale = 1,
}: OfficialMinimapCanvasProps) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [localPings, setLocalPings] = useState<MinimapPing[]>([]);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imageCacheRef = useRef<Map<string, HTMLImageElement | null>>(new Map());
  const pingSeqRef = useRef(1);
  const [imgTick, setImgTick] = useState(0);

  const arenaId = snapshot.arenaId;
  const imgUrl = getMinimapImageUrl(arenaId);
  const resolved3v3Zones =
    arenaId === 'rmul2027_3v3' ? derive3v3ControlZones(snapshot, controlZones) : [];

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
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    // Panel background matching OfficialMinimapControl BgBrush
    ctx.fillStyle = 'rgba(16, 20, 27, 0.89)';
    ctx.fillRect(0, 0, cssW, cssH);

    const rect = computeMinimapFieldRect(cssW, cssH, arenaId, 5);
    const bgImg = imageCacheRef.current.get(imgUrl);

    if (bgImg && bgImg.complete && bgImg.naturalWidth > 0) {
      ctx.drawImage(bgImg, rect.x, rect.y, rect.width, rect.height);
    } else if (hasOfficial7v7Props(arenaId)) {
      drawRmuc2027ProceduralTerrain(ctx, rect, arenaId);
    } else {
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

    // 7V7 Base HP Rings, Outpost HP Rings, and Fortress RFID Buff Highlights
    if (hasOfficial7v7Props(arenaId)) {
      const rb = worldToMinimapPixel(RMUC_7V7_STRUCTURES.redBase.x, RMUC_7V7_STRUCTURES.redBase.y, arenaId, rect);
      const bb = worldToMinimapPixel(RMUC_7V7_STRUCTURES.blueBase.x, RMUC_7V7_STRUCTURES.blueBase.y, arenaId, rect);
      const ro = worldToMinimapPixel(RMUC_7V7_STRUCTURES.redOutpost.x, RMUC_7V7_STRUCTURES.redOutpost.y, arenaId, rect);
      const bo = worldToMinimapPixel(RMUC_7V7_STRUCTURES.blueOutpost.x, RMUC_7V7_STRUCTURES.blueOutpost.y, arenaId, rect);
      const rf = worldToMinimapPixel(RMUC_7V7_STRUCTURES.redFortress.x, RMUC_7V7_STRUCTURES.redFortress.y, arenaId, rect);
      const bf = worldToMinimapPixel(RMUC_7V7_STRUCTURES.blueFortress.x, RMUC_7V7_STRUCTURES.blueFortress.y, arenaId, rect);

      const drawBaseHexRing = (px: number, py: number, hp: number, color: string) => {
        const r = 1.85 * rect.scale;
        drawRegularPoly(ctx, px, py, r, 6, 0, color, `${color}26`, 1.3);
        const pct = Math.max(0, Math.min(1, hp / 10000));
        ctx.beginPath();
        ctx.arc(px, py, r * 0.55, -Math.PI * 0.5, -Math.PI * 0.5 + Math.PI * 2 * pct);
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.stroke();
      };
      drawBaseHexRing(rb.x, rb.y, snapshot.redBaseHp, TACTICAL_COLORS.red);
      drawBaseHexRing(bb.x, bb.y, snapshot.blueBaseHp, TACTICAL_COLORS.blue);

      // RFID Fortress Buff Zone Highlights
      const redFortT = snapshot.territories.find((t) => t.team === 'red' && t.kind === 0);
      const blueFortT = snapshot.territories.find((t) => t.team === 'blue' && t.kind === 0);
      if (redFortT && (redFortT.captureProgressSeconds > 0 || redFortT.temporaryOwner !== 'none')) {
        drawRegularPoly(ctx, rf.x, rf.y, 1.2 * rect.scale, 6, 0, '#F4C461', 'rgba(244,196,97,0.22)', 1.5);
      }
      if (blueFortT && (blueFortT.captureProgressSeconds > 0 || blueFortT.temporaryOwner !== 'none')) {
        drawRegularPoly(ctx, bf.x, bf.y, 1.2 * rect.scale, 6, 0, '#F4C461', 'rgba(244,196,97,0.22)', 1.5);
      }

      const drawOutpostRing = (px: number, py: number, hp: number, color: string) => {
        const r = Math.max(6, 0.72 * rect.scale);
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
          ctx.lineWidth = 2.3;
          ctx.stroke();
        }
      };
      drawOutpostRing(ro.x, ro.y, snapshot.redOutpostHp, TACTICAL_COLORS.red);
      drawOutpostRing(bo.x, bo.y, snapshot.blueOutpostHp, TACTICAL_COLORS.blue);
    }

    // 3V3 Control Zone Overlays with capture progress bar
    if (arenaId === 'rmul2027_3v3') {
      for (const zone of RMUL_3V3_CONTROL_ZONES) {
        const p0 = worldToMinimapPixel(zone.x - zone.halfW, zone.y - zone.halfD, arenaId, rect);
        const p1 = worldToMinimapPixel(zone.x + zone.halfW, zone.y + zone.halfD, arenaId, rect);
        const zx = Math.min(p0.x, p1.x);
        const zy = Math.min(p0.y, p1.y);
        const zw = Math.abs(p1.x - p0.x);
        const zh = Math.abs(p1.y - p0.y);
        const st = resolved3v3Zones.find((z) => z.id === zone.id);
        const owner = st?.owner ?? null;
        ctx.fillStyle =
          owner === 'red'
            ? 'rgba(230,57,70,0.25)'
            : owner === 'blue'
              ? 'rgba(31,168,232,0.25)'
              : 'rgba(138, 155, 176, 0.16)';
        ctx.strokeStyle = st?.contested
          ? '#F4C461'
          : owner === 'red'
            ? 'rgba(230,57,70,0.85)'
            : owner === 'blue'
              ? 'rgba(31,168,232,0.85)'
              : 'rgba(160, 180, 200, 0.55)';
        ctx.lineWidth = st?.contested ? 1.5 : 1.1;
        ctx.fillRect(zx, zy, zw, zh);
        ctx.strokeRect(zx, zy, zw, zh);

        if (st && st.progressSec > 0.05) {
          const prog = Math.min(1, st.progressSec / Math.max(0.1, st.maxProgressSec));
          ctx.fillStyle = owner === 'blue' ? TACTICAL_COLORS.blue : TACTICAL_COLORS.red;
          ctx.fillRect(zx + 1.5, zy + zh - 4.5, Math.max(1, (zw - 3) * prog), 3);
        }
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

      if (isSelf) {
        const spread = 0.44;
        const coneLen = 26;
        ctx.beginPath();
        ctx.moveTo(pt.x, pt.y);
        ctx.lineTo(pt.x + Math.cos(angle - spread) * coneLen, pt.y + Math.sin(angle - spread) * coneLen);
        ctx.lineTo(pt.x + Math.cos(angle + spread) * coneLen, pt.y + Math.sin(angle + spread) * coneLen);
        ctx.closePath();
        ctx.fillStyle = 'rgba(54, 217, 124, 0.32)';
        ctx.fill();
      }

      // Highlight RFID active ring around self/ally robot if standing on RFID card
      const refUnit = snapshot.robots.find((u) => u.robotId === r.robotId);
      if (refUnit && (refUnit.rfidMask1 !== 0 || refUnit.rfidMask2 !== 0)) {
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 9.5, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(74, 245, 232, 0.78)';
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }

      const dotR = isSelf ? 5.8 : 5.0;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, dotR, 0, Math.PI * 2);
      ctx.fillStyle = r.isAlive ? teamColor : 'rgba(100, 116, 139, 0.72)';
      ctx.fill();
      ctx.strokeStyle = isSelf ? '#36D97C' : 'rgba(255,255,255,0.88)';
      ctx.lineWidth = isSelf ? 1.8 : 1.0;
      ctx.stroke();

      const chassisAngle = worldYawToMinimapAngleRad(r.yawRad);
      ctx.beginPath();
      ctx.moveTo(pt.x, pt.y);
      ctx.lineTo(pt.x + Math.cos(chassisAngle) * 10.5, pt.y + Math.sin(chassisAngle) * 10.5);
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 1.1;
      ctx.stroke();

      ctx.font = '700 8.5px "Consolas", monospace';
      ctx.fillStyle = '#FFFFFF';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(getRobotNumber(r.robotId)), pt.x, pt.y + 0.5);
    }

    // Observer / camera frustum cone (when not already drawn on local robot)
    if (observerPose && !visibleRobots.some((r) => r.isLocalPlayer)) {
      const pt = worldToMinimapPixel(observerPose.x, observerPose.y, arenaId, rect);
      const angle = worldYawToMinimapAngleRad(observerPose.yawRad);
      const spread = 0.44;
      const coneLen = 22;
      ctx.beginPath();
      ctx.moveTo(pt.x, pt.y);
      ctx.lineTo(pt.x + Math.cos(angle - spread) * coneLen, pt.y + Math.sin(angle - spread) * coneLen);
      ctx.lineTo(pt.x + Math.cos(angle + spread) * coneLen, pt.y + Math.sin(angle + spread) * coneLen);
      ctx.closePath();
      ctx.fillStyle = 'rgba(54, 217, 124, 0.30)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 4.0, 0, Math.PI * 2);
      ctx.fillStyle = '#36D97C';
      ctx.fill();
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    // Animated Tactical Pings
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

    // Crisp outer field border
    ctx.strokeStyle = 'rgba(122, 137, 155, 0.38)';
    ctx.lineWidth = 1;
    ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);
  }, [
    arenaId,
    canvasHeight,
    canvasWidth,
    collapsed,
    imgTick,
    imgUrl,
    minimapVisibility,
    observerPose,
    allPings,
    resolved3v3Zones,
    robots,
    snapshot.blueBaseHp,
    snapshot.blueOutpostHp,
    snapshot.redBaseHp,
    snapshot.redOutpostHp,
    snapshot.robots,
    snapshot.territories,
    spottedRobotIds,
    viewerTeam,
  ]);

  const toWorldCoords = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const bounds = canvas.getBoundingClientRect();
    const px = e.clientX - bounds.left;
    const py = e.clientY - bounds.top;
    const fieldRect = computeMinimapFieldRect(bounds.width, bounds.height, arenaId, 5);
    return minimapPixelToWorld(px, py, arenaId, fieldRect);
  };

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const world = toWorldCoords(e);
    if (!world) return;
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
    if (e.shiftKey) {
      onTacticalMove?.(world.x, world.y, arenaId);
    }
  };

  const handleCanvasContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!onTacticalMove) return;
    e.preventDefault();
    const world = toWorldCoords(e);
    if (!world) return;
    onTacticalMove(world.x, world.y, arenaId);
  };

  const visLabel =
    VISIBILITY_LABELS[Math.max(0, Math.min(2, Math.trunc(minimapVisibility)))] ?? '官方视野';

  const cardWidth = canvasWidth + 22; // 396 + 22 = 418px matching HudConsole.axaml

  const minimapBody = (
    <div className="flex flex-col items-end gap-[6px]">
      {rightDockSlot && <div className="pointer-events-auto">{rightDockSlot}</div>}

      {collapsed ? (
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          className="pointer-events-auto rounded-[4px] border border-[#4B5B70] bg-[#181D25]/90 px-3 py-1.5 text-[13.5px] font-semibold text-[#DAE2EC] hover:border-sky-400/70 hover:text-white"
        >
          战术小地图 ◂
        </button>
      ) : (
        <div
          className="pointer-events-auto overflow-hidden rounded-[3px] border border-[#4B5B70] px-[10px] py-[7px] shadow-lg"
          style={{
            width: cardWidth,
            background: 'rgba(17, 22, 31, 0.78)',
            backdropFilter: 'blur(10px)',
          }}
          data-official-minimap-card
        >
          {/* Header Row matching HudConsole.axaml */}
          <div className="mb-[5px] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-[13.5px] font-semibold text-[#DAE2EC]">
                {getArenaShortName(arenaId)}
              </span>
              <span className="rounded-[2px] border border-slate-600/50 bg-slate-900/75 px-1.5 py-[1px] text-[10px] text-slate-300">
                {visLabel}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setCollapsed(true)}
              className="px-1.5 py-0.5 text-[12.5px] text-[#A5B8CD] transition hover:text-white"
              aria-label="收起小地图"
            >
              收起 ▾
            </button>
          </div>

          {/* Integrated 3V3 Control Zone Bar */}
          {arenaId === 'rmul2027_3v3' && resolved3v3Zones.length > 0 && (
            <ControlZoneStrip zones={resolved3v3Zones} className="mb-[4px]" />
          )}

          {/* Exact 396x226 Canvas */}
          <canvas
            ref={canvasRef}
            onClick={handleCanvasClick}
            onContextMenu={handleCanvasContextMenu}
            style={{ width: canvasWidth, height: canvasHeight }}
            className="block cursor-crosshair rounded-[2px]"
            aria-label="官方小地图"
          />
        </div>
      )}

      {/* Bottom Dock Slot (External B3 strip OR default 1:1 OfficialMouseInputStrip) */}
      {bottomDockSlot ? (
        <div className="pointer-events-auto">{bottomDockSlot}</div>
      ) : !embedded && showMouseStrip ? (
        <OfficialMouseInputStrip mouseInput={mouseInput} width={cardWidth} height={44} />
      ) : null}
    </div>
  );

  if (embedded) {
    return minimapBody;
  }

  return (
    <div
      className="pointer-events-none fixed z-20"
      style={{
        right: Math.round(20 * hudScale),
        bottom: Math.max(42, Math.round(38 + 4 * hudScale)),
        transform: `scale(${hudScale})`,
        transformOrigin: 'bottom right',
      }}
      data-official-minimap-dock
    >
      {minimapBody}
    </div>
  );
}
