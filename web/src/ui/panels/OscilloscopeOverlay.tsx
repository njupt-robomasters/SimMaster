import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Download,
  GripHorizontal,
  Pause,
  Play,
  Trash2,
  X,
} from 'lucide-react';
import type { ArenaId, OscilloscopeSample } from '@/contracts';
import { patchUserPreferences, readUserPreferences } from '@/app/UserPreferencesStore';
import { useAppStore } from '@/store';
import { NativeSegmentedSelector } from '@/ui/arena';
import { Oscilloscope3dMarkerTab } from './oscilloscope/Oscilloscope3dMarkerTab';
import { OscilloscopeAddedSignalsPanel } from './oscilloscope/OscilloscopeAddedSignalsPanel';
import { OscilloscopeCanvas } from './oscilloscope/OscilloscopeCanvas';
import { OscilloscopeChannelSidebar } from './oscilloscope/OscilloscopeChannelSidebar';
import type {
  ResolvedScopeChannel,
  ScopeTabId,
  SelectedScopeChannel,
} from './oscilloscope/oscilloscopeTypes';
import { RefereePacketLatch } from './oscilloscope/refereePacketLatch';
import {
  allocateChannelColor,
  DEFAULT_SCOPE_SIGNAL_IDS,
  deriveLiveRefereeValues,
  getRefereeSignalById,
  nextPaletteColor,
  quantizeRefereeValues,
  resolveSampleSignalValue,
} from './oscilloscope/refereeSignalCatalog';

const SCOPE_MIN_WIDTH = 760;
const SCOPE_MIN_HEIGHT = 380;
const SCOPE_DEFAULT_WIDTH = 1120;
const SCOPE_DEFAULT_HEIGHT = 556;
const SCOPE_VIEWPORT_MARGIN = 8;
/** Keep oscilloscope bottom >= 44px above viewport bottom so it never covers the 36px ControlHintStrip. */
const SCOPE_BOTTOM_CLEARANCE = 44;

function clampScopePosToViewport(
  posX: number,
  posY: number,
  width: number,
  height: number,
): { x: number; y: number } {
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 720;
  const maxX = Math.max(
    SCOPE_VIEWPORT_MARGIN,
    vw - Math.min(width, vw) - SCOPE_VIEWPORT_MARGIN,
  );
  const maxY = Math.max(
    SCOPE_VIEWPORT_MARGIN,
    vh - Math.min(height, vh - SCOPE_BOTTOM_CLEARANCE) - SCOPE_BOTTOM_CLEARANCE,
  );
  return {
    x: Math.round(Math.max(SCOPE_VIEWPORT_MARGIN, Math.min(maxX, posX))),
    y: Math.round(Math.max(SCOPE_VIEWPORT_MARGIN, Math.min(maxY, posY))),
  };
}

function clampScopeSizeToViewport(
  width: number,
  height: number,
  posX: number,
  posY: number,
): { width: number; height: number } {
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 720;
  const maxW = Math.max(SCOPE_MIN_WIDTH, vw - posX - SCOPE_VIEWPORT_MARGIN);
  const maxH = Math.max(SCOPE_MIN_HEIGHT, vh - posY - SCOPE_BOTTOM_CLEARANCE);
  return {
    width: Math.round(Math.max(SCOPE_MIN_WIDTH, Math.min(maxW, width))),
    height: Math.round(Math.max(SCOPE_MIN_HEIGHT, Math.min(maxH, height))),
  };
}

function buildInitialSelectedChannels(): SelectedScopeChannel[] {
  const savedChannels = readUserPreferences().oscilloscope?.selectedChannels;
  if (savedChannels !== undefined) {
    const valid: SelectedScopeChannel[] = [];
    for (const ch of savedChannels) {
      if (!getRefereeSignalById(ch.signalId)) continue;
      valid.push({
        signalId: ch.signalId,
        visible: Boolean(ch.visible),
        color: ch.color || allocateChannelColor(valid.map((c) => c.color)),
      });
    }
    return valid;
  }
  const list: SelectedScopeChannel[] = [];
  for (const id of DEFAULT_SCOPE_SIGNAL_IDS) {
    const sig = getRefereeSignalById(id);
    if (!sig) continue;
    const color = allocateChannelColor(list.map((c) => c.color));
    list.push({ signalId: sig.id, visible: true, color });
  }
  return list;
}

