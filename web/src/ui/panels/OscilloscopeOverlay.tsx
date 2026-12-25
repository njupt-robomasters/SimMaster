import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Camera,
  Cpu,
  Download,
  GripHorizontal,
  MapPin,
  Pause,
  Play,
  Radio,
  Trash2,
  Waves,
  X,
} from 'lucide-react';
import { useAppStore } from '@/store';
import {
  ArenaChamferFrame,
  NativeSegmentedSelector,
  SM_THEME,
  TacticalToggleSwitch,
} from '@/ui/arena';

type ScopeTabId = 'waveform' | 'peripherals' | 'indicators';

interface SignalChannelDef {
  key: string;
  label: string;
  group: 'motors' | 'power' | 'referee' | 'pid';
  color: string;
  unit: string;
  defaultEnabled: boolean;
}

const BUILTIN_CHANNELS: SignalChannelDef[] = [
  { key: 'motor.wheel_l_rpm', label: '左轮转速', group: 'motors', color: '#38bdf8', unit: 'rpm', defaultEnabled: true },
  { key: 'motor.wheel_r_rpm', label: '右轮转速', group: 'motors', color: '#818cf8', unit: 'rpm', defaultEnabled: true },
  { key: 'motor.gimbal_yaw', label: '云台 Yaw', group: 'motors', color: '#22d3ee', unit: '°', defaultEnabled: true },
  { key: 'power.chassis_w', label: '底盘功率', group: 'power', color: '#f59e0b', unit: 'W', defaultEnabled: true },
  { key: 'power.supercap_pct', label: '超电余量', group: 'power', color: '#34d399', unit: '%', defaultEnabled: false },
  { key: 'referee.hp', label: '战车血量', group: 'referee', color: '#ef4444', unit: 'hp', defaultEnabled: false },
  { key: 'referee.heat', label: '枪口热量', group: 'referee', color: '#fb7185', unit: '', defaultEnabled: false },
  { key: 'sim.local_scale', label: '局部速率', group: 'pid', color: '#facc15', unit: '%', defaultEnabled: false },
];

const EXTRA_COLORS = ['#60a5fa', '#f472b6', '#4ade80', '#fbbf24', '#c084fc', '#fb923c'];

const DEFAULT_MOTOR_NODES = [
  { id: 'wheel_l', name: '左驱动轮 M3508', bus: 'CAN1 · 0x201', pos: [0.0, 0.21, 0.08] as const },
  { id: 'wheel_r', name: '右驱动轮 M3508', bus: 'CAN1 · 0x202', pos: [0.0, -0.21, 0.08] as const },
  { id: 'gimbal_yaw', name: '云台 Yaw GM6020', bus: 'CAN1 · 0x205', pos: [0.02, 0.0, 0.34] as const },
  { id: 'gimbal_pitch', name: '云台 Pitch GM6020', bus: 'CAN2 · 0x206', pos: [0.04, 0.0, 0.44] as const },
  { id: 'loader', name: '拨弹盘 M2006', bus: 'CAN2 · 0x207', pos: [-0.06, 0.0, 0.38] as const },
];

/**
 * Exact 1:1 3-Tab `ScopeView` matching native `ScopeView.axaml` (`11-native-scope.png`):
 * - Tab 0 (`实时波形`): multi-channel Canvas2D waveform + pause/zoom/normalize/CSV export
 * - Tab 1 (`外设与链路`): CAN / UART / IMU / Motor / USBIP / Industrial Camera / Lidar live table
 * - Tab 2 (`3D 位置指示`): Master & category toggles + live vector/motor coordinate focus table
 */
export interface OscilloscopeOverlayProps {
  isOpen?: boolean;
  onClose?: () => void;
}

