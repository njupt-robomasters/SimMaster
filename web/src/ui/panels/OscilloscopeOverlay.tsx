import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Download,
  GripHorizontal,
  Pause,
  Play,
  Trash2,
  Waves,
  X,
} from 'lucide-react';
import type { OscilloscopeSample } from '@/contracts';
import { useAppStore } from '@/store';
import { NativeSegmentedSelector } from '@/ui/arena';
import { Oscilloscope3dMarkerTab } from './oscilloscope/Oscilloscope3dMarkerTab';
import { OscilloscopeCanvas } from './oscilloscope/OscilloscopeCanvas';
import { OscilloscopeChannelSidebar } from './oscilloscope/OscilloscopeChannelSidebar';
import type {
  ResolvedScopeChannel,
  ScopeTabId,
  SelectedScopeChannel,
} from './oscilloscope/oscilloscopeTypes';
import {
  allocateChannelColor,
  buildDemoRefereeSample,
  DEFAULT_SCOPE_SIGNAL_IDS,
  deriveLiveRefereeValues,
  getRefereeSignalById,
  nextPaletteColor,
  resolveSampleSignalValue,
} from './oscilloscope/refereeSignalCatalog';

export interface OscilloscopeOverlayProps {
  isOpen?: boolean;
  onClose?: () => void;
  defaultTab?: ScopeTabId;
}

function buildInitialSelectedChannels(): SelectedScopeChannel[] {
  const list: SelectedScopeChannel[] = [];
  for (const id of DEFAULT_SCOPE_SIGNAL_IDS) {
    const sig = getRefereeSignalById(id);
    if (!sig) continue;
    const color = allocateChannelColor(list.map((c) => c.color));
    list.push({ signalId: sig.id, visible: true, color });
  }
  return list;
}