export interface OscilloscopeOverlayProps {
  isOpen?: boolean;
  onClose?: () => void;
  defaultTab?: ScopeTabId;
}

/**
 * 2-Tab Real-Time Referee-Packet Oscilloscope & 3D Position Indicator:
 * - Tab 1 (`实时波形`): 3-column layout — Left full-height signal browser (2-level `裁判系统` +
 *   `中文名 (0xXXXX 英文名)` packet selector), Center high-DPI Canvas2D waveform chart,
 *   and Right dedicated `已添加信号` manager.
 * - Tab 2 (`3D 位置指示`): Manifest-driven component checklist synced to live 3D->2D arena overlay.
 */
export function OscilloscopeOverlay({
  isOpen: controlledOpen,
  onClose: controlledClose,
  defaultTab = 'waveform',
}: OscilloscopeOverlayProps) {
  const storeOpen = useAppStore((s) => s.openOverlays.oscilloscope);
  const isOpen = controlledOpen ?? storeOpen;
  const samples = useAppStore((s) => s.oscilloscopeSamples);
  const mcuBoards = useAppStore((s) => s.mcuBoards);
  const arenaId = useAppStore((s) => s.arenaId);
  const matchSnapshot = useAppStore((s) => s.matchSnapshot);
  const resetSequence = matchSnapshot?.resetSequence ?? null;
  const perfStats = useAppStore((s) => s.perfStats);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const controlSource = useAppStore((s) => s.controlSource);
  const pushSample = useAppStore((s) => s.pushOscilloscopeSample);
  const clearSamples = useAppStore((s) => s.clearOscilloscopeSamples);
  const closeOverlayStore = useAppStore((s) => s.closeOverlay);
  const pushToast = useAppStore((s) => s.pushToast);

  const closeOverlay = () =>
    controlledClose ? controlledClose() : closeOverlayStore('oscilloscope');

  const dragRef = useRef<{
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const resizeRef = useRef<{
    startX: number;
    startY: number;
    originW: number;
    originH: number;
  } | null>(null);
  const enrichedCacheRef = useRef(new WeakMap<OscilloscopeSample, OscilloscopeSample>());
  const packetLatchRef = useRef(new RefereePacketLatch());
  const latchScopeRef = useRef<{
    arenaId: ArenaId;
    resetSequence: number | null;
    selectedRobotId: number;
  }>({
    arenaId,
    resetSequence,
    selectedRobotId,
  });
  const lastExternalSampleAtRef = useRef(0);
  const lastSelfSampleRef = useRef<OscilloscopeSample | null>(null);
  const fallbackClockRef = useRef(0);
  const latestTelemetryRef = useRef({
    matchSnapshot,
    selectedRobotId,
    perfStats,
    mcuBoards,
    controlSource,
  });
  latestTelemetryRef.current = {
    matchSnapshot,
    selectedRobotId,
    perfStats,
    mcuBoards,
    controlSource,
  };

  const [tab, setTab] = useState<ScopeTabId>(defaultTab);
  const [panelPos, setPanelPos] = useState(() => {
    const initialSize = clampScopeSizeToViewport(SCOPE_DEFAULT_WIDTH, SCOPE_DEFAULT_HEIGHT, 56, 60);
    return clampScopePosToViewport(56, 60, initialSize.width, initialSize.height);
  });
  const [panelSize, setPanelSize] = useState(() => {
    const initialSize = clampScopeSizeToViewport(SCOPE_DEFAULT_WIDTH, SCOPE_DEFAULT_HEIGHT, 56, 60);
    const initialPos = clampScopePosToViewport(56, 60, initialSize.width, initialSize.height);
    return clampScopeSizeToViewport(SCOPE_DEFAULT_WIDTH, SCOPE_DEFAULT_HEIGHT, initialPos.x, initialPos.y);
  });
  const panelBoundsRef = useRef({ pos: panelPos, size: panelSize });
  panelBoundsRef.current = { pos: panelPos, size: panelSize };
  const [paused, setPaused] = useState(false);
  const [autoScale, setAutoScale] = useState(() => readUserPreferences().oscilloscope?.autoScale ?? true);
  const [normalize, setNormalize] = useState(() => readUserPreferences().oscilloscope?.normalize ?? false);
  const [timebaseSec, setTimebaseSec] = useState<number>(
    () => readUserPreferences().oscilloscope?.timebaseSec ?? 10,
  );
  const [cursorRatio, setCursorRatio] = useState<number | null>(null);
  const [selectedChannels, setSelectedChannels] = useState<SelectedScopeChannel[]>(
    buildInitialSelectedChannels,
  );

  // Enrich incoming raw store samples with full 2027 Referee/Motor/Battery/Capacitor telemetry,
  // then pass through protocol-accurate RefereePacketLatch (discrete 1/3/10 Hz / triggered ZOH
  // + exact C wire-type quantization) while keeping motor/battery/capacitor streams continuous.
  const enrichedSamples = useMemo<OscilloscopeSample[]>(() => {
    const prevLatchScope = latchScopeRef.current;
    const scopeChanged =
      prevLatchScope.arenaId !== arenaId ||
      prevLatchScope.selectedRobotId !== selectedRobotId ||
      (prevLatchScope.resetSequence !== null &&
        resetSequence !== null &&
        prevLatchScope.resetSequence !== resetSequence);
    if (scopeChanged || samples.length === 0) {
      latchScopeRef.current = { arenaId, resetSequence, selectedRobotId };
      packetLatchRef.current.reset();
      enrichedCacheRef.current = new WeakMap<OscilloscopeSample, OscilloscopeSample>();
    } else if (prevLatchScope.resetSequence !== resetSequence) {
      latchScopeRef.current = { arenaId, resetSequence, selectedRobotId };
    }

    if (samples.length === 0) return [];
    const cache = enrichedCacheRef.current;
    const latch = packetLatchRef.current;
    // If even the earliest sample in the buffer has never been processed, the store buffer was
    // cleared and repopulated within a single React batch — reset the packet latch cleanly.
    if (!cache.has(samples[0])) {
      latch.reset();
    }
    const tail = samples[samples.length - 1];
    if (tail !== lastSelfSampleRef.current) {
      lastExternalSampleAtRef.current = Date.now();
    }
    return samples.map((raw) => {
      const cached = cache.get(raw);
      if (cached) return cached;
      const continuousValues = matchSnapshot
        ? {
            ...deriveLiveRefereeValues({
              matchSnapshot,
              selectedRobotId,
              perfStats,
              mcuBoards,
              controlSource,
              timeSec: raw.timestampS,
              rawSample: raw.values,
            }),
            ...raw.values,
          }
        : raw.values;
      const latched = latch.processSample(raw.timestampS, continuousValues);
      cache.set(raw, latched);
      return latched;
    });
  }, [samples, arenaId, resetSequence, matchSnapshot, selectedRobotId, perfStats, mcuBoards, controlSource]);

  const [frozenSamples, setFrozenSamples] = useState<OscilloscopeSample[]>(enrichedSamples);
  const prevMatchScopeRef = useRef<{ arenaId: ArenaId; resetSequence: number | null }>({
    arenaId,
    resetSequence,
  });

  useEffect(() => {
    const prev = prevMatchScopeRef.current;
    const arenaChanged = prev.arenaId !== arenaId;
    const resetChanged =
      prev.resetSequence !== null &&
      resetSequence !== null &&
      prev.resetSequence !== resetSequence;
    prevMatchScopeRef.current = { arenaId, resetSequence };

    if (!arenaChanged && !resetChanged) return;
    fallbackClockRef.current = 0;
    lastExternalSampleAtRef.current = 0;
    lastSelfSampleRef.current = null;
    packetLatchRef.current.reset();
    enrichedCacheRef.current = new WeakMap<OscilloscopeSample, OscilloscopeSample>();
    setPaused(false);
    setFrozenSamples([]);
    setCursorRatio(null);
    clearSamples();
  }, [arenaId, resetSequence, clearSamples]);

  const updateSelectedChannels = (updater: (prev: SelectedScopeChannel[]) => SelectedScopeChannel[]) => {
    setSelectedChannels((prev) => {
      const next = updater(prev);
      if (next !== prev) {
        patchUserPreferences({ oscilloscope: { selectedChannels: next } });
      }
      return next;
    });
  };

  const handleAddChannel = (signalId: string) => {
    const sig = getRefereeSignalById(signalId);
    if (!sig) return;
    updateSelectedChannels((prev) => {
      const existing = prev.find((c) => c.signalId === sig.id);
      if (existing) {
        if (existing.visible) return prev;
        return prev.map((c) => (c.signalId === sig.id ? { ...c, visible: true } : c));
      }
      const color = allocateChannelColor(prev.map((c) => c.color));
      return [...prev, { signalId: sig.id, visible: true, color }];
    });
  };

  const handleToggleChannel = (signalId: string, visible: boolean) => {
    updateSelectedChannels((prev) =>
      prev.map((c) => (c.signalId === signalId ? { ...c, visible } : c)),
    );
  };

  const handleCycleChannelColor = (signalId: string) => {
    updateSelectedChannels((prev) =>
      prev.map((c) =>
        c.signalId === signalId ? { ...c, color: nextPaletteColor(c.color) } : c,
      ),
    );
  };

  const handleRemoveChannel = (signalId: string) => {
    updateSelectedChannels((prev) => prev.filter((c) => c.signalId !== signalId));
  };

  const handleClearChannels = () => {
    updateSelectedChannels(() => []);
  };

  const handleTimebaseChange = (nextSec: number) => {
    setTimebaseSec(nextSec);
    patchUserPreferences({ oscilloscope: { timebaseSec: nextSec } });
  };

  const handleToggleAutoScale = () => {
    setAutoScale((prev) => {
      const next = !prev;
      patchUserPreferences({ oscilloscope: { autoScale: next } });
      return next;
    });
  };

  const handleToggleNormalize = () => {
    setNormalize((prev) => {
      const next = !prev;
      patchUserPreferences({ oscilloscope: { normalize: next } });
      return next;
    });
  };

  useEffect(() => {
    if (isOpen && useAppStore.getState().openOverlays.settings) {
      useAppStore.getState().closeOverlay('settings');
    }
  }, [isOpen]);

  useEffect(() => {
    if (!paused) setFrozenSamples(enrichedSamples);
  }, [paused, enrichedSamples]);

  // Fallback live sampler when matchSnapshot is active (e.g. spectator seat) without ArenaViewport pushes.
  useEffect(() => {
    if (!isOpen || paused) return;
    const timer = window.setInterval(() => {
      const ctx = latestTelemetryRef.current;
      if (!ctx.matchSnapshot) return;
      if (Date.now() - lastExternalSampleAtRef.current < 140) return;
      const storeSamples = useAppStore.getState().oscilloscopeSamples;
      const lastT = storeSamples[storeSamples.length - 1]?.timestampS ?? 0;
      const snapT = ctx.matchSnapshot.elapsedSeconds;
      const nextT =
        snapT > lastT + 1e-4
          ? snapT
          : Math.max(lastT, fallbackClockRef.current) + 0.05;
      fallbackClockRef.current = nextT;
      const latestRaw = storeSamples[storeSamples.length - 1]?.values;
      const nextSample: OscilloscopeSample = {
        timestampS: nextT,
        values: deriveLiveRefereeValues({
          matchSnapshot: ctx.matchSnapshot,
          selectedRobotId: ctx.selectedRobotId,
          perfStats: ctx.perfStats,
          mcuBoards: ctx.mcuBoards,
          controlSource: ctx.controlSource,
          timeSec: nextT,
          rawSample: latestRaw,
        }),
      };
      lastSelfSampleRef.current = nextSample;
      pushSample(nextSample);
    }, 50);
    return () => window.clearInterval(timer);
  }, [isOpen, paused, pushSample]);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (drag) {
        const curSize = panelBoundsRef.current.size;
        setPanelPos(
          clampScopePosToViewport(
            drag.originX + e.clientX - drag.startX,
            drag.originY + e.clientY - drag.startY,
            curSize.width,
            curSize.height,
          ),
        );
        return;
      }
      const resize = resizeRef.current;
      if (resize) {
        const curPos = panelBoundsRef.current.pos;
        setPanelSize(
          clampScopeSizeToViewport(
            resize.originW + (e.clientX - resize.startX),
            resize.originH + (e.clientY - resize.startY),
            curPos.x,
            curPos.y,
          ),
        );
      }
    };
    const onUp = () => {
      dragRef.current = null;
      resizeRef.current = null;
    };
    const onViewportResize = () => {
      const { pos, size } = panelBoundsRef.current;
      const prelimSize = clampScopeSizeToViewport(size.width, size.height, SCOPE_VIEWPORT_MARGIN, SCOPE_VIEWPORT_MARGIN);
      const clampedPos = clampScopePosToViewport(pos.x, pos.y, prelimSize.width, prelimSize.height);
      const clampedSize = clampScopeSizeToViewport(prelimSize.width, prelimSize.height, clampedPos.x, clampedPos.y);
      setPanelPos(clampedPos);
      setPanelSize(clampedSize);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('resize', onViewportResize);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('resize', onViewportResize);
    };
  }, []);

  const resolvedChannels = useMemo<ResolvedScopeChannel[]>(() => {
    const out: ResolvedScopeChannel[] = [];
    for (const ch of selectedChannels) {
      const sig = getRefereeSignalById(ch.signalId);
      if (sig) out.push({ ...ch, signal: sig });
    }
    return out;
  }, [selectedChannels]);

  const activeChannels = useMemo(
    () => resolvedChannels.filter((c) => c.visible),
    [resolvedChannels],
  );

  const displaySamples = paused ? frozenSamples : enrichedSamples;
  const visibleSamples = useMemo(() => {
    if (displaySamples.length === 0) return [];
    const minT = displaySamples[displaySamples.length - 1].timestampS - timebaseSec;
    return displaySamples.filter((s) => s.timestampS >= minT);
  }, [displaySamples, timebaseSec]);

  // Live preview sample for the packet field browser even before sampling starts
  const livePreviewSample = useMemo<OscilloscopeSample | null>(() => {
    const latest = displaySamples[displaySamples.length - 1];
    if (latest) return latest;
    if (!matchSnapshot) return null;
    const tSec = matchSnapshot.elapsedSeconds;
    const derived = deriveLiveRefereeValues({
      matchSnapshot,
      selectedRobotId,
      perfStats,
      mcuBoards,
      controlSource,
      timeSec: tSec,
    });
    return {
      timestampS: tSec,
      values: quantizeRefereeValues(derived),
    };
  }, [displaySamples, matchSnapshot, selectedRobotId, perfStats, mcuBoards, controlSource]);

  if (!isOpen) return null;

  const handleExportCsv = () => {
    if (activeChannels.length === 0) {
      pushToast('warning', '请先添加并开启至少一条信号通道');
      return;
    }
    if (visibleSamples.length === 0) {
      pushToast('warning', '当前无采样数据可导出');
      return;
    }
    const lines = [
      ['timestamp_s', ...activeChannels.map((c) => c.signal.fieldName)].join(','),
      ...visibleSamples.map((s) =>
        [
          s.timestampS.toFixed(4),
          ...activeChannels.map((c) => {
            const v = resolveSampleSignalValue(s, c.signal);
            return v !== undefined ? v.toString() : '';
          }),
        ].join(','),
      ),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `simmaster-scope-${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    pushToast('success', `已导出 ${visibleSamples.length} 行波形 CSV`);
  };

  let cursorSample: OscilloscopeSample | null = visibleSamples[visibleSamples.length - 1] ?? null;
  if (cursorRatio !== null && visibleSamples.length > 0) {
    const targetT =
      visibleSamples[visibleSamples.length - 1].timestampS - timebaseSec + cursorRatio * timebaseSec;
    let best = visibleSamples[0];
    let bestDiff = Math.abs(best.timestampS - targetT);
    for (const s of visibleSamples) {
      const diff = Math.abs(s.timestampS - targetT);
      if (diff < bestDiff) {
        best = s;
        bestDiff = diff;
      }
    }
    cursorSample = best;
  }

  const latestTime =
    visibleSamples[visibleSamples.length - 1]?.timestampS ?? matchSnapshot?.elapsedSeconds ?? 0;

  return (
    <div
      className="fixed z-40 max-w-[calc(100vw-16px)] max-h-[calc(100vh-52px)] select-none"
      style={{ left: panelPos.x, top: panelPos.y, width: panelSize.width, height: panelSize.height }}
      data-scope-view
    >
      {/* Crisp rounded dark-glass shell with zero missing-corner chamfer clips */}
      <div className="relative flex flex-col h-full rounded-[8px] border border-[#4D6E90]/90 bg-[#0B1726]/96 backdrop-blur-md shadow-[0_18px_48px_rgba(2,8,18,0.78)] p-2.5 overflow-hidden">
        <span
          aria-hidden
          className="pointer-events-none absolute top-0 left-0 right-0 h-[2px] bg-gradient-to-r from-[#00D4FF]/90 via-[#38BDF8]/55 to-transparent"
        />

        {/* Header & Drag Bar */}
        <div className="flex items-center justify-between gap-2 pb-1.5">
          <div
            className="flex-1 flex items-center justify-between gap-3 cursor-move pr-2"
            onPointerDown={(e) => {
              dragRef.current = {
                startX: e.clientX,
                startY: e.clientY,
                originX: panelPos.x,
                originY: panelPos.y,
              };
            }}
          >
            <div className="flex items-center gap-2">
              <GripHorizontal className="w-4 h-4 text-[#7A94B0]" />
              <Activity className="w-4 h-4 text-[#00D4FF]" />
              <span className="text-[13px] font-semibold text-[#F1F6FC]">实时诊断与示波器</span>
            </div>

            <div className="flex items-center gap-3">
              <span
                data-scope-status={paused ? 'paused' : 'sampling'}
                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[4px] border text-[11px] font-medium ${
                  paused
                    ? 'bg-[#2B241A]/85 border-[#F4A261]/45 text-[#F6C88F]'
                    : 'bg-[#0F2C23]/85 border-[#36D97C]/45 text-[#7CF0A8]'
                }`}
              >
                <span
                  className={`w-2 h-2 rounded-full ${
                    paused ? 'bg-[#F4A261]' : 'bg-[#36D97C] animate-pulse'
                  }`}
                />
                <span>{paused ? '已暂停' : '采样中'}</span>
              </span>
              <span className="font-mono text-[11.5px] text-[#9FB6D1] sm-tabular" data-scope-clock>
                t = {latestTime.toFixed(2)}s
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={closeOverlay}
            className="w-6 h-6 rounded-[5px] flex items-center justify-center text-[#ABC0D3] hover:bg-[#3E2635]/60 hover:text-[#FF9DAD] cursor-pointer transition-colors"
            aria-label="关闭示波器"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Strictly 2 Tabs */}
        <div className="flex items-center gap-1.5 pb-2 mb-2 border-b border-[#1E354D]">
          {(
            [
              ['waveform', '实时波形'],
              ['indicators', '3D 位置指示'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              data-scope-tab={id}
              onClick={() => setTab(id)}
              className={`h-[26px] px-3 rounded-[5px] border text-[11.5px] cursor-pointer transition-colors ${
                tab === id
                  ? 'bg-[#17425E] border-[#00D4FF] text-white font-semibold'
                  : 'bg-[#102234] border-[#27405A] text-[#9BB6CE] hover:bg-[#183149] hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {tab === 'waveform' && (
          <div className="flex-1 min-h-0 flex flex-col gap-2">
            <div className="flex-1 min-h-0 flex flex-col md:flex-row gap-2 overflow-hidden" data-scope-columns>
              <OscilloscopeChannelSidebar
                channels={resolvedChannels}
                cursorSample={cursorSample}
                livePreviewSample={livePreviewSample}
                onAddChannel={handleAddChannel}
                onRemoveChannel={handleRemoveChannel}
              />
              <OscilloscopeCanvas
                visibleSamples={visibleSamples}
                activeChannels={activeChannels}
                totalChannelCount={resolvedChannels.length}
                timebaseSec={timebaseSec}
                autoScale={autoScale}
                normalize={normalize}
                cursorRatio={cursorRatio}
                cursorSample={cursorSample}
                onCursorRatioChange={setCursorRatio}
              />
              <OscilloscopeAddedSignalsPanel
                channels={resolvedChannels}
                cursorSample={cursorSample}
                livePreviewSample={livePreviewSample}
                onToggleChannel={handleToggleChannel}
                onCycleChannelColor={handleCycleChannelColor}
                onRemoveChannel={handleRemoveChannel}
                onClearChannels={handleClearChannels}
              />
            </div>

            <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 pt-1 pr-4 text-[11.5px]">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[#B4C6DA]">时间窗</span>
                <div className="w-[180px]">
                  <NativeSegmentedSelector<number>
                    height={26}
                    value={timebaseSec}
                    options={[
                      { value: 5, label: '5s' },
                      { value: 10, label: '10s' },
                      { value: 30, label: '30s' },
                    ]}
                    onChange={handleTimebaseChange}
                  />
                </div>
                <button
                  type="button"
                  onClick={() => setPaused((v) => !v)}
                  data-scope-toggle-pause
                  className="h-[26px] px-2.5 rounded-[5px] bg-[#163046] border border-[#294966] text-[#C5E9FF] hover:brightness-115 cursor-pointer inline-flex items-center gap-1 transition-all"
                >
                  {paused ? <Play className="w-3 h-3" /> : <Pause className="w-3 h-3" />}
                  {paused ? '继续' : '暂停'}
                </button>
                <button
                  type="button"
                  onClick={clearSamples}
                  data-scope-clear-samples
                  className="h-[26px] px-2.5 rounded-[5px] bg-[#163046] border border-[#294966] text-[#C5E9FF] hover:brightness-115 cursor-pointer inline-flex items-center gap-1 transition-all"
                >
                  <Trash2 className="w-3 h-3" />
                  清空采样
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleToggleAutoScale}
                  className={`h-[26px] px-2.5 rounded-[5px] border cursor-pointer transition-colors ${
                    autoScale
                      ? 'bg-[#194A67] border-[#00D4FF]/60 text-white'
                      : 'bg-[#163046] border-[#294966] text-[#C5E9FF]'
                  }`}
                >
                  自适应 Y 轴
                </button>
                <button
                  type="button"
                  onClick={handleToggleNormalize}
                  className={`h-[26px] px-2.5 rounded-[5px] border cursor-pointer transition-colors ${
                    normalize
                      ? 'bg-[#194A67] border-[#00D4FF]/60 text-white'
                      : 'bg-[#163046] border-[#294966] text-[#C5E9FF]'
                  }`}
                >
                  归一化
                </button>
                <button
                  type="button"
                  onClick={handleExportCsv}
                  className="h-[26px] px-2.5 rounded-[5px] bg-[#12364E] border border-[#00D4FF]/60 text-[#7CE6FC] hover:brightness-115 cursor-pointer inline-flex items-center gap-1 transition-all"
                >
                  <Download className="w-3 h-3" />
                  导出 CSV
                </button>
              </div>
            </div>
          </div>
        )}

        {tab === 'indicators' && (
          <div className="flex-1 min-h-0 overflow-y-auto">
            <Oscilloscope3dMarkerTab profileId={selectedProfileId} robotId={selectedRobotId} />
          </div>
        )}

        {/* Bottom-right resize grip matching native ScopeView.axaml */}
        <div
          role="separator"
          aria-label="调整示波器尺寸"
          title="拖动调整尺寸"
          data-scope-resize-grip
          onPointerDown={(e) => {
            e.stopPropagation();
            e.preventDefault();
            resizeRef.current = {
              startX: e.clientX,
              startY: e.clientY,
              originW: panelSize.width,
              originH: panelSize.height,
            };
          }}
          className="absolute right-0.5 bottom-0.5 w-4 h-4 flex items-end justify-end p-0.5 cursor-nwse-resize text-[#799AB4] hover:text-[#00D4FF] transition-colors z-10"
        >
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
            <path
              d="M 0,9 L 9,0 M 5,9 L 9,5"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </div>
      </div>
    </div>
  );
}
