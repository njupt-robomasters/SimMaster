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
import { ArenaChamferFrame, NativeSegmentedSelector, SM_THEME } from '@/ui/arena';
import { Oscilloscope3dMarkerTab } from './oscilloscope/Oscilloscope3dMarkerTab';
import { OscilloscopeCanvas } from './oscilloscope/OscilloscopeCanvas';
import { OscilloscopeChannelSidebar } from './oscilloscope/OscilloscopeChannelSidebar';
import type {
  ResolvedScopeChannel,
  ScopeTabId,
  SelectedScopeChannel,
} from './oscilloscope/oscilloscopeTypes';
import {
  buildDemoRefereeSample,
  DEFAULT_SCOPE_SIGNAL_IDS,
  deriveLiveRefereeValues,
  getRefereeSignalById,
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
    if (sig) list.push({ signalId: sig.id, visible: true, color: sig.defaultColor });
  }
  return list;
}

/**
 * 2-Tab Professional Referee-Packet Oscilloscope & 3D Position Indicator:
 * - Tab 1 (`实时波形`): Cascading 2027 Referee/Motor signal adder + selected channel list + Canvas2D plotter
 * - Tab 2 (`3D 位置指示`): Manifest-driven component checklist synced to live 3D->2D arena overlay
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

  const closeOverlay = () => (controlledClose ? controlledClose() : closeOverlayStore('oscilloscope'));

  const dragRef = useRef<{ startX: number; startY: number; originX: number; originY: number } | null>(null);
  const demoTickRef = useRef(0);
  const lastMatchSeqRef = useRef<number | null>(null);

  const [tab, setTab] = useState<ScopeTabId>(defaultTab);
  const [panelPos, setPanelPos] = useState({ x: 64, y: 68 });
  const [paused, setPaused] = useState(false);
  const [autoScale, setAutoScale] = useState(true);
  const [normalize, setNormalize] = useState(false);
  const [timebaseSec, setTimebaseSec] = useState<number>(10);
  const [demoWave, setDemoWave] = useState(false);
  const [cursorRatio, setCursorRatio] = useState<number | null>(null);
  const [frozenSamples, setFrozenSamples] = useState<OscilloscopeSample[]>(samples);
  const [selectedChannels, setSelectedChannels] = useState<SelectedScopeChannel[]>(
    buildInitialSelectedChannels,
  );

  const handleAddChannel = (signalId: string) => {
    const sig = getRefereeSignalById(signalId);
    if (!sig) return;
    setSelectedChannels((prev) => {
      const existing = prev.find((c) => c.signalId === sig.id);
      if (existing) {
        if (existing.visible) {
          pushToast('info', `波形 ${sig.fieldName}（${sig.zhLabel}）已在列表中`);
          return prev;
        }
        return prev.map((c) => (c.signalId === sig.id ? { ...c, visible: true } : c));
      }
      return [...prev, { signalId: sig.id, visible: true, color: sig.defaultColor }];
    });
  };

  const handleToggleChannel = (signalId: string, visible: boolean) => {
    setSelectedChannels((prev) =>
      prev.map((c) => (c.signalId === signalId ? { ...c, visible } : c)),
    );
  };

  const handleRemoveChannel = (signalId: string) => {
    setSelectedChannels((prev) => prev.filter((c) => c.signalId !== signalId));
  };

  useEffect(() => {
    if (isOpen && useAppStore.getState().openOverlays.settings) {
      useAppStore.getState().closeOverlay('settings');
    }
  }, [isOpen]);

  useEffect(() => {
    if (!paused) setFrozenSamples(samples);
  }, [paused, samples]);

  useEffect(() => {
    if (!isOpen || paused || demoWave || !matchSnapshot) return;
    if (lastMatchSeqRef.current === matchSnapshot.sequence) return;
    lastMatchSeqRef.current = matchSnapshot.sequence;
    const latestRaw = samples[samples.length - 1]?.values;
    const tSec = matchSnapshot.elapsedSeconds;
    pushSample({
      timestampS: tSec,
      values: deriveLiveRefereeValues({
        matchSnapshot,
        selectedRobotId,
        perfStats,
        mcuBoards,
        controlSource,
        timeSec: tSec,
        rawSample: latestRaw,
      }),
    });
  }, [isOpen, paused, demoWave, matchSnapshot, selectedRobotId, perfStats, mcuBoards, controlSource, samples, pushSample]);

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
    const onUp = () => { dragRef.current = null; };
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

  const displaySamples = paused ? frozenSamples : samples;
  const visibleSamples = useMemo(() => {
    if (displaySamples.length === 0) return [];
    const minT = displaySamples[displaySamples.length - 1].timestampS - timebaseSec;
    return displaySamples.filter((s) => s.timestampS >= minT);
  }, [displaySamples, timebaseSec]);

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
      if (diff < bestDiff) { best = s; bestDiff = diff; }
    }
    cursorSample = best;
  }

  const latestTime =
    visibleSamples[visibleSamples.length - 1]?.timestampS ?? matchSnapshot?.elapsedSeconds ?? 0;

  return (
    <div
      className="fixed z-40 w-[940px] max-w-[96vw] select-none"
      style={{ left: panelPos.x, top: panelPos.y }}
      data-scope-view
    >
      <ArenaChamferFrame
        cutSize={10}
        accentEdge="top"
        accentColor={SM_THEME.blue}
        showBrackets
        surfaceColor="rgba(13, 27, 42, 0.98)"
        borderColor="#577697"
        className="flex flex-col p-2.5"
      >
        <div className="flex items-center justify-between gap-2 pb-1.5">
          <div
            className="flex-1 flex items-center justify-between gap-3 cursor-move pr-2"
            onPointerDown={(e) => {
              dragRef.current = { startX: e.clientX, startY: e.clientY, originX: panelPos.x, originY: panelPos.y };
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
                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[3px] border text-[11px] font-medium ${
                  paused
                    ? 'bg-[#2B241A]/85 border-[#F4A261]/45 text-[#F6C88F]'
                    : 'bg-[#0F2C23]/85 border-[#36D97C]/45 text-[#7CF0A8]'
                }`}
              >
                <span className={`w-2 h-2 rounded-full ${paused ? 'bg-[#F4A261]' : 'bg-[#36D97C] animate-pulse'}`} />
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
            className="w-6 h-6 rounded flex items-center justify-center text-[#ABC0D3] hover:bg-[#3E2635]/60 hover:text-[#FF9DAD] cursor-pointer"
            aria-label="关闭示波器"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-1.5 pb-2 mb-2 border-b border-[#21384F]">
          {([['waveform', '实时波形'], ['indicators', '3D 位置指示']] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              data-scope-tab={id}
              onClick={() => setTab(id)}
              className={`h-[26px] px-3 rounded-[4px] border text-[11.5px] cursor-pointer transition-colors ${
                tab === id
                  ? 'bg-[#1B4662] border-[#00D4FF] text-white font-semibold'
                  : 'bg-[#132536] border-[#2A435C] text-[#9BB6CE] hover:bg-[#1B354C] hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {tab === 'waveform' && (
          <div className="space-y-2">
            <div className="flex flex-col md:flex-row h-[356px] gap-2">
              <OscilloscopeChannelSidebar
                channels={resolvedChannels}
                cursorSample={cursorSample}
                onAddChannel={handleAddChannel}
                onToggleChannel={handleToggleChannel}
                onRemoveChannel={handleRemoveChannel}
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
                <div className="w-[172px]">
                  <NativeSegmentedSelector<number>
                    height={26}
                    value={timebaseSec}
                    options={[{ value: 2, label: '2s' }, { value: 5, label: '5s' }, { value: 10, label: '10s' }, { value: 20, label: '20s' }]}
                    onChange={setTimebaseSec}
                  />
                </div>
                <button
                  type="button"
                  onClick={() => setPaused((v) => !v)}
                  data-scope-toggle-pause
                  className="h-[26px] px-2.5 rounded-[4px] bg-[#1B344A] text-[#C5E9FF] hover:brightness-115 cursor-pointer inline-flex items-center gap-1"
                >
                  {paused ? <Play className="w-3 h-3" /> : <Pause className="w-3 h-3" />}
                  {paused ? '继续' : '暂停'}
                </button>
                <button
                  type="button"
                  onClick={clearSamples}
                  className="h-[26px] px-2.5 rounded-[4px] bg-[#1B344A] text-[#C5E9FF] hover:brightness-115 cursor-pointer inline-flex items-center gap-1"
                >
                  <Trash2 className="w-3 h-3" />
                  清空
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setAutoScale((v) => !v)}
                  className={`h-[26px] px-2.5 rounded-[4px] cursor-pointer ${autoScale ? 'bg-[#1D4E6B] text-white' : 'bg-[#1B344A] text-[#C5E9FF]'}`}
                >
                  自适应 Y 轴
                </button>
                <button
                  type="button"
                  onClick={() => setNormalize((v) => !v)}
                  className={`h-[26px] px-2.5 rounded-[4px] cursor-pointer ${normalize ? 'bg-[#1D4E6B] text-white' : 'bg-[#1B344A] text-[#C5E9FF]'}`}
                >
                  归一化
                </button>
                <button
                  type="button"
                  onClick={() => setDemoWave((v) => !v)}
                  data-scope-toggle-demo
                  className={`h-[26px] px-2.5 rounded-[4px] cursor-pointer inline-flex items-center gap-1 ${demoWave ? 'bg-[#1A4D38] text-[#A7F3C9]' : 'bg-[#1B344A] text-[#C5E9FF]'}`}
                >
                  <Waves className="w-3 h-3" />
                  演示波形
                </button>
                <button
                  type="button"
                  onClick={handleExportCsv}
                  className="h-[26px] px-2.5 rounded-[4px] bg-[#14374E] border border-[#00D4FF]/60 text-[#7CE6FC] hover:brightness-115 cursor-pointer inline-flex items-center gap-1"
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
      </ArenaChamferFrame>
    </div>
  );
}
