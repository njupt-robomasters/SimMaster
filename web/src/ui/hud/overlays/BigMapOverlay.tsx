import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { MinimapVisibilityMode, type ArenaId, type MatchSnapshot, type TeamSide } from '@/contracts';
import { useI18n } from '@/i18n';
import type { ControlZoneDisplayItem, MinimapPing, MinimapRobotPose } from '../hudTypes';
import {
  baseZonePixels, computeMinimapFieldRect, filterVisibleRobotsForMinimap,
  getMinimapImageUrl, getRobotNumber, hasOfficial7v7Props,
  minimapPixelToWorld, MINIMAP_LABELS, RMUC_7V7_STRUCTURES, TACTICAL_COLORS,
  worldToMinimapPixel, worldYawToMinimapAngleRad, resolveMapVisibility,
} from '../hudUtils';
import { useMinimapImageUrl } from '../useMinimapImageUrl';

const OFFICIAL_RED = '#E63946';
const OFFICIAL_RED_BRIGHT = '#FF4655';
const OFFICIAL_BLUE = '#1FA4F5';
const OFFICIAL_BLUE_BRIGHT = '#28B2FF';

export const BIG_MAP_WIDTH = 756;
export const BIG_MAP_HEIGHT = 392;

const CHAMFER_CLIP =
  'polygon(14px 0, 100% 0, 100% calc(100% - 14px), calc(100% - 14px) 100%, 0 100%, 0 14px)';

