import React, { useEffect, useMemo, useRef, useState } from 'react';
import { landscapePoint, landscapeRect } from '@/app/PhoneViewport';
import { X } from 'lucide-react';
import type { ArenaId, MatchSnapshot, TeamSide } from '@/contracts';
import { createLanguageTranslator, useI18n, type LanguagePreference } from '@/i18n';
import type { ControlZoneDisplayItem, MinimapPing, MinimapRobotPose } from '../hudTypes';
import {
  computeMinimapFieldRect, getMinimapImageUrl, hasOfficial7v7Props,
  minimapPixelToWorld, MINIMAP_LABELS, resolveMapVisibility,
} from '../hudUtils';
import { MapMarkers } from '../MinimapOverlay';
import { useMinimapImageUrl } from '../useMinimapImageUrl';

const OFFICIAL_RED = '#E63946';
const OFFICIAL_BLUE = '#1FA4F5';

export const BIG_MAP_WIDTH = 756;
export const BIG_MAP_HEIGHT = 392;

const CHAMFER_CLIP =
  'polygon(14px 0, 100% 0, 100% calc(100% - 14px), calc(100% - 14px) 100%, 0 100%, 0 14px)';

export interface BigMapOverlayProps {
  handheld?: boolean;
  snapshot: MatchSnapshot;
  viewerTeam: TeamSide;
  assistInfoEnhanced?: boolean;
  robots: readonly MinimapRobotPose[];
  observerPose?: { x: number; y: number; yawRad: number };
  pings?: readonly MinimapPing[];
  controlZones?: readonly ControlZoneDisplayItem[];
  onMinimapPing?: (worldX: number, worldY: number, arenaId: ArenaId) => void;
  onTacticalMove?: (worldX: number, worldY: number, arenaId: ArenaId) => void;
  onClose?: () => void;
  hudScale?: number;
}

export function getBigMapArenaLabel(arenaId: ArenaId, language?: LanguagePreference): string {
  if (arenaId === 'lab_flat') {
    return createLanguageTranslator(language)('web.bigMap.labFlat');
  }
  const labels: Record<Exclude<ArenaId, 'lab_flat'>, string> = {
    rmuc2027_7v7: 'RMUC 2027 7V7',
    rmul2027_3v3: 'RMUL 2027 3V3',
    rmul2027_1v1: 'RMUL 2027 1V1',
  };
  return labels[arenaId];
}

/**
 * Enlarged centered Tactical Big Map overlay (`M` key toggle/hold, `z-[45]`).
 * Reuses our crisp self-rendered 2027 arena minimap asset & pure projection/fairness helpers.
 */
export function BigMapOverlay(props: BigMapOverlayProps) {
  return <InteractiveBigMap {...props} />;
}

