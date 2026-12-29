import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Crown, Maximize2, Minus, Network, Plus, Shield, X } from 'lucide-react';
import { useI18n } from '@/i18n';
import { NatCounts } from '@/ui/common/NatBadge';
import { RoomAuthorityBadge } from './RoomAuthorityBadge';
import { ArenaChamferFrame, SM_THEME } from '../arenaTheme';
import {
  TRANSPORT_STROKE_COLORS,
  computeEdgeLabelPositions,
  computeTopologyLayout,
  formatDeviceClassLabel,
  getHighlightedRouteElements,
  type RoomTopologyModel,
  type RoomTopologyNodeView,
} from './meshTopologyAdapter';

export interface MeshTopologyWindowProps {
  open: boolean;
  model: RoomTopologyModel;
  selectedPeerId: string | null;
  hoveredPeerId: string | null;
  onSelectPeer: (peerId: string | null) => void;
  onHoverPeer: (peerId: string | null) => void;
  onClose: () => void;
}

const MIN_W = 420;
const MIN_H = 300;
const MIN_ZOOM = 0.45;
const MAX_ZOOM = 2.8;
const TRANSPORT_EDGE_LABELS = {
  lan: 'LAN',
  ipv6: 'IPv6',
  'ipv4-direct': 'IPv4',
  multihop: '多跳',
  turn: '中继',
} as const;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const getViewportBounds = () =>
  typeof window === 'undefined' ? { vw: 1280, vh: 720 } : { vw: window.innerWidth, vh: window.innerHeight };
const getDeviceShortTag = (cls: RoomTopologyNodeView['deviceClass']) =>
  cls === 'desktop' ? 'PC引擎' : cls === 'mobile' ? '移动' : '网页';

/**
 * Draggable, resizable topology for the room members tab.
 * Portaled to `document.body` at `z-[46]` so it floats above HUD overlays & room popover (`z-[45]`)
 * while staying strictly below blocking modals (`z-50`/`z-[60]`).
 */