export interface BigMapOverlayProps {
  handheld?: boolean;
  snapshot: MatchSnapshot;
  viewerTeam: TeamSide;
  minimapVisibility: MinimapVisibilityMode;
  robots: readonly MinimapRobotPose[];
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
export function BigMapOverlay(props: BigMapOverlayProps) {
  const mode = resolveMapVisibility(props.viewerTeam, props.minimapVisibility);
  if (mode === MinimapVisibilityMode.Off) return null;
  return <InteractiveBigMap {...props} minimapVisibility={mode} />;
}

function InteractiveBigMap({
  snapshot, viewerTeam, minimapVisibility, robots, observerPose: _observerPose,
  pings = [], onMinimapPing, onTacticalMove, onClose, hudScale = 1, handheld = false,
}: BigMapOverlayProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const pingSeqRef = useRef(1);
  const [localPings, setLocalPings] = useState<MinimapPing[]>([]);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [imgFailed, setImgFailed] = useState(false);

  const arenaId = snapshot.arenaId;
  const { t, language } = useI18n();
  const en = handheld && language === 'en-US';
  const arenaLabel = en && arenaId === 'lab_flat' ? 'Flat arena' : getBigMapArenaLabel(arenaId);
  const title = en ? 'Tactical map' : '战术大地图';
  const visibilityLabel = t(MINIMAP_LABELS[minimapVisibility]);
  const imgUrl = useMinimapImageUrl(arenaId);
  const rect = computeMinimapFieldRect(BIG_MAP_WIDTH, BIG_MAP_HEIGHT, arenaId, 6);
  const visibleRobots = filterVisibleRobotsForMinimap(robots, viewerTeam, minimapVisibility);
  const isControlledPings = Boolean(onMinimapPing);
  const allPings = useMemo(
    () => {
      const marks = isControlledPings || !localPings.length ? pings : [...pings, ...localPings];
      return minimapVisibility === MinimapVisibilityMode.TeamOnly ? marks.filter(p => p.team === viewerTeam) : marks;
    },
    [isControlledPings, pings, localPings, minimapVisibility, viewerTeam],
  );

  useEffect(() => { setImgFailed(false); }, [imgUrl]);

  useEffect(() => {
    setLocalPings((prev) => (prev.length === 0 ? prev : []));
  }, [arenaId]);

  useEffect(() => {
    if (allPings.length === 0) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (!isControlledPings) {
        setLocalPings((prev) => prev.filter((p) => now - p.createdAtMs < (p.ttlMs ?? 3200)));
      }
    }, 100);
    return () => window.clearInterval(timer);
  }, [allPings.length, isControlledPings]);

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
    setNowMs(Date.now());
    if (onMinimapPing) {
      onMinimapPing(w.x, w.y, arenaId);
    } else {
      pushPing(w.x, w.y);
    }
    if (e.shiftKey) onTacticalMove?.(w.x, w.y, arenaId);
  };

  const handleContextMenu = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!onTacticalMove) return;
    e.preventDefault();
    const w = toWorld(e);
    if (!w) return;
    setNowMs(Date.now());
    if (!onMinimapPing) pushPing(w.x, w.y);
    onTacticalMove(w.x, w.y, arenaId);
  };

  const show7v7 = hasOfficial7v7Props(arenaId);
  const p = (pt: { x: number; y: number }) => worldToMinimapPixel(pt.x, pt.y, arenaId, rect);
  const isFortressActive = (team: 'red' | 'blue') => {
    const ft = snapshot.territories.find((t) => t.team === team && t.kind === 1);
    return Boolean(ft && (ft.captureProgressSeconds > 0 || ft.temporaryOwner !== 'none'));
  };

  return (
    <div
      className={handheld ? 'hh-map pointer-events-auto fixed inset-0' :
        'pointer-events-auto fixed inset-0 z-[45] flex items-center justify-center bg-[#04080F]/45 p-4'}
      style={{ zIndex: 45 }}
      data-official-aux-panel="map"
      data-handheld-map={handheld || undefined}
      role={handheld ? 'dialog' : 'region'}
      aria-modal={handheld || undefined}
      aria-label={title}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose?.();
      }}
    >
      <div
        className={handheld ? 'h-full w-full' : 'pointer-events-auto w-[780px] max-w-[94vw] p-[1px]'}
        style={handheld ? undefined : {
          transform: `scale(${hudScale})`, transformOrigin: 'center center', clipPath: CHAMFER_CLIP,
          background: 'linear-gradient(135deg, rgba(138,168,196,0.52), rgba(74,100,128,0.34))',
          filter: 'drop-shadow(0 20px 44px rgba(2, 6, 14, 0.78))',
        }}
        data-bigmap-panel
      >
        <div className={handheld ? 'flex h-full flex-col' : 'flex flex-col overflow-hidden text-[#F1F6FC]'}
          style={handheld ? undefined : { clipPath: CHAMFER_CLIP, background: 'rgba(11, 17, 26, 0.92)', backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)' }}>
          {handheld ? (
            <header className="flex h-[52px] shrink-0 items-center gap-3 border-b border-[#314960]">
              <h2 className="text-base font-semibold">{title}</h2>
              <span data-bigmap-visibility={minimapVisibility} className="text-xs text-[#7ce6fc]">{visibilityLabel}</span>
              <span className="ml-auto text-xs text-slate-300">{en ? 'Tap to mark' : '轻触标点'}</span>
              <button type="button" data-handheld-close data-bigmap-close onClick={onClose}
                aria-label={en ? 'Close map' : '关闭战术大地图'}
                className="flex size-11 items-center justify-center rounded-lg border border-[#36516e] bg-[#152638]">
                <X size={20} aria-hidden />
              </button>
            </header>
          ) : (
            <>
              <div className="grid h-[2px] grid-cols-2">
                <div style={{ background: 'linear-gradient(90deg, #E63946 0%, rgba(230,57,70,0.22) 100%)' }} />
                <div style={{ background: 'linear-gradient(270deg, #1FA4F5 0%, rgba(31,164,245,0.22) 100%)' }} />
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
                  {show7v7 && (
                    <div className="flex items-center gap-2 font-mono text-[11.5px] tabular-nums">
                      <span className="text-[#FF4655]">红基地 {Math.max(0, Math.round(snapshot.redBaseHp))}</span>
                      <span className="text-[#4B6178]">|</span>
                      <span className="text-[#28B2FF]">蓝基地 {Math.max(0, Math.round(snapshot.blueBaseHp))}</span>
                    </div>
                  )}
                  <span className="rounded-[3px] border border-[#2E4258] bg-[#121D2B] px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-[#9EB5CC]">
                    M / ESC
                  </span>
                  <button
                    type="button"
                    onClick={onClose}
                    className="inline-flex h-[26px] w-[26px] items-center justify-center rounded-[3px] border border-[#3E536B] bg-[#162231] text-[#C8D8E8] transition hover:border-[#6D8CAE] hover:bg-[#1E2E42] hover:text-white cursor-pointer"
                    data-bigmap-close
                    aria-label="关闭战术大地图"
                    title="关闭战术大地图 (M / ESC)"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </>
          )}
          <div className={handheld ? 'flex min-h-0 flex-1 items-center justify-center' : 'flex justify-center px-3 py-2'}>
            <div className="relative overflow-hidden rounded-[2px] border border-[#34485E]/80 bg-[#0D131A]"
              style={handheld ? { width: `min(100%, calc(var(--map-height) * ${BIG_MAP_WIDTH / BIG_MAP_HEIGHT}))`,
                aspectRatio: `${BIG_MAP_WIDTH} / ${BIG_MAP_HEIGHT}` } : { width: BIG_MAP_WIDTH, height: BIG_MAP_HEIGHT }}>
              {imgUrl && !imgFailed && (
                <img src={imgUrl} alt={arenaLabel} draggable={false} onError={() => setImgFailed(true)}
                  className="pointer-events-none absolute select-none" data-bigmap-image={getMinimapImageUrl(arenaId)}
                  style={handheld ? {
                    left: `${100 * rect.x / BIG_MAP_WIDTH}%`, top: `${100 * rect.y / BIG_MAP_HEIGHT}%`,
                    width: `${100 * rect.width / BIG_MAP_WIDTH}%`, height: `${100 * rect.height / BIG_MAP_HEIGHT}%`,
                  } : { left: rect.x, top: rect.y, width: rect.width, height: rect.height }} />
              )}

              <svg ref={svgRef} viewBox={`0 0 ${BIG_MAP_WIDTH} ${BIG_MAP_HEIGHT}`}
                className="absolute inset-0 h-full w-full cursor-crosshair select-none" onClick={handleClick}
                onContextMenu={handleContextMenu} aria-label={`${arenaLabel} ${en ? 'interactive map' : '交互战术地图'}`}
                data-bigmap-surface>
                {(!imgUrl || imgFailed) && (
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
                      { id: 'red-base', team: 'red' as const, pt: p(RMUC_7V7_STRUCTURES.redBase), hp: snapshot.redBaseHp, col: OFFICIAL_RED },
                      { id: 'blue-base', team: 'blue' as const, pt: p(RMUC_7V7_STRUCTURES.blueBase), hp: snapshot.blueBaseHp, col: OFFICIAL_BLUE },
                    ].map(({ id, team, pt, hp, col }) => {
                      const r = Math.max(14, 1.55 * rect.scale);
                      const outline = baseZonePixels(team, rect).map(({ x, y }) => [x, y].join(',')).join(' ');
                      return (
                        <g key={id} data-bigmap-structure={id}>
                          <polygon points={outline} fill={`${col}28`} stroke={col} strokeWidth={1.6} />
                          {progressArc(pt.x, pt.y, r * 0.58, hp / 10000, col, 2.4)}
                        </g>
                      );
                    })}
                    {[
                      { id: 'red-fortress', team: 'red' as const, pt: p(RMUC_7V7_STRUCTURES.redFortress), col: OFFICIAL_RED },
                      { id: 'blue-fortress', team: 'blue' as const, pt: p(RMUC_7V7_STRUCTURES.blueFortress), col: OFFICIAL_BLUE },
                    ].map(({ id, team, pt, col }) => {
                      const active = isFortressActive(team);
                      return (
                        <polygon key={id} data-bigmap-structure={id} points={polyPts(pt.x, pt.y, Math.max(10, 1.05 * rect.scale), 6)} fill={active ? 'rgba(244,196,97,0.26)' : 'rgba(18,26,38,0.45)'} stroke={active ? '#F4C461' : `${col}B0`} strokeWidth={active ? 1.8 : 1.1} />
                      );
                    })}
                    {[
                      {
                        id: 'red-outpost',
                        pt: p(RMUC_7V7_STRUCTURES.redOutpost),
                        hp: snapshot.redOutpostHp,
                        col:
                          (snapshot.territories.find((t) => t.team === 'red' && t.kind === 0)?.fullOwner ?? 'red') === 'red'
                            ? OFFICIAL_RED
                            : OFFICIAL_BLUE,
                      },
                      {
                        id: 'blue-outpost',
                        pt: p(RMUC_7V7_STRUCTURES.blueOutpost),
                        hp: snapshot.blueOutpostHp,
                        col:
                          (snapshot.territories.find((t) => t.team === 'blue' && t.kind === 0)?.fullOwner ?? 'blue') === 'red'
                            ? OFFICIAL_RED
                            : OFFICIAL_BLUE,
                      },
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

                {visibleRobots.map((r) => {
                  const pt = worldToMinimapPixel(r.x, r.y, arenaId, rect);
                  const isSelf = Boolean(r.isLocalPlayer);
                  const col = r.team === 'red' ? OFFICIAL_RED : OFFICIAL_BLUE;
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

                {allPings.map((ping) => {
                  const renderNow = Math.max(nowMs, Date.now());
                  const rawAge = renderNow - ping.createdAtMs;
                  const ttl = ping.ttlMs ?? 3200;
                  if (rawAge > ttl) return null;
                  const age = Math.max(0, rawAge);
                  const pt = worldToMinimapPixel(ping.x, ping.y, arenaId, rect);
                  const col = ping.team === 'red' ? OFFICIAL_RED_BRIGHT : ping.team === 'blue' ? OFFICIAL_BLUE_BRIGHT : TACTICAL_COLORS.gold;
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

          {!handheld && <div className="flex items-center justify-between border-t border-[#263648] bg-[#090F18]/80 px-4 py-1.5 text-[11px] text-[#8DA3BC]">
            <div className="flex items-center gap-3">
              <span className="inline-flex items-center gap-1"><span className="inline-block h-2 w-2 rounded-full" style={{ background: OFFICIAL_RED }} />红方</span>
              <span className="inline-flex items-center gap-1"><span className="inline-block h-2 w-2 rounded-full" style={{ background: OFFICIAL_BLUE }} />蓝方</span>
              <span className="text-[#4E647C]">|</span>
              <span>{onTacticalMove ? '左键标点 · 右键 / Shift+左键 战术路径' : '左键标点'}</span>
            </div>
            <span className="font-mono text-[#B7C8DB]">短按 M 开关 · 长按 M 速览 · ESC 关闭</span>
          </div>}
        </div>
      </div>
    </div>
  );
}