function InteractiveBigMap({
  snapshot, viewerTeam, assistInfoEnhanced = true, robots, observerPose: _observerPose,
  pings = [], onMinimapPing, onTacticalMove, onClose, hudScale = 1, handheld = false,
}: BigMapOverlayProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const pingSeqRef = useRef(1);
  const [localPings, setLocalPings] = useState<MinimapPing[]>([]);
  const [imgFailed, setImgFailed] = useState(false);

  const arenaId = snapshot.arenaId;
  const { t, language } = useI18n();
  const arenaLabel = getBigMapArenaLabel(arenaId, language);
  const title = t('web.bigMap.title');
  const mode = resolveMapVisibility(viewerTeam, assistInfoEnhanced);
  const visibilityLabel = t(MINIMAP_LABELS[mode]);
  const imgUrl = useMinimapImageUrl(arenaId);
  const rect = computeMinimapFieldRect(BIG_MAP_WIDTH, BIG_MAP_HEIGHT, arenaId);
  const isControlledPings = Boolean(onMinimapPing);
  const allPings = useMemo(
    () => {
      const marks = isControlledPings || !localPings.length ? pings : [...pings, ...localPings];
      return mode === 'team' ? marks.filter(p => p.team === viewerTeam) : marks;
    },
    [isControlledPings, pings, localPings, mode, viewerTeam],
  );

  useEffect(() => { setImgFailed(false); }, [imgUrl]);

  useEffect(() => {
    setLocalPings((prev) => (prev.length === 0 ? prev : []));
  }, [arenaId]);

  const toWorld = (e: React.MouseEvent<SVGSVGElement>) => {
    const svg = svgRef.current;
    if (!svg) return null;
    const b = landscapeRect(svg.getBoundingClientRect());
    const { x, y } = landscapePoint(e.clientX, e.clientY);
    const vx = ((x - b.left) / (b.width > 0 ? b.width : BIG_MAP_WIDTH)) * BIG_MAP_WIDTH;
    const vy = ((y - b.top) / (b.height > 0 ? b.height : BIG_MAP_HEIGHT)) * BIG_MAP_HEIGHT;
    return minimapPixelToWorld(vx, vy, arenaId, rect);
  };

  const pushPing = (x: number, y: number) => {
    const now = Date.now();
    setLocalPings((prev) => [...prev.slice(-6), { id: pingSeqRef.current++, x, y, team: viewerTeam, createdAtMs: now, ttlMs: 3200 }]);
  };

  const handleClick = (e: React.MouseEvent<SVGSVGElement>) => {
    const w = toWorld(e);
    if (!w) return;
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
    if (!onMinimapPing) pushPing(w.x, w.y);
    onTacticalMove(w.x, w.y, arenaId);
  };

  const show7v7 = hasOfficial7v7Props(arenaId);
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
              <span data-bigmap-visibility={mode} className="text-xs text-[#7ce6fc]">{visibilityLabel}</span>
              <span className="ml-auto text-xs text-slate-300">{t('web.bigMap.tapToMark')}</span>
              <button type="button" data-handheld-close data-bigmap-close onClick={onClose}
                aria-label={t('web.bigMap.close')}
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
                  <h2 className="text-[14.5px] font-bold tracking-wide text-[#F5F9FD]">{title}</h2>
                  <span className="rounded-[3px] border border-[#3C536D] bg-[#152131] px-2 py-0.5 font-mono text-[11px] font-semibold text-[#D6E4F2]" data-bigmap-arena={arenaId}>
                    {arenaLabel}
                  </span>
                  <span className="rounded-[3px] border border-[#2F455C] bg-[#101A28] px-1.5 py-0.5 text-[11px] font-medium text-[#9BB2CA]" data-bigmap-visibility={mode}>
                    {visibilityLabel}
                  </span>
                </div>

                <div className="flex items-center gap-3">
                  {show7v7 && (
                    <div className="flex items-center gap-2 font-mono text-[11.5px] tabular-nums">
                      <span className="text-[#FF4655]">{t('web.bigMap.redBase')} {Math.max(0, Math.round(snapshot.redBaseHp))}</span>
                      <span className="text-[#4B6178]">|</span>
                      <span className="text-[#28B2FF]">{t('web.bigMap.blueBase')} {Math.max(0, Math.round(snapshot.blueBaseHp))}</span>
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
                    aria-label={t('web.bigMap.close')}
                    title={t('web.bigMap.closeTitle')}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </>
          )}
          <div className={handheld ? 'flex min-h-0 flex-1 items-center justify-center' : 'flex justify-center px-[11px] py-2'}>
            <div className="relative overflow-hidden rounded-[2px] ring-1 ring-[#34485E]/80 bg-[#0D131A]"
              style={handheld ? { width: `min(100%, calc(var(--map-height) * ${BIG_MAP_WIDTH / BIG_MAP_HEIGHT}))`,
                aspectRatio: `${BIG_MAP_WIDTH} / ${BIG_MAP_HEIGHT}` } : { width: BIG_MAP_WIDTH, height: BIG_MAP_HEIGHT }}>
              {imgUrl && !imgFailed && (
                <img src={imgUrl} alt={arenaLabel} draggable={false} onError={() => setImgFailed(true)}
                  className="pointer-events-none absolute select-none" data-bigmap-image={getMinimapImageUrl(arenaId)}
                  style={{
                    left: `${100 * rect.x / BIG_MAP_WIDTH}%`, top: `${100 * rect.y / BIG_MAP_HEIGHT}%`,
                    width: `${100 * rect.width / BIG_MAP_WIDTH}%`, height: `${100 * rect.height / BIG_MAP_HEIGHT}%`,
                  }} />
              )}

              <svg ref={svgRef} preserveAspectRatio="none" viewBox={`0 0 ${BIG_MAP_WIDTH} ${BIG_MAP_HEIGHT}`}
                className="absolute inset-0 h-full w-full cursor-crosshair select-none" onClick={handleClick}
                onContextMenu={handleContextMenu} aria-label={t('web.bigMap.interactiveAria', arenaLabel)}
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

                <MapMarkers large snapshot={snapshot} rect={rect} robots={robots} viewerTeam={viewerTeam}
                  assistInfoEnhanced={assistInfoEnhanced} pings={allPings} />
              </svg>
            </div>
          </div>

          {!handheld && <div className="flex items-center justify-between border-t border-[#263648] bg-[#090F18]/80 px-4 py-1.5 text-[11px] text-[#8DA3BC]">
            <div className="flex items-center gap-3">
              <span className="inline-flex items-center gap-1"><span className="inline-block h-2 w-2 rounded-full" style={{ background: OFFICIAL_RED }} />{t('web.team.red')}</span>
              <span className="inline-flex items-center gap-1"><span className="inline-block h-2 w-2 rounded-full" style={{ background: OFFICIAL_BLUE }} />{t('web.team.blue')}</span>
              <span className="text-[#4E647C]">|</span>
              <span>{onTacticalMove ? t('web.bigMap.hintPingPath') : t('web.bigMap.hintPingOnly')}</span>
            </div>
            <span className="font-mono text-[#B7C8DB]">{t('web.bigMap.shortcutHint')}</span>
          </div>}
        </div>
      </div>
    </div>
  );
}
