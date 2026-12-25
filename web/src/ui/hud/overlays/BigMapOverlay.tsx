import React, { useEffect, useRef, useState } from 'react';
import type { ArenaId, MatchSnapshot, TeamSide } from '@/contracts';
import type { ControlZoneDisplayItem, MinimapPing, MinimapRobotPose } from '../hudTypes';
import {
  computeMinimapFieldRect, derive3v3ControlZones, filterVisibleRobotsForMinimap,
  getArenaDimensions, getMinimapImageUrl, getRobotNumber, hasOfficial7v7Props,
  minimapPixelToWorld, RMUC_7V7_STRUCTURES, RMUL_3V3_CONTROL_ZONES, TACTICAL_COLORS,
  worldToMinimapPixel, worldYawToMinimapAngleRad,
} from '../hudUtils';
import { ControlZoneStrip } from '../ControlZoneStrip';

export const BIG_MAP_WIDTH = 756;
export const BIG_MAP_HEIGHT = 392;

const CHAMFER_CLIP =
  'polygon(14px 0, 100% 0, 100% calc(100% - 14px), calc(100% - 14px) 100%, 0 100%, 0 14px)';

export interface BigMapOverlayProps {
  snapshot: MatchSnapshot;
  viewerTeam: TeamSide;
  minimapVisibility: number;
  robots: readonly MinimapRobotPose[];
  spottedRobotIds?: ReadonlySet<number>;
  observerPose?: { x: number; y: number; yawRad: number };
  pings?: readonly MinimapPing[];
  controlZones?: readonly ControlZoneDisplayItem[];
  onMinimapPing?: (worldX: number, worldY: number, arenaId: ArenaId) => void;
  onTacticalMove?: (worldX: number, worldY: number, arenaId: ArenaId) => void;
  onClose?: () => void;
  hudScale?: number;
}

export function getBigMapArenaLabel(arenaId: ArenaId): string {
  const labels: Record<ArenaId, string> = { rmuc2027_7v7: 'RMUC 2027 7V7', rmul2027_3v3: 'RMUL 2027 3V3', rmul2027_1v1: 'RMUL 2027 1V1', lab_flat: '实验平地' };
  return labels[arenaId];
}

export function getBigMapVisibilityLabel(viewerTeam: TeamSide, minimapVisibility: number): string {
  if (viewerTeam === 'spectator') return '观战全图';
  const mode = Math.max(0, Math.min(2, Math.trunc(minimapVisibility)));
  return mode === 2 ? '全图可见' : mode === 1 ? '仅己方' : '官方视野';
}

function polyPts(cx: number, cy: number, r: number, sides: number, rot = 0): string {
  return Array.from({ length: sides }, (_, i) => {
    const a = (i * Math.PI * 2) / sides + rot;
    return `${(cx + Math.cos(a) * r).toFixed(1)},${(cy + Math.sin(a) * r).toFixed(1)}`;
  }).join(' ');
}

function fovPts(cx: number, cy: number, ang: number, r: number): string {
  const x1 = cx + Math.cos(ang - 0.44) * r, y1 = cy + Math.sin(ang - 0.44) * r;
  const x2 = cx + Math.cos(ang + 0.44) * r, y2 = cy + Math.sin(ang + 0.44) * r;
  return `${cx.toFixed(1)},${cy.toFixed(1)} ${x1.toFixed(1)},${y1.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}`;
}

function progressArc(cx: number, cy: number, r: number, ratio: number, stroke: string, sw: number) {
  const clamped = Math.max(0, Math.min(1, ratio));
  if (clamped <= 0.001) return null;
  if (clamped >= 0.999) return <circle cx={cx} cy={cy} r={r} fill="none" stroke={stroke} strokeWidth={sw} />;
  const s = -Math.PI * 0.5, e = s + Math.PI * 2 * clamped;
  const d = `M ${(cx + Math.cos(s) * r).toFixed(1)} ${(cy + Math.sin(s) * r).toFixed(1)} A ${r.toFixed(1)} ${r.toFixed(1)} 0 ${clamped > 0.5 ? 1 : 0} 1 ${(cx + Math.cos(e) * r).toFixed(1)} ${(cy + Math.sin(e) * r).toFixed(1)}`;
  return <path d={d} fill="none" stroke={stroke} strokeWidth={sw} strokeLinecap="round" />;
}