/**
 * 2-Tab Real-Time Referee-Packet Oscilloscope & 3D Position Indicator:
 * - Tab 1 (`实时波形`): Left sidebar (2-level `裁判系统` + `中文名 (0xXXXX 英文名)` packet browser
 *   & color-coded independent-enable channel manager) + Right high-DPI Canvas2D waveform plotter.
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
  const matchSnapshot = useAppStore((s) => s.matchSnapshot);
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
  const demoTickRef = useRef(0);
  const enrichedCacheRef = useRef(new WeakMap<OscilloscopeSample, OscilloscopeSample>());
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
  const [panelPos, setPanelPos] = useState({ x: 56, y: 60 });
  const [paused, setPaused] = useState(false);
  const [autoScale, setAutoScale] = useState(true);
  const [normalize, setNormalize] = useState(false);
  const [timebaseSec, setTimebaseSec] = useState<number>(10);
  const [demoWave, setDemoWave] = useState(false);
  const [cursorRatio, setCursorRatio] = useState<number | null>(null);
  const [selectedChannels, setSelectedChannels] = useState<SelectedScopeChannel[]>(
    buildInitialSelectedChannels,
  );

  // Enrich incoming raw store samples with full 2027 Referee/Motor/Battery/Capacitor telemetry
  // while preserving explicit values pushed directly (e.g. demo waves or unit test fixtures).
  const enrichedSamples = useMemo<OscilloscopeSample[]>(() => {
    if (samples.length === 0) return [];
    const tail = samples[samples.length - 1];
    if (tail !== lastSelfSampleRef.current) {
      lastExternalSampleAtRef.current = Date.now();
    }
    const cache = enrichedCacheRef.current;
    return samples.map((raw) => {
      const cached = cache.get(raw);
      if (cached) return cached;
      if (!matchSnapshot) {
        cache.set(raw, raw);
        return raw;
      }
      const derived = deriveLiveRefereeValues({
        matchSnapshot,
        selectedRobotId,
        perfStats,
        mcuBoards,
        controlSource,
        timeSec: raw.timestampS,
        rawSample: raw.values,
      });
      const merged: OscilloscopeSample = {
        timestampS: raw.timestampS,
        values: { ...derived, ...raw.values },
      };
      cache.set(raw, merged);
      return merged;
    });
  }, [samples, matchSnapshot, selectedRobotId, perfStats, mcuBoards, controlSource]);

  const [frozenSamples, setFrozenSamples] = useState<OscilloscopeSample[]>(enrichedSamples);

  const handleAddChannel = (signalId: string) => {
    const sig = getRefereeSignalById(signalId);
    if (!sig) return;
    setSelectedChannels((prev) => {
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
    setSelectedChannels((prev) =>
      prev.map((c) => (c.signalId === signalId ? { ...c, visible } : c)),
    );
  };

  const handleCycleChannelColor = (signalId: string) => {
    setSelectedChannels((prev) =>
      prev.map((c) =>
        c.signalId === signalId ? { ...c, color: nextPaletteColor(c.color) } : c,
      ),
    );
  };

  const handleRemoveChannel = (signalId: string) => {
    setSelectedChannels((prev) => prev.filter((c) => c.signalId !== signalId));
  };

  const handleClearChannels = () => {
    setSelectedChannels([]);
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
    if (!isOpen || paused || demoWave) return;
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
  }, [isOpen, paused, demoWave, pushSample]);

  useEffect(() => {
    if (!isOpen || !demoWave || paused) return;
    const timer = window.setInterval(() => {
      demoTickRef.current += 0.05;
      pushSample(buildDemoRefereeSample(demoTickRef.current));
    }, 50);
    return () => window.clearInterval(timer);
  }, [isOpen, demoWave, paused, pushSample]);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      setPanelPos({
        x: Math.max(8, Math.min(window.innerWidth - 280, drag.originX + e.clientX - drag.startX)),
        y: Math.max(8, Math.min(window.innerHeight - 160, drag.originY + e.clientY - drag.startY)),
      });
    };
    const onUp = () => {
      dragRef.current = null;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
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
    return {
      timestampS: tSec,
      values: deriveLiveRefereeValues({
        matchSnapshot,
        selectedRobotId,
        perfStats,
        mcuBoards,
        controlSource,
        timeSec: tSec,
      }),
    };
  }, [displaySamples, matchSnapshot, selectedRobotId, perfStats, mcuBoards, controlSource]);

  if (!isOpen) return null;

  const handleExportCsv = () => {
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
      className="fixed z-40 w-[980px] max-w-[96vw] select-none"
      style={{ left: panelPos.x, top: panelPos.y }}
      data-scope-view
    >
      {/* Crisp rounded dark-glass shell with zero missing-corner chamfer clips */}
      <div className="relative flex flex-col rounded-[8px] border border-[#4D6E90]/90 bg-[#0B1726]/96 backdrop-blur-md shadow-[0_18px_48px_rgba(2,8,18,0.78)] p-2.5 overflow-hidden">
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
          <div className="space-y-2">
            <div className="flex flex-col md:flex-row h-[436px] max-h-[68vh] gap-2">
              <OscilloscopeChannelSidebar
                channels={resolvedChannels}
                cursorSample={cursorSample}
                livePreviewSample={livePreviewSample}
                onAddChannel={handleAddChannel}
                onToggleChannel={handleToggleChannel}
                onCycleChannelColor={handleCycleChannelColor}
                onRemoveChannel={handleRemoveChannel}
                onClearChannels={handleClearChannels}
              />
              <OscilloscopeCanvas
                visibleSamples={visibleSamples}
                activeChannels={activeChannels}
                timebaseSec={timebaseSec}
                autoScale={autoScale}
                normalize={normalize}
                cursorRatio={cursorRatio}
                cursorSample={cursorSample}
                onCursorRatioChange={setCursorRatio}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11.5px]">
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
                    onChange={setTimebaseSec}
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
                  onClick={() => setAutoScale((v) => !v)}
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
                  onClick={() => setNormalize((v) => !v)}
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
                  onClick={() => setDemoWave((v) => !v)}
                  data-scope-toggle-demo
                  className={`h-[26px] px-2.5 rounded-[5px] border cursor-pointer inline-flex items-center gap-1 transition-colors ${
                    demoWave
                      ? 'bg-[#164A36] border-[#36D97C]/60 text-[#A7F3C9]'
                      : 'bg-[#163046] border-[#294966] text-[#C5E9FF]'
                  }`}
                >
                  <Waves className="w-3 h-3" />
                  演示波形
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
          <Oscilloscope3dMarkerTab profileId={selectedProfileId} robotId={selectedRobotId} />
        )}
      </div>
    </div>
  );
}