export function OscilloscopeOverlay({
  isOpen: controlledOpen,
  onClose: controlledClose,
}: OscilloscopeOverlayProps) {
  const storeOpen = useAppStore((s) => s.openOverlays.oscilloscope);
  const isOpen = controlledOpen ?? storeOpen;
  const samples = useAppStore((s) => s.oscilloscopeSamples);
  const mcuBoards = useAppStore((s) => s.mcuBoards);
  const sensorsStatus = useAppStore((s) => s.sensorsStatus);
  const matchSnapshot = useAppStore((s) => s.matchSnapshot);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const controlSource = useAppStore((s) => s.controlSource);
  const pushSample = useAppStore((s) => s.pushOscilloscopeSample);
  const clearSamples = useAppStore((s) => s.clearOscilloscopeSamples);
  const closeOverlayStore = useAppStore((s) => s.closeOverlay);
  const closeOverlay = (id: 'oscilloscope') =>
    controlledClose ? controlledClose() : closeOverlayStore(id);
  const pushToast = useAppStore((s) => s.pushToast);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{ startX: number; startY: number; originX: number; originY: number } | null>(null);
  const demoTickRef = useRef(0);

  const [tab, setTab] = useState<ScopeTabId>('waveform');
  const [panelPos, setPanelPos] = useState({ x: 72, y: 74 });
  const [paused, setPaused] = useState(false);
  const [autoScale, setAutoScale] = useState(true);
  const [normalize, setNormalize] = useState(false);
  const [timebaseSec, setTimebaseSec] = useState<number>(10);
  const [demoWave, setDemoWave] = useState(false);
  const [cursorRatio, setCursorRatio] = useState<number | null>(null);
  const [frozenSamples, setFrozenSamples] = useState(samples);

  // Tab 2: 3D Indicators state
  const [indMaster, setIndMaster] = useState(true);
  const [indCamera, setIndCamera] = useState(true);
  const [indLidar, setIndLidar] = useState(true);
  const [indMotors, setIndMotors] = useState(true);
  const [focusedMotorId, setFocusedMotorId] = useState<string | null>(null);

  const [enabledKeys, setEnabledKeys] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    for (const ch of BUILTIN_CHANNELS) initial[ch.key] = ch.defaultEnabled;
    return initial;
  });

  const allChannels = useMemo<SignalChannelDef[]>(() => {
    const map = new Map<string, SignalChannelDef>();
    for (const ch of BUILTIN_CHANNELS) map.set(ch.key, ch);
    let extraIdx = 0;
    for (const s of samples.slice(-20)) {
      for (const k of Object.keys(s.values)) {
        if (!map.has(k)) {
          const group: SignalChannelDef['group'] = k.startsWith('power.')
            ? 'power'
            : k.startsWith('ref')
              ? 'referee'
              : k.startsWith('pid.') || k.startsWith('sim.')
                ? 'pid'
                : 'motors';
          map.set(k, {
            key: k,
            label: k,
            group,
            color: EXTRA_COLORS[extraIdx % EXTRA_COLORS.length],
            unit: '',
            defaultEnabled: true,
          });
          extraIdx += 1;
        }
      }
    }
    return Array.from(map.values());
  }, [samples]);

  // Ensure Pause Rail never stays open above Oscilloscope when opened from any entry
  useEffect(() => {
    if (isOpen && useAppStore.getState().openOverlays.settings) {
      useAppStore.getState().closeOverlay('settings');
    }
  }, [isOpen]);

  useEffect(() => {
    if (!paused) setFrozenSamples(samples);
  }, [paused, samples]);

  useEffect(() => {
    if (!isOpen || !demoWave || paused) return;
    const timer = window.setInterval(() => {
      demoTickRef.current += 0.05;
      const tm = demoTickRef.current;
      pushSample({
        timestampS: tm,
        values: {
          'motor.wheel_l_rpm': 220 * Math.sin(tm * 1.4) + 28 * Math.sin(tm * 6.0),
          'motor.wheel_r_rpm': 210 * Math.sin(tm * 1.4 + 0.35),
          'motor.gimbal_yaw': 45 * Math.cos(tm * 1.2),
          'power.chassis_w': 55 + 22 * Math.sin(tm * 0.9),
          'power.supercap_pct': 70 + 16 * Math.cos(tm * 0.5),
          'referee.hp': 200,
          'referee.heat': Math.max(0, 80 + 55 * Math.sin(tm * 0.7)),
          'sim.local_scale': 100,
        },
      });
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

  const displaySamples = paused ? frozenSamples : samples;
  const activeChannels = allChannels.filter((c) => enabledKeys[c.key]);

  const visibleSamples = useMemo(() => {
    if (displaySamples.length === 0) return [];
    const latestT = displaySamples[displaySamples.length - 1].timestampS;
    const minT = latestT - timebaseSec;
    return displaySamples.filter((s) => s.timestampS >= minT);
  }, [displaySamples, timebaseSec]);

  useEffect(() => {
    if (!isOpen || tab !== 'waveform') return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(200, Math.floor(rect.width));
    const height = Math.max(160, Math.floor(rect.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#06101B';
    ctx.fillRect(0, 0, width, height);

    const padLeft = 44;
    const padRight = 12;
    const padTop = 14;
    const padBottom = 22;
    const plotW = Math.max(40, width - padLeft - padRight);
    const plotH = Math.max(40, height - padTop - padBottom);

    ctx.strokeStyle = 'rgba(130, 165, 200, 0.14)';
    ctx.lineWidth = 1;
    for (let i = 0; i <= 5; i += 1) {
      const y = padTop + (plotH * i) / 5;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(padLeft + plotW, y);
      ctx.stroke();
    }
    for (let i = 0; i <= 6; i += 1) {
      const x = padLeft + (plotW * i) / 6;
      ctx.beginPath();
      ctx.moveTo(x, padTop);
      ctx.lineTo(x, padTop + plotH);
      ctx.stroke();
    }

    if (visibleSamples.length < 2 || activeChannels.length === 0) {
      ctx.fillStyle = '#A5C7D9';
      ctx.font = '12px Inter, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('暂无波形采样 · 进入赛场或开启「演示波形」', padLeft + plotW / 2, padTop + plotH / 2);
      return;
    }

    const latestT = visibleSamples[visibleSamples.length - 1].timestampS;
    const startT = latestT - timebaseSec;

    let globalMin = -100;
    let globalMax = 100;
    if (autoScale && !normalize) {
      globalMin = Infinity;
      globalMax = -Infinity;
      for (const s of visibleSamples) {
        for (const ch of activeChannels) {
          const v = s.values[ch.key];
          if (typeof v === 'number' && Number.isFinite(v)) {
            if (v < globalMin) globalMin = v;
            if (v > globalMax) globalMax = v;
          }
        }
      }
      if (!Number.isFinite(globalMin) || !Number.isFinite(globalMax)) {
        globalMin = -1;
        globalMax = 1;
      } else if (Math.abs(globalMax - globalMin) < 1e-4) {
        globalMin -= 1;
        globalMax += 1;
      } else {
        const m = (globalMax - globalMin) * 0.12;
        globalMin -= m;
        globalMax += m;
      }
    } else if (normalize) {
      globalMin = 0;
      globalMax = 1;
    }

    const spanY = Math.max(1e-6, globalMax - globalMin);

    ctx.fillStyle = '#8FA8C6';
    ctx.font = '10px monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 5; i += 1) {
      const val = globalMax - (spanY * i) / 5;
      const y = padTop + (plotH * i) / 5;
      ctx.fillText(normalize ? `${Math.round(val * 100)}%` : Math.abs(val) >= 10 ? val.toFixed(0) : val.toFixed(2), padLeft - 6, y);
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let i = 0; i <= 6; i += 1) {
      const tVal = startT + (timebaseSec * i) / 6;
      const x = padLeft + (plotW * i) / 6;
      ctx.fillText(`${tVal.toFixed(1)}s`, x, padTop + plotH + 6);
    }

    ctx.save();
    ctx.beginPath();
    ctx.rect(padLeft, padTop, plotW, plotH);
    ctx.clip();

    for (const ch of activeChannels) {
      let chMin = globalMin;
      let chSpan = spanY;
      if (normalize) {
        let mn = Infinity;
        let mx = -Infinity;
        for (const s of visibleSamples) {
          const v = s.values[ch.key];
          if (typeof v === 'number' && Number.isFinite(v)) {
            if (v < mn) mn = v;
            if (v > mx) mx = v;
          }
        }
        chMin = Number.isFinite(mn) ? mn : 0;
        chSpan = Number.isFinite(mx) && mx > mn ? mx - mn : 1;
      }

      ctx.strokeStyle = ch.color;
      ctx.lineWidth = 1.75;
      ctx.beginPath();
      let started = false;
      for (const s of visibleSamples) {
        const v = s.values[ch.key];
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        const x = padLeft + ((s.timestampS - startT) / timebaseSec) * plotW;
        const normY = normalize ? (v - chMin) / chSpan : (v - globalMin) / spanY;
        const y = padTop + (1 - normY) * plotH;
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    }

    if (cursorRatio !== null) {
      const cx = padLeft + cursorRatio * plotW;
      ctx.strokeStyle = 'rgba(248, 250, 252, 0.45)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(cx, padTop);
      ctx.lineTo(cx, padTop + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.restore();
  }, [isOpen, tab, visibleSamples, activeChannels, timebaseSec, autoScale, normalize, cursorRatio]);

  if (!isOpen) return null;

  const handleExportCsv = () => {
    if (visibleSamples.length === 0) {
      pushToast('warning', '当前无采样数据可导出');
      return;
    }
    const keys = activeChannels.map((c) => c.key);
    const lines = [
      ['timestamp_s', ...keys].join(','),
      ...visibleSamples.map((s) =>
        [s.timestampS.toFixed(4), ...keys.map((k) => (s.values[k] ?? '').toString())].join(',')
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

  let cursorSample = visibleSamples[visibleSamples.length - 1] ?? null;
  if (cursorRatio !== null && visibleSamples.length > 0) {
    const latestT = visibleSamples[visibleSamples.length - 1].timestampS;
    const targetT = latestT - timebaseSec + cursorRatio * timebaseSec;
    let best = visibleSamples[0];
    let bestDiff = Math.abs(best.timestampS - targetT);
    for (const s of visibleSamples) {
      const d = Math.abs(s.timestampS - targetT);
      if (d < bestDiff) {
        best = s;
        bestDiff = d;
      }
    }
    cursorSample = best;
  }

  const latestTime = visibleSamples[visibleSamples.length - 1]?.timestampS ?? matchSnapshot?.elapsedSeconds ?? 0;

  return (
    <div
      className="fixed z-40 w-[900px] max-w-[96vw] select-none"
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
        {/* Row 0: Dedicated Title & Drag Bar */}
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
              <Activity className="w-4 h-4 text-[#38C8E8]" />
              <span className="text-[13px] font-semibold text-[#F1F6FC]">实时诊断与示波器</span>
            </div>
            <div className="flex items-center gap-2.5">
              <span className="px-2 py-0.5 rounded-[4px] bg-[#263D52] text-[10.8px] font-semibold text-[#7CE6FC]">
                {controlSource === 'mcu' ? '单片机仿真' : '键鼠直控'}
              </span>
              <span className="font-mono text-[11px] text-[#9FB6D1]">
                t = {latestTime.toFixed(2)}s
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={() => closeOverlay('oscilloscope')}
            className="w-6 h-6 rounded flex items-center justify-center text-[#ABC0D3] hover:bg-[#3E2635]/60 hover:text-[#FF9DAD] cursor-pointer"
            aria-label="关闭示波器"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Row 1: Unified 3-Tab Strip (实时波形 | 外设与链路 | 3D 位置指示) */}
        <div className="flex items-center gap-1.5 pb-2 mb-2 border-b border-[#21384F]">
          {(
            [
              ['waveform', '实时波形'],
              ['peripherals', '外设与链路'],
              ['indicators', '3D 位置指示'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`h-[26px] px-3 rounded-[4px] border text-[11.5px] cursor-pointer transition-colors ${
                tab === id
                  ? 'bg-[#1B4662] border-[#38C8E8] text-white font-semibold'
                  : 'bg-[#132536] border-[#2A435C] text-[#9BB6CE] hover:bg-[#1B354C] hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {/* TAB 0: 实时波形 */}
        {tab === 'waveform' && (
          <div className="space-y-2">
            <div className="flex flex-col md:flex-row h-[340px] gap-2">
              {/* Left Signal Selector */}
              <aside className="w-full md:w-[238px] shrink-0 rounded-[4px] bg-[#091625] border border-[#243C54] p-2 overflow-y-auto space-y-2">
                {(
                  [
                    ['motors', '电机与云台'],
                    ['power', '功率与超电'],
                    ['referee', '裁判系统'],
                    ['pid', '控制与时钟'],
                  ] as const
                ).map(([grp, label]) => {
                  const items = allChannels.filter((c) => c.group === grp);
                  if (items.length === 0) return null;
                  return (
                    <div key={grp} className="space-y-1">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-[#6D8AA8]">
                        {label}
                      </div>
                      {items.map((ch) => {
                        const checked = Boolean(enabledKeys[ch.key]);
                        const val = cursorSample?.values[ch.key];
                        return (
                          <label
                            key={ch.key}
                            className="flex items-center justify-between gap-1.5 px-1.5 py-0.5 rounded hover:bg-[#13263A] cursor-pointer text-[11px]"
                          >
                            <div className="flex items-center gap-1.5 min-w-0">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) =>
                                  setEnabledKeys((p) => ({ ...p, [ch.key]: e.target.checked }))
                                }
                                className="accent-[#32BBD3]"
                              />
                              <span
                                className="w-2 h-2 rounded-full shrink-0"
                                style={{ backgroundColor: ch.color }}
                              />
                              <span className="truncate text-[#DCE8F5]">{ch.label}</span>
                            </div>
                            <span className="font-mono text-[10px] text-[#7CE6FC] shrink-0">
                              {typeof val === 'number' ? val.toFixed(1) : '--'}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  );
                })}
              </aside>

              {/* Right Plot Canvas */}
              <div className="flex-1 min-w-0 flex flex-col rounded-[4px] border border-[#243C54] overflow-hidden bg-[#06101B]">
                <canvas
                  ref={canvasRef}
                  className="flex-1 w-full h-full cursor-crosshair"
                  onMouseMove={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    const x = e.clientX - rect.left - 44;
                    const plotW = Math.max(1, rect.width - 56);
                    setCursorRatio(Math.max(0, Math.min(1, x / plotW)));
                  }}
                  onMouseLeave={() => setCursorRatio(null)}
                />
                {cursorSample && (
                  <div className="px-2.5 py-1 bg-[#091625] border-t border-[#1F354D] flex flex-wrap items-center gap-3 font-mono text-[10px] text-[#C5D8EC]">
                    <span className="text-[#7A94B0]">游标 {cursorSample.timestampS.toFixed(2)}s</span>
                    {activeChannels.map((ch) => (
                      <span key={ch.key} className="inline-flex items-center gap-1">
                        <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: ch.color }} />
                        <span>{ch.label}:</span>
                        <strong className="text-white">
                          {typeof cursorSample.values[ch.key] === 'number'
                            ? cursorSample.values[ch.key].toFixed(2)
                            : '--'}
                          {ch.unit}
                        </strong>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Bottom Controls */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11.5px]">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[#B4C6DA]">时间窗</span>
                <div className="w-[172px]">
                  <NativeSegmentedSelector<number>
                    height={26}
                    value={timebaseSec}
                    options={[
                      { value: 2, label: '2s' },
                      { value: 5, label: '5s' },
                      { value: 10, label: '10s' },
                      { value: 20, label: '20s' },
                    ]}
                    onChange={setTimebaseSec}
                  />
                </div>
                <button
                  type="button"
                  onClick={() => setPaused((v) => !v)}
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
                  className={`h-[26px] px-2.5 rounded-[4px] cursor-pointer ${
                    autoScale ? 'bg-[#1D4E6B] text-white' : 'bg-[#1B344A] text-[#C5E9FF]'
                  }`}
                >
                  自适应 Y 轴
                </button>
                <button
                  type="button"
                  onClick={() => setNormalize((v) => !v)}
                  className={`h-[26px] px-2.5 rounded-[4px] cursor-pointer ${
                    normalize ? 'bg-[#1D4E6B] text-white' : 'bg-[#1B344A] text-[#C5E9FF]'
                  }`}
                >
                  归一化
                </button>
                <button
                  type="button"
                  onClick={() => setDemoWave((v) => !v)}
                  className={`h-[26px] px-2.5 rounded-[4px] cursor-pointer inline-flex items-center gap-1 ${
                    demoWave ? 'bg-[#1A4D38] text-[#A7F3C9]' : 'bg-[#1B344A] text-[#C5E9FF]'
                  }`}
                >
                  <Waves className="w-3 h-3" />
                  演示波形
                </button>
                <button
                  type="button"
                  onClick={handleExportCsv}
                  className="h-[26px] px-2.5 rounded-[4px] bg-[#14374E] border border-[#38C8E8]/60 text-[#7CE6FC] hover:brightness-115 cursor-pointer inline-flex items-center gap-1"
                >
                  <Download className="w-3 h-3" />
                  导出 CSV
                </button>
              </div>
            </div>
          </div>
        )}

        {/* TAB 1: 外设与链路 (CAN / UART / IMU / Motor / USBIP / Industrial Camera) */}
        {tab === 'peripherals' && (
          <div className="space-y-3 h-[376px] overflow-y-auto pr-1 text-[11.5px]">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
              {/* Industrial Camera Card */}
              <div className="p-3 rounded-[5px] bg-[#0A1726] border border-[#253E59] space-y-2">
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-[#EEF5FD]">
                    <Camera className="w-3.5 h-3.5 text-[#7CE6FC]" />
                    工业相机 (USB/IP)
                  </span>
                  <span
                    className={`font-semibold ${
                      sensorsStatus.enabled ? 'text-[#36D97C]' : 'text-[#8FA8C6]'
                    }`}
                  >
                    {sensorsStatus.enabled ? '运行中' : '未启用'}
                  </span>
                </div>
                <div className="h-px bg-[#1D334A]" />
                <div className="space-y-1 text-[#97B0C9]">
                  <div className="flex justify-between">
                    <span>协议</span>
                    <span className="font-mono text-[#DCE8F5]">{sensorsStatus.cameraMode}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>分辨率</span>
                    <span className="font-mono text-[#DCE8F5]">
                      {sensorsStatus.cameraWidth}×{sensorsStatus.cameraHeight}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>实时帧率 / 码率</span>
                    <span className="font-mono text-[#7CE6FC]">
                      {sensorsStatus.cameraFps} FPS · {sensorsStatus.cameraBandwidthMbps.toFixed(1)} Mbps
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>USB/IP 端口</span>
                    <span className="font-mono text-[#DCE8F5]">
                      :{sensorsStatus.usbipPort} ({sensorsStatus.usbipListening ? '监听' : '空闲'})
                    </span>
                  </div>
                </div>
              </div>

              {/* Serial & CAN Card */}
              <div className="p-3 rounded-[5px] bg-[#0A1726] border border-[#253E59] space-y-2">
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-[#EEF5FD]">
                    <Cpu className="w-3.5 h-3.5 text-[#36D97C]" />
                    CAN / UART 链路
                  </span>
                  <span className="font-mono text-[#7CE6FC]">{mcuBoards.length} 板</span>
                </div>
                <div className="h-px bg-[#1D334A]" />
                <div className="space-y-1 text-[#97B0C9]">
                  <div className="flex justify-between">
                    <span>CDC 虚拟串口</span>
                    <span className="font-mono text-[#DCE8F5]">
                      {sensorsStatus.cdcSerialAttached ? '/dev/ttyACM0' : '未挂载'}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>IMU 采样频率</span>
                    <span className="font-mono text-[#36D97C]">1000 Hz</span>
                  </div>
                  <div className="flex justify-between">
                    <span>电机闭环帧率</span>
                    <span className="font-mono text-[#7CE6FC]">500 Hz</span>
                  </div>
                  <div className="flex justify-between">
                    <span>WSL2 发行版</span>
                    <span className="font-mono text-[#DCE8F5]">
                      {sensorsStatus.selectedWslDistro || 'Ubuntu'}
                    </span>
                  </div>
                </div>
              </div>

              {/* MID-360 Lidar Card */}
              <div className="p-3 rounded-[5px] bg-[#0A1726] border border-[#253E59] space-y-2">
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-[#EEF5FD]">
                    <Radio className="w-3.5 h-3.5 text-[#F4C461]" />
                    MID-360 激光雷达
                  </span>
                  <span
                    className={`font-semibold ${
                      sensorsStatus.mid360UdpEnabled ? 'text-[#36D97C]' : 'text-[#8FA8C6]'
                    }`}
                  >
                    {sensorsStatus.mid360UdpEnabled ? '推流中' : '关闭'}
                  </span>
                </div>
                <div className="h-px bg-[#1D334A]" />
                <div className="space-y-1 text-[#97B0C9]">
                  <div className="flex justify-between">
                    <span>目标路由</span>
                    <span className="font-mono text-[#7CE6FC]">
                      {sensorsStatus.mid360TargetHost}:{sensorsStatus.mid360TargetPort}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>点云速率</span>
                    <span className="font-mono text-[#DCE8F5]">
                      {(sensorsStatus.mid360PointsPerSec / 1000).toFixed(1)} k pts/s
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {/* Live Bus & Board Telemetry Table */}
            <div className="rounded-[5px] bg-[#0A1726] border border-[#253E59] overflow-hidden">
              <div className="px-3 py-1.5 bg-[#112336] border-b border-[#253E59] font-semibold text-[#EEF5FD]">
                电控主控与总线实时流量表
              </div>
              <table className="w-full text-left font-mono text-[11px]">
                <thead className="text-[#8AA3BE] border-b border-[#1D334A]">
                  <tr>
                    <th className="px-3 py-1.5">节点</th>
                    <th className="px-3 py-1.5">角色</th>
                    <th className="px-3 py-1.5">速率</th>
                    <th className="px-3 py-1.5">CAN TX/RX</th>
                    <th className="px-3 py-1.5">UART TX/RX</th>
                    <th className="px-3 py-1.5">状态</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#182B40] text-[#DCE8F5]">
                  {mcuBoards.length > 0 ? (
                    mcuBoards.map((b) => (
                      <tr key={b.boardId}>
                        <td className="px-3 py-1.5">{b.boardName}</td>
                        <td className="px-3 py-1.5 text-[#7CE6FC]">{b.role}</td>
                        <td className="px-3 py-1.5">{b.simSpeedRatio.toFixed(2)}×</td>
                        <td className="px-3 py-1.5">
                          {b.canTxRateHz}/{b.canRxRateHz} Hz
                        </td>
                        <td className="px-3 py-1.5">
                          {b.uartTxBytes}/{b.uartRxBytes} B
                        </td>
                        <td className="px-3 py-1.5 text-[#36D97C]">
                          {b.running ? '在线' : '停止'}
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td className="px-3 py-2 text-[#8FA8C6]" colSpan={6}>
                        当前为键鼠直控模式；已启用内部 500 Hz 物理与裁判总线（IMU / Motor 虚拟链路正常）
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* TAB 2: 3D 位置指示 */}
        {tab === 'indicators' && (
          <div className="grid grid-cols-1 md:grid-cols-[290px_1fr] gap-2.5 h-[376px]">
            {/* Left: Master & Category Toggles */}
            <div className="p-3 rounded-[5px] bg-[#0A1726] border border-[#253E59] space-y-2">
              <TacticalToggleSwitch
                title="3D 位置指示总开关"
                compact
                showDivider
                checked={indMaster}
                onChange={setIndMaster}
              />
              <div className="flex items-center gap-2">
                <span className="w-[5px] h-[16px] rounded-[2px] bg-[#00E5FF]" />
                <div className="flex-1">
                  <TacticalToggleSwitch
                    title="工业相机视锥体"
                    compact
                    disabled={!indMaster}
                    checked={indCamera}
                    onChange={setIndCamera}
                  />
                </div>
              </div>
              <div className="flex items-center gap-2">
                <span className="w-[5px] h-[16px] rounded-[2px] bg-[#FFB74D]" />
                <div className="flex-1">
                  <TacticalToggleSwitch
                    title="激光雷达安装坐标系"
                    compact
                    disabled={!indMaster}
                    checked={indLidar}
                    onChange={setIndLidar}
                  />
                </div>
              </div>
              <div className="flex items-center gap-2">
                <span className="w-[5px] h-[16px] rounded-[2px] bg-[#3CE896]" />
                <div className="flex-1">
                  <TacticalToggleSwitch
                    title="电机与关节矢量标注"
                    compact
                    disabled={!indMaster}
                    checked={indMotors}
                    onChange={setIndMotors}
                  />
                </div>
              </div>
              <div className="pt-2 border-t border-[#1D334A] text-[11px] text-[#9BB4CD] leading-relaxed">
                在右侧列表中点击单个电机或航点节点，可在 3D 视口中单独聚焦高亮其局部安装坐标系（右手 Z-up，单位米）。
              </div>
            </div>

            {/* Right: Motor & Waypoint Coordinate Table */}
            <div className="p-3 rounded-[5px] bg-[#0A1726] border border-[#253E59] flex flex-col min-h-0">
              <div className="flex items-center justify-between pb-2">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[#EEF5FD]">
                  <MapPin className="w-3.5 h-3.5 text-[#3CE896]" />
                  <span>电机与坐标系清单（目标战车 #{selectedRobotId}）</span>
                </div>
                <button
                  type="button"
                  onClick={() => setFocusedMotorId(null)}
                  className="px-2 py-0.5 rounded-[3px] bg-[#1B344A] text-[10.8px] text-[#C5E9FF] hover:brightness-115 cursor-pointer"
                >
                  显示全部
                </button>
              </div>
              <div className="flex-1 overflow-y-auto space-y-1.5 pr-1">
                {DEFAULT_MOTOR_NODES.map((m) => {
                  const focused = focusedMotorId === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setFocusedMotorId(focused ? null : m.id)}
                      className={`w-full px-2.5 py-2 rounded-[4px] border text-left flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                        focused
                          ? 'bg-[#1B4861] border-[#4AE3FF] text-white'
                          : 'bg-[#102133] border-[#243C54] text-[#DCE8F5] hover:bg-[#18324B]'
                      }`}
                    >
                      <div>
                        <div className="text-[11.5px] font-semibold">{m.name}</div>
                        <div className="font-mono text-[10px] text-[#7CE6FC]">{m.bus}</div>
                      </div>
                      <div className="font-mono text-[10.5px] text-[#B4C6DA]">
                        X {m.pos[0].toFixed(2)} · Y {m.pos[1].toFixed(2)} · Z {m.pos[2].toFixed(2)} m
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </ArenaChamferFrame>
    </div>
  );
}