/**
 * Enlarged centered Tactical Big Map overlay (`M` key toggle/hold, `z-[45]`).
 * Reuses our crisp self-rendered 2027 arena minimap asset & pure projection/fairness helpers.
 */
export function BigMapOverlay({
  snapshot, viewerTeam, minimapVisibility, robots, spottedRobotIds, observerPose,
  pings = [], controlZones, onMinimapPing, onTacticalMove, onClose, hudScale = 1,
}: BigMapOverlayProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const pingSeqRef = useRef(1);
  const [localPings, setLocalPings] = useState<MinimapPing[]>([]);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [imgFailed, setImgFailed] = useState(false);

  const arenaId = snapshot.arenaId;
  const arenaLabel = getBigMapArenaLabel(arenaId);
  const visibilityLabel = getBigMapVisibilityLabel(viewerTeam, minimapVisibility);
  const dims = getArenaDimensions(arenaId);
  const imgUrl = getMinimapImageUrl(arenaId);
  const rect = computeMinimapFieldRect(BIG_MAP_WIDTH, BIG_MAP_HEIGHT, arenaId, 6);
  const zones3v3 = arenaId === 'rmul2027_3v3' ? derive3v3ControlZones(snapshot, controlZones) : [];
  const visibleRobots = filterVisibleRobotsForMinimap(robots, viewerTeam, minimapVisibility, spottedRobotIds);
  const allPings = [...pings, ...localPings];

  useEffect(() => { setImgFailed(false); }, [imgUrl]);

  useEffect(() => {
    if (localPings.length === 0 && pings.length === 0) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      setLocalPings((prev) => prev.filter((p) => now - p.createdAtMs < (p.ttlMs ?? 3200)));
    }, 100);
    return () => window.clearInterval(timer);
  }, [localPings.length, pings.length]);

  const toWorld = (e: React.MouseEvent<SVGSVGElement>) => {
    const svg = svgRef.current;
    if (!svg) return null;
    const b = svg.getBoundingClientRect();
    const vx = ((e.clientX - b.left) / (b.width > 0 ? b.width : BIG_MAP_WIDTH)) * BIG_MAP_WIDTH;
    const vy = ((e.clientY - b.top) / (b.height > 0 ? b.height : BIG_MAP_HEIGHT)) * BIG_MAP_HEIGHT;
    return minimapPixelToWorld(vx, vy, arenaId, rect);
  };

  const pushPing = (x: number, y: number) => {
    const now = Date.now();
    setNowMs(now);
    setLocalPings((prev) => [...prev.slice(-6), { id: pingSeqRef.current++, x, y, team: viewerTeam, createdAtMs: now, ttlMs: 3200 }]);
  };

  const handleClick = (e: React.MouseEvent<SVGSVGElement>) => {
    const w = toWorld(e);
    if (!w) return;
    pushPing(w.x, w.y);
    onMinimapPing?.(w.x, w.y, arenaId);
    if (e.shiftKey) onTacticalMove?.(w.x, w.y, arenaId);
  };

  const handleContextMenu = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!onTacticalMove) return;
    e.preventDefault();
    const w = toWorld(e);
    if (!w) return;
    pushPing(w.x, w.y);
    onTacticalMove(w.x, w.y, arenaId);
  };

  const show7v7 = hasOfficial7v7Props(arenaId);
  const p = (pt: { x: number; y: number }) => worldToMinimapPixel(pt.x, pt.y, arenaId, rect);
  const isFortressActive = (team: 'red' | 'blue') => {
    const ft = snapshot.territories.find((t) => t.team === team && t.kind === 1);
    return Boolean(ft && (ft.captureProgressSeconds > 0 || ft.temporaryOwner !== 'none'));
  };
  const showObserver = Boolean(observerPose && !visibleRobots.some((r) => r.isLocalPlayer));

  return (
    <div className="pointer-events-none fixed inset-0 z-[45] flex items-center justify-center p-4" style={{ zIndex: 45 }} data-official-aux-panel="map" role="region" aria-label="战术大地图">
      <div
        className="pointer-events-auto w-[780px] max-w-[94vw] p-[1px]"
        style={{
          transform: `scale(${hudScale})`, transformOrigin: 'center center', clipPath: CHAMFER_CLIP,
          background: 'linear-gradient(135deg, rgba(138,168,196,0.52), rgba(74,100,128,0.34))',
          filter: 'drop-shadow(0 20px 44px rgba(2, 6, 14, 0.78))',
        }}
        data-bigmap-panel
      >
        <div className="flex flex-col overflow-hidden text-[#F1F6FC]" style={{ clipPath: CHAMFER_CLIP, background: 'rgba(11, 17, 26, 0.92)', backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)' }}>
          <div className="grid h-[2px] grid-cols-2">
            <div style={{ background: 'linear-gradient(90deg, #E63946 0%, rgba(230,57,70,0.22) 100%)' }} />
            <div style={{ background: 'linear-gradient(270deg, #1FA2EE 0%, rgba(31,162,238,0.22) 100%)' }} />
          </div>

          <div className="flex items-center justify-between border-b border-[#2C3E53] px-4 py-2" style={{ background: 'rgba(15, 23, 35, 0.88)' }}>
            <div className="flex items-center gap-2.5">
              <h2 className="text-[14.5px] font-bold tracking-wide text-[#F5F9FD]">战术大地图</h2>
              <span className="rounded-[3px] border border-[#3C536D] bg-[#152131] px-2 py-0.5 font-mono text-[11px] font-semibold text-[#D6E4F2]" data-bigmap-arena={arenaId}>
                {arenaLabel}
              </span>
              <span className="rounded-[3px] border border-[#2F455C] bg-[#101A28] px-1.5 py-0.5 text-[11px] font-medium text-[#9BB2CA]" data-bigmap-visibility={minimapVisibility}>
                {visibilityLabel}
              </span>
            </div>

            <div className="flex items-center gap-3">
              {show7v7 ? (
                <div className="flex items-center gap-2 font-mono text-[11.5px] tabular-nums">
                  <span className="text-[#FF6B66]">红基地 {Math.max(0, Math.round(snapshot.redBaseHp))}</span>
                  <span className="text-[#4B6178]">|</span>
                  <span className="text-[#58BEFF]">蓝基地 {Math.max(0, Math.round(snapshot.blueBaseHp))}</span>
                </div>
              ) : (
                <span className="font-mono text-[11px] text-[#8DA3BC]">{dims.widthM}m × {dims.depthM}m</span>
              )}
              <button type="button" onClick={onClose} className="rounded-[3px] border border-[#3E536B] bg-[#162231] px-2 py-0.5 font-mono text-[11px] font-medium text-[#C8D8E8] transition hover:border-[#6D8CAE] hover:bg-[#1E2E42] hover:text-white cursor-pointer" data-bigmap-close aria-label="关闭战术大地图">
                M / ESC 关闭
              </button>
            </div>
          </div>

          {arenaId === 'rmul2027_3v3' && zones3v3.length > 0 && (
            <div className="px-3 pt-2"><ControlZoneStrip zones={zones3v3} /></div>
          )}

          <div className="flex justify-center px-3 py-2">
            <div className="relative overflow-hidden rounded-[2px] border border-[#34485E]/80 bg-[#0D131A]" style={{ width: BIG_MAP_WIDTH, height: BIG_MAP_HEIGHT }}>
              {!imgFailed && (
                <img src={imgUrl} alt={arenaLabel} draggable={false} onError={() => setImgFailed(true)} className="pointer-events-none absolute select-none" style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }} data-bigmap-image={imgUrl} />
              )}

              <svg ref={svgRef} viewBox={`0 0 ${BIG_MAP_WIDTH} ${BIG_MAP_HEIGHT}`} className="absolute inset-0 h-full w-full cursor-crosshair select-none" onClick={handleClick} onContextMenu={handleContextMenu} aria-label={`${arenaLabel} 交互战术地图`} data-bigmap-surface>
                {imgFailed && (
                  <g>
                    <rect x={rect.x} y={rect.y} width={rect.width} height={rect.height} fill="#0D131A" />
                    {[0.25, 0.5, 0.75].map((t) => (
                      <line key={t} x1={rect.x + rect.width * t} y1={rect.y} x2={rect.x + rect.width * t} y2={rect.y + rect.height} stroke="rgba(143,163,184,0.16)" strokeWidth={1} />
                    ))}
                    <line x1={rect.x} y1={rect.y + rect.height * 0.5} x2={rect.x + rect.width} y2={rect.y + rect.height * 0.5} stroke="rgba(143,163,184,0.16)" strokeWidth={1} />
                  </g>
                )}

                <rect x={rect.x} y={rect.y} width={rect.width} height={rect.height} fill="none" stroke="rgba(146,170,196,0.42)" strokeWidth={1} />

                {show7v7 && (
                  <g>
                    {[
                      { id: 'red-base', pt: p(RMUC_7V7_STRUCTURES.redBase), hp: snapshot.redBaseHp, col: TACTICAL_COLORS.red },
                      { id: 'blue-base', pt: p(RMUC_7V7_STRUCTURES.blueBase), hp: snapshot.blueBaseHp, col: TACTICAL_COLORS.blue },
                    ].map(({ id, pt, hp, col }) => {
                      const r = Math.max(14, 1.55 * rect.scale);
                      return (
                        <g key={id} data-bigmap-structure={id}>
                          <polygon points={polyPts(pt.x, pt.y, r, 6)} fill={`${col}28`} stroke={col} strokeWidth={1.6} />
                          {progressArc(pt.x, pt.y, r * 0.58, hp / 10000, col, 2.4)}
                        </g>
                      );
                    })}
                    {[
                      { id: 'red-fortress', team: 'red' as const, pt: p(RMUC_7V7_STRUCTURES.redFortress), col: TACTICAL_COLORS.red },
                      { id: 'blue-fortress', team: 'blue' as const, pt: p(RMUC_7V7_STRUCTURES.blueFortress), col: TACTICAL_COLORS.blue },
                    ].map(({ id, team, pt, col }) => {
                      const active = isFortressActive(team);
                      return (
                        <polygon key={id} data-bigmap-structure={id} points={polyPts(pt.x, pt.y, Math.max(10, 1.05 * rect.scale), 6)} fill={active ? 'rgba(244,196,97,0.26)' : 'rgba(18,26,38,0.45)'} stroke={active ? '#F4C461' : `${col}B0`} strokeWidth={active ? 1.8 : 1.1} />
                      );
                    })}
                    {[
                      { id: 'red-outpost', pt: p(RMUC_7V7_STRUCTURES.redOutpost), hp: snapshot.redOutpostHp, col: TACTICAL_COLORS.red },
                      { id: 'blue-outpost', pt: p(RMUC_7V7_STRUCTURES.blueOutpost), hp: snapshot.blueOutpostHp, col: TACTICAL_COLORS.blue },
                    ].map(({ id, pt, hp, col }) => {
                      const r = Math.max(9.5, 0.72 * rect.scale);
                      return (
                        <g key={id} data-bigmap-structure={id}>
                          <circle cx={pt.x} cy={pt.y} r={r} fill="rgba(11,16,26,0.72)" stroke="rgba(148,163,184,0.38)" strokeWidth={1.5} />
                          {progressArc(pt.x, pt.y, r, hp / 1000, col, 2.6)}
                        </g>
                      );
                    })}
                  </g>
                )}

                {arenaId === 'rmul2027_3v3' && RMUL_3V3_CONTROL_ZONES.map((z) => {
                  const p0 = worldToMinimapPixel(z.x - z.halfW, z.y - z.halfD, arenaId, rect);
                  const p1 = worldToMinimapPixel(z.x + z.halfW, z.y + z.halfD, arenaId, rect);
                  const zx = Math.min(p0.x, p1.x), zy = Math.min(p0.y, p1.y), zw = Math.abs(p1.x - p0.x), zh = Math.abs(p1.y - p0.y);
                  const st = zones3v3.find((item) => item.id === z.id);
                  const owner = st?.owner ?? null;
                  const fill = owner === 'red' ? 'rgba(230,57,70,0.24)' : owner === 'blue' ? 'rgba(31,168,232,0.24)' : 'rgba(138,155,176,0.16)';
                  const stroke = st?.contested ? '#F4C461' : owner === 'red' ? 'rgba(230,57,70,0.88)' : owner === 'blue' ? 'rgba(31,168,232,0.88)' : 'rgba(160,180,200,0.62)';
                  const ratio = st ? Math.min(1, st.progressSec / Math.max(0.1, st.maxProgressSec)) : 0;
                  return (
                    <g key={z.id} data-bigmap-zone={z.id}>
                      <rect x={zx} y={zy} width={zw} height={zh} fill={fill} stroke={stroke} strokeWidth={st?.contested ? 2 : 1.3} />
                      <text x={zx + zw * 0.5} y={zy + zh * 0.5} textAnchor="middle" dominantBaseline="central" fill="#E6F0FA" fontSize={11} fontWeight={700}>{z.label}</text>
                      {st && st.progressSec > 0.05 && <rect x={zx + 2} y={zy + zh - 5} width={Math.max(2, (zw - 4) * ratio)} height={3.5} fill={owner === 'blue' ? TACTICAL_COLORS.blue : TACTICAL_COLORS.red} />}
                    </g>
                  );
                })}

                {visibleRobots.map((r) => {
                  const pt = worldToMinimapPixel(r.x, r.y, arenaId, rect);
                  const isSelf = Boolean(r.isLocalPlayer);
                  const col = r.team === 'red' ? TACTICAL_COLORS.red : TACTICAL_COLORS.blue;
                  const aim = worldYawToMinimapAngleRad(r.gimbalYawRad ?? r.yawRad);
                  const ch = worldYawToMinimapAngleRad(r.yawRad);
                  const rad = isSelf ? 9.5 : 8.2;
                  return (
                    <g key={r.robotId} data-bigmap-robot={r.robotId} data-bigmap-team={r.team} data-bigmap-local={isSelf ? 'true' : undefined}>
                      {isSelf && <polygon points={fovPts(pt.x, pt.y, aim, 36)} fill="rgba(168,253,45,0.28)" />}
                      <line x1={pt.x} y1={pt.y} x2={pt.x + Math.cos(ch) * (rad + 6)} y2={pt.y + Math.sin(ch) * (rad + 6)} stroke="#FFFFFF" strokeWidth={1.6} strokeLinecap="round" />
                      <circle cx={pt.x} cy={pt.y} r={rad} fill={r.isAlive ? col : 'rgba(100,116,139,0.78)'} stroke={isSelf ? '#A8FD2D' : 'rgba(255,255,255,0.92)'} strokeWidth={isSelf ? 2.1 : 1.2} />
                      <text x={pt.x} y={pt.y + 0.5} textAnchor="middle" dominantBaseline="central" fill="#FFFFFF" fontFamily="Consolas, monospace" fontSize={10.5} fontWeight={800}>
                        {getRobotNumber(r.robotId)}
                      </text>
                    </g>
                  );
                })}

                {showObserver && observerPose && (() => {
                  const pt = worldToMinimapPixel(observerPose.x, observerPose.y, arenaId, rect);
                  const ang = worldYawToMinimapAngleRad(observerPose.yawRad);
                  return (
                    <g data-bigmap-observer="true">
                      <polygon points={fovPts(pt.x, pt.y, ang, 32)} fill="rgba(0,219,255,0.26)" />
                      <circle cx={pt.x} cy={pt.y} r={5.2} fill="#00DBFF" stroke="#FFFFFF" strokeWidth={1.4} />
                    </g>
                  );
                })()}

                {allPings.map((ping) => {
                  const age = nowMs - ping.createdAtMs, ttl = ping.ttlMs ?? 3200;
                  if (age < 0 || age > ttl) return null;
                  const pt = worldToMinimapPixel(ping.x, ping.y, arenaId, rect);
                  const col = ping.team === 'red' ? TACTICAL_COLORS.redBright : ping.team === 'blue' ? TACTICAL_COLORS.blueBright : TACTICAL_COLORS.gold;
                  return (
                    <g key={ping.id} opacity={Math.max(0, 1 - age / ttl)} data-bigmap-ping={ping.id}>
                      <circle cx={pt.x} cy={pt.y} r={9 + ((age * 0.03) % 20)} fill="none" stroke={col} strokeWidth={2} />
                      <circle cx={pt.x} cy={pt.y} r={3.8} fill={col} />
                      {ping.label && <text x={pt.x} y={pt.y - 12} textAnchor="middle" fill={col} fontSize={10} fontWeight={700}>{ping.label}</text>}
                    </g>
                  );
                })}
              </svg>
            </div>
          </div>

          <div className="flex items-center justify-between border-t border-[#263648] bg-[#090F18]/80 px-4 py-1.5 text-[11px] text-[#8DA3BC]">
            <div className="flex items-center gap-3">
              <span className="inline-flex items-center gap-1"><span className="inline-block h-2 w-2 rounded-full" style={{ background: TACTICAL_COLORS.red }} />红方</span>
              <span className="inline-flex items-center gap-1"><span className="inline-block h-2 w-2 rounded-full" style={{ background: TACTICAL_COLORS.blue }} />蓝方</span>
              <span className="text-[#4E647C]">|</span>
              <span>左键标点 · 右键 / Shift+左键 战术路径</span>
            </div>
            <span className="font-mono text-[#B7C8DB]">短按 M 开关 · 长按 M 速览 · ESC 关闭</span>
          </div>
        </div>
      </div>
    </div>
  );
}