export function MeshTopologyWindow({
  open, model, selectedPeerId, hoveredPeerId, onSelectPeer, onHoverPeer, onClose,
}: MeshTopologyWindowProps) {
  const { t, language } = useI18n();
  const [bounds, setBounds] = useState(getViewportBounds);
  const [customSize, setSize] = useState<{ w: number; h: number } | null>(null);
  const desiredSize = customSize ?? {
    w: clamp(Math.round(bounds.vw * 0.46), MIN_W, 680),
    h: clamp(Math.round(bounds.vh * 0.56), 420, 470),
  };
  const size = { w: Math.min(desiredSize.w, bounds.vw - 16), h: Math.min(desiredSize.h, bounds.vh - 16) };
  const [desiredPos, setPos] = useState({ x: 482, y: 54 });
  const pos = {
    x: clamp(desiredPos.x, 8, bounds.vw - size.w - 8),
    y: clamp(desiredPos.y, 8, bounds.vh - size.h - 8),
  };
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const canvasWrapRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<
    | { mode: 'drag'; sx: number; sy: number; ox: number; oy: number }
    | { mode: 'resize'; sx: number; sy: number; ow: number; oh: number }
    | { mode: 'pan'; sx: number; sy: number; ox: number; oy: number }
    | null
  >(null);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' && e.code !== 'Escape') return;
      if (
        typeof document !== 'undefined' &&
        document.querySelector(
          '[data-keybind-capturing="true"], [data-identity-modal], [data-settings-overlay], [data-player-settings-panel], [data-quick-graphics-popover], [data-quick-sim-popover]'
        )
      ) {
        return;
      }
      e.preventDefault(); e.stopImmediatePropagation(); e.stopPropagation(); onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onResize = () => setBounds(getViewportBounds());
    onResize();
    const onMove = (e: PointerEvent) => {
      const cur = dragRef.current;
      if (!cur) return;
      const { vw, vh } = getViewportBounds();
      if (cur.mode === 'drag') {
        setPos({ x: cur.ox + e.clientX - cur.sx, y: cur.oy + e.clientY - cur.sy });
      } else if (cur.mode === 'resize') {
        setSize({
          w: clamp(cur.ow + e.clientX - cur.sx, MIN_W, Math.max(MIN_W, Math.round(vw * 0.92))),
          h: clamp(cur.oh + e.clientY - cur.sy, MIN_H, Math.max(MIN_H, Math.round(vh * 0.86))),
        });
      } else {
        setPan({ x: cur.ox + e.clientX - cur.sx, y: cur.oy + e.clientY - cur.sy });
      }
    };
    const onUp = () => { dragRef.current = null; };
    window.addEventListener('resize', onResize);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      dragRef.current = null;
      window.removeEventListener('resize', onResize);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const el = canvasWrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      setZoom((z) => Number(clamp(z + (e.deltaY < 0 ? 0.14 : -0.14), MIN_ZOOM, MAX_ZOOM).toFixed(2)));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [open]);

  const canvasW = Math.max(360, size.w - 2);
  const { avgRttMs, unreachableCount } = model.summary;
  const hasCounts = Boolean(model.natSummary.cone || model.natSummary.symmetric);
  const hasMetrics = hasCounts || avgRttMs !== null || unreachableCount > 0;
  const compact = hasMetrics && size.w < (language === 'en-US' ? 660 : 600);
  const headerH = compact ? 58 : 38;
  const viewportH = Math.max(1, size.h - headerH - 52);
  // Fit the SVG as a unit once the name above the central star runs out of space.
  const canvasH = Math.max(260, viewportH);
  const unitsPerPixel = canvasH / viewportH;
  const layout = useMemo(() => computeTopologyLayout(model.nodes, canvasW, canvasH), [model.nodes, canvasW, canvasH]);
  const activePeerId = hoveredPeerId ?? selectedPeerId;
  const highlighted = useMemo(() => getHighlightedRouteElements(model.snapshot, activePeerId), [model.snapshot, activePeerId]);
  const hasFocus = Boolean(activePeerId);
  const edgeMeta = useMemo(() => {
    const activeRoute = activePeerId ? model.snapshot.routes.get(activePeerId) : null;
    const entries = model.edges.map((edge) => {
      const isRouteEdge = highlighted.edgeKeys.has(edge.key);
      const isMultiHop = Boolean(isRouteEdge && activeRoute && activeRoute.relayCount > 0);
      const edgeKind: keyof typeof TRANSPORT_EDGE_LABELS = isMultiHop ? 'multihop' : edge.transport;
      const edgeLabelText = `${TRANSPORT_EDGE_LABELS[edgeKind]} ${edge.rttMs}ms`;
      const pillW = Math.max(58, Math.round(edgeLabelText.length * 6.4 + 14));
      return { edge, isRouteEdge, isMultiHop, edgeKind, edgeLabelText, pillW };
    });
    const labelPositions = computeEdgeLabelPositions(
      entries.map((e) => ({ key: e.edge.key, fromId: e.edge.fromId, toId: e.edge.toId, labelWidth: e.pillW })),
      layout,
      canvasW,
      canvasH,
    );
    return { entries, labelPositions };
  }, [model.edges, model.snapshot.routes, activePeerId, highlighted.edgeKeys, layout, canvasW, canvasH]);
  const detailNode = model.nodes.find((n) => n.nodeId === activePeerId) ?? model.nodes.find((n) => n.isSelf) ?? model.nodes[0] ?? null;

  if (!open) return null;

  const stepZoom = (delta: number) => setZoom((z) => Number(clamp(z + delta, MIN_ZOOM, MAX_ZOOM).toFixed(2)));
  const resetView = () => { setZoom(1); setPan({ x: 0, y: 0 }); };

  const windowNode = (
    <div data-mesh-topology-window className="fixed z-[46] pointer-events-auto select-none" style={{ left: pos.x, top: pos.y, width: size.w, height: size.h }}>
      <ArenaChamferFrame cutSize={10} accentEdge="top" accentColor={SM_THEME.blue} showBrackets surfaceColor="rgba(9, 15, 26, 0.96)" borderColor="#426992" className="w-full h-full flex flex-col overflow-hidden">
        {/* Draggable Header Bar */}
        <div
          data-topology-drag-handle
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest('button')) return;
            dragRef.current = { mode: 'drag', sx: e.clientX, sy: e.clientY, ox: pos.x, oy: pos.y };
          }}
          style={{ height: headerH }}
          className="px-3 flex flex-wrap items-center justify-between gap-x-2 border-b border-[#253D59] bg-[#0D1A2B]/90 cursor-move shrink-0"
        >
          <div className="flex items-center gap-2 shrink-0">
            <Network className="w-4 h-4 text-[#00D4FF] shrink-0" />
            <span className="text-[12.8px] font-bold text-[#F1F6FC]">组网拓扑图</span>
          </div>
          {hasMetrics && (
            <div
              data-topology-metrics
              className={(compact ? 'order-last w-full ' : 'flex-1 ') + 'text-[10.5px] tabular-nums text-[#B8CCE0] whitespace-nowrap'}
            >
              <NatCounts summary={model.natSummary} />
              {avgRttMs !== null && <>{hasCounts && ' · '}{t('web.topology.latency', avgRttMs)}</>}
              {unreachableCount > 0 && (
                <span data-topology-disconnected className="ml-2 font-semibold text-[#FF737E]">
                  {t('web.topology.disconnected', unreachableCount)}
                </span>
              )}
            </div>
          )}
          <div className="flex items-center gap-1 shrink-0">
            <button type="button" onClick={() => stepZoom(-0.2)} aria-label="缩小拓扑图" title="缩小"
              className="w-6 h-6 inline-flex items-center justify-center rounded-[3px] bg-[#142337] border border-[#314E70] text-[#C8DDF2] hover:text-white cursor-pointer">
              <Minus className="w-3 h-3" />
            </button>
            <span className="w-[42px] text-center font-mono text-[10.5px] font-semibold text-[#D6E7F8]" data-topology-zoom-readout>
              {Math.round(zoom * 100)}%
            </span>
            <button type="button" onClick={() => stepZoom(0.2)} aria-label="放大拓扑图" title="放大"
              className="w-6 h-6 inline-flex items-center justify-center rounded-[3px] bg-[#142337] border border-[#314E70] text-[#C8DDF2] hover:text-white cursor-pointer">
              <Plus className="w-3 h-3" />
            </button>
            <button type="button" onClick={resetView} aria-label="适应画面" title="重置缩放与居中"
              className="h-6 px-2 inline-flex items-center gap-1 rounded-[3px] bg-[#142337] border border-[#314E70] text-[10.2px] font-semibold text-[#9FD6F5] hover:text-white cursor-pointer">
              <Maximize2 className="w-2.5 h-2.5" />适应画面
            </button>
            <button type="button" onClick={onClose} aria-label="关闭组网拓扑图" title="关闭 (ESC)"
              className="w-6 h-6 ml-1 inline-flex items-center justify-center rounded-[3px] text-[#95ABC6] hover:bg-[#22324A] hover:text-white cursor-pointer">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Interactive SVG Canvas */}
        <div
          ref={canvasWrapRef}
          className="relative flex-1 min-h-0 overflow-hidden bg-[#070E18] cursor-grab active:cursor-grabbing"
          onPointerDown={(e) => {
            if ((e.target as Element).closest('[data-topology-node]')) return;
            dragRef.current = { mode: 'pan', sx: e.clientX, sy: e.clientY, ox: pan.x, oy: pan.y };
          }}
        >
          <svg width={canvasW} height={viewportH} viewBox={`0 0 ${canvasW} ${canvasH}`} className="block w-full h-full" data-topology-svg>
            <defs>
              <pattern id="sm-topo-grid" width="28" height="28" patternUnits="userSpaceOnUse">
                <path d="M 28 0 L 0 0 0 28" fill="none" stroke="rgba(48, 79, 114, 0.22)" strokeWidth="1" />
              </pattern>
            </defs>
            <rect width={canvasW} height={canvasH} fill="url(#sm-topo-grid)" />

            <g transform={`translate(${canvasW / 2 + pan.x * unitsPerPixel}, ${canvasH / 2 + pan.y * unitsPerPixel}) scale(${zoom}) translate(${-canvasW / 2}, ${-canvasH / 2})`}>
              {edgeMeta.entries.map(({ edge, isRouteEdge, isMultiHop, edgeKind, edgeLabelText }) => {
                const labelPos = edgeMeta.labelPositions.get(edge.key);
                if (!labelPos) return null;
                const strokeColor = TRANSPORT_STROKE_COLORS[edgeKind];
                const isDashed = isMultiHop || edge.transport === 'turn' || !edge.bidirectional;

                return (
                  <g key={edge.key} data-topology-edge={edge.key} data-edge-highlighted={isRouteEdge ? 'true' : 'false'}
                    opacity={hasFocus ? (isRouteEdge ? 1 : 0.22) : edge.onSelfSpt ? 0.92 : 0.45}>
                    <path d={labelPos.path} fill="none" stroke={strokeColor}
                      strokeWidth={isRouteEdge ? 3.2 : edge.onSelfSpt ? 2 : 1.3}
                      strokeDasharray={isDashed ? '6 4' : undefined} strokeLinecap="round">
                      {isRouteEdge && <animate attributeName="stroke-dashoffset" from="20" to="0" dur="0.9s" repeatCount="indefinite" />}
                    </path>
                    <rect x={labelPos.x - labelPos.width / 2} y={labelPos.y - labelPos.height / 2} width={labelPos.width} height={labelPos.height} rx="3" fill="rgba(7, 13, 24, 0.92)"
                      stroke={strokeColor} strokeWidth={isRouteEdge ? 1.3 : 0.85} />
                    <text x={labelPos.x} y={labelPos.y + 3} textAnchor="middle" fill={isRouteEdge ? '#FFFFFF' : strokeColor}
                      fontSize="9.5" fontFamily="Consolas, Menlo, monospace" fontWeight="700" data-topology-edge-label={edge.key}>
                      {edgeLabelText}
                    </text>
                  </g>
                );
              })}

              {model.nodes.map((node) => {
                const pt = layout.get(node.nodeId);
                if (!pt) return null;
                const isFocused = activePeerId === node.nodeId;
                const isOnPath = highlighted.nodeIds.has(node.nodeId);
                const isRelayHop = Boolean(isOnPath && !isFocused && !node.isSelf && activePeerId && model.snapshot.routes.get(activePeerId)?.path.includes(node.nodeId));
                const ringColor = node.seat.color;

                return (
                  <g
                    key={node.nodeId}
                    transform={`translate(${pt.x}, ${pt.y})`}
                    data-topology-node={node.nodeId}
                    data-node-highlighted={isFocused ? 'true' : 'false'}
                    data-node-on-path={isOnPath ? 'true' : 'false'}
                    opacity={!node.isOnline ? 0.5 : hasFocus && !isOnPath ? 0.45 : 1}
                    className="cursor-pointer"
                    onClick={(e) => { e.stopPropagation(); onSelectPeer(selectedPeerId === node.nodeId ? null : node.nodeId); }}
                    onMouseEnter={() => onHoverPeer(node.nodeId)}
                    onMouseLeave={() => onHoverPeer(null)}
                  >
                    {node.isSelf && <circle r="25" fill="none" stroke={ringColor} strokeWidth="1.3" />}
                    {(isFocused || isRelayHop) && (
                      <circle r={isFocused ? 28 : 25} fill="none" stroke={isRelayHop ? '#818CF8' : ringColor}
                        strokeWidth={isFocused ? 2.2 : 1.8} strokeDasharray={isRelayHop ? '4 3' : undefined} opacity={0.9} />
                    )}
                    <circle r="21" fill={isFocused ? '#12304A' : '#0D1B2D'} stroke={ringColor} strokeWidth={node.isSelf || node.isOwner || node.isActingHost ? 2.6 : 1.9} />
                    <text y="-1" textAnchor="middle" fill="#F1F6FC" fontSize="11" fontWeight="700">{node.seat.short}</text>
                    <text y="11" textAnchor="middle" fill="#ABC0D4" fontSize="8.2" fontFamily="Consolas, Menlo, monospace">{getDeviceShortTag(node.deviceClass)}</text>
                    {(node.isOwner || node.isActingHost || node.isAdmin) && (
                      <g color={SM_THEME.roomAuthority} data-topology-authority={node.roleLabel}>
                        <rect x={node.isActingHost ? -15 : -9} y="-39" width={node.isActingHost ? 30 : 18} height="17" rx="4" fill="#0D1B2D" />
                        {node.isOwner || node.isActingHost
                          ? <Crown x={node.isActingHost ? -13 : -7} y="-37" size={14} />
                          : <Shield x="-7" y="-37" size={14} />}
                        {node.isActingHost && <text x="2" y="-27" fill="currentColor" fontSize="10">代</text>}
                      </g>
                    )}
                    <g paintOrder="stroke" stroke="#070E18" strokeWidth="3" strokeLinejoin="round">
                      <text y="34" textAnchor="middle" fill="#E5F0FA" fontSize="10.5" fontWeight={isFocused || node.isSelf ? '700' : '500'}>
                        {node.displayName.length > 12 ? `${node.displayName.slice(0, 11)}…` : node.displayName}
                      </text>
                    </g>
                  </g>
                );
              })}
            </g>
          </svg>
        </div>

        {/* Bottom Focused Node Detail Bar */}
        <div className="h-[52px] px-3 flex items-center justify-between gap-2 border-t border-[#243B56] bg-[#0B1525]/95 text-[11px] shrink-0" data-topology-detail-bar>
          {detailNode ? (
            <>
              <div className="flex items-center gap-2 min-w-0">
                <span className="px-1.5 py-0.5 rounded-[2px] text-[10px] font-bold text-white shrink-0" style={{ backgroundColor: `${detailNode.seat.color}33`, border: `1px solid ${detailNode.seat.color}88` }}>
                  {detailNode.seat.full}
                </span>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="font-bold text-[#F1F6FC] truncate">{detailNode.displayName}</span>
                    {detailNode.isOwner || detailNode.isActingHost || detailNode.isAdmin
                      ? <RoomAuthorityBadge>{detailNode.roleLabel}</RoomAuthorityBadge>
                      : <span className="text-[10px] text-[#95ABC6] shrink-0">{detailNode.roleLabel}</span>}
                    <span className="text-[10px] text-[#95ABC6] shrink-0">{formatDeviceClassLabel(detailNode.deviceClass)}</span>
                  </div>
                  <div className="text-[10.2px] font-mono text-[#7CE6FC] truncate">路径：{detailNode.linkBadge.label}</div>
                </div>
              </div>
            </>
          ) : (
            <span className="text-[#7A92AD]">暂无在线拓扑节点</span>
          )}
        </div>

        {/* Bottom-Right Resize Handle */}
        <div
          data-topology-resize-handle
          onPointerDown={(e) => {
            e.stopPropagation();
            dragRef.current = { mode: 'resize', sx: e.clientX, sy: e.clientY, ow: size.w, oh: size.h };
          }}
          className="absolute right-0 bottom-0 w-4 h-4 cursor-nwse-resize flex items-end justify-end p-0.5 text-[#5D82A8] hover:text-[#7CE6FC]"
          title="拖拽调整窗口大小"
        >
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
            <path d="M 9 1 L 1 9 M 9 5 L 5 9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </div>
      </ArenaChamferFrame>
    </div>
  );

  return typeof document !== 'undefined' && document.body ? createPortal(windowNode, document.body) : windowNode;
}
