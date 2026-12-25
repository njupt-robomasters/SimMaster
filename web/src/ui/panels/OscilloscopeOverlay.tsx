import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  GripHorizontal,
  Pause,
  Play,
  Trash2,
  Waves,
  X,
} from 'lucide-react';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { ChamferPanel, SegmentedControl, TacticalButton } from '@/ui/common';

interface SignalChannelDef {
  key: string;
  label: string;
  group: 'motors' | 'power' | 'referee' | 'pid';
  color: string;
  unit: string;
  defaultEnabled: boolean;
}

const BUILTIN_CHANNELS: SignalChannelDef[] = [
  { key: 'motor.wheel_l_rpm', label: 'Wheel L RPM', group: 'motors', color: '#38bdf8', unit: 'rpm', defaultEnabled: true },
  { key: 'motor.wheel_r_rpm', label: 'Wheel R RPM', group: 'motors', color: '#818cf8', unit: 'rpm', defaultEnabled: true },
  { key: 'motor.yaw_torque', label: 'Yaw Torque', group: 'motors', color: '#22d3ee', unit: 'N·m', defaultEnabled: false },
  { key: 'motor.pitch_torque', label: 'Pitch Torque', group: 'motors', color: '#a78bfa', unit: 'N·m', defaultEnabled: false },
  { key: 'power.chassis_w', label: 'Chassis Power', group: 'power', color: '#f59e0b', unit: 'W', defaultEnabled: true },
  { key: 'power.cap_pct', label: 'SuperCap Energy', group: 'power', color: '#34d399', unit: '%', defaultEnabled: false },
  { key: 'ref.hp', label: 'Robot HP', group: 'referee', color: '#ef4444', unit: 'hp', defaultEnabled: false },
  { key: 'ref.heat', label: 'Shooter Heat', group: 'referee', color: '#fb7185', unit: '', defaultEnabled: false },
  { key: 'pid.yaw_err', label: 'PID Yaw Err', group: 'pid', color: '#facc15', unit: 'rad', defaultEnabled: false },
  { key: 'pid.pitch_err', label: 'PID Pitch Err', group: 'pid', color: '#2dd4bf', unit: 'rad', defaultEnabled: false },
];

const EXTRA_COLORS = ['#60a5fa', '#f472b6', '#4ade80', '#fbbf24', '#c084fc', '#fb923c'];

export function OscilloscopeOverlay() {
  const { t } = useI18n();
  const isOpen = useAppStore((s) => s.openOverlays.oscilloscope);
  const samples = useAppStore((s) => s.oscilloscopeSamples);
  const pushSample = useAppStore((s) => s.pushOscilloscopeSample);
  const clearSamples = useAppStore((s) => s.clearOscilloscopeSamples);
  const closeOverlay = useAppStore((s) => s.closeOverlay);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{ startX: number; startY: number; originX: number; originY: number } | null>(null);
  const demoTickRef = useRef(0);

  const [panelPos, setPanelPos] = useState({ x: 80, y: 80 });
  const [paused, setPaused] = useState(false);
  const [autoScale, setAutoScale] = useState(true);
  const [timebaseSec, setTimebaseSec] = useState<number>(10);
  const [demoWave, setDemoWave] = useState(false);
  const [cursorRatio, setCursorRatio] = useState<number | null>(null);
  const [frozenSamples, setFrozenSamples] = useState(samples);

  const [enabledKeys, setEnabledKeys] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    for (const ch of BUILTIN_CHANNELS) {
      initial[ch.key] = ch.defaultEnabled;
    }
    return initial;
  });

  // Discover dynamic keys emitted by MCU/sim samples
  const allChannels = useMemo<SignalChannelDef[]>(() => {
    const map = new Map<string, SignalChannelDef>();
    for (const ch of BUILTIN_CHANNELS) map.set(ch.key, ch);
    const tail = samples.slice(-20);
    let extraIdx = 0;
    for (const s of tail) {
      for (const k of Object.keys(s.values)) {
        if (!map.has(k)) {
          const group: SignalChannelDef['group'] = k.startsWith('power.')
            ? 'power'
            : k.startsWith('ref.')
              ? 'referee'
              : k.startsWith('pid.')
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

  // Freeze display snapshot while paused
  useEffect(() => {
    if (!paused) {
      setFrozenSamples(samples);
    }
  }, [paused, samples]);

  // Optional demo wave generator for testing without connected robot
  useEffect(() => {
    if (!isOpen || !demoWave || paused) return;
    const timer = window.setInterval(() => {
      demoTickRef.current += 0.05;
      const tm = demoTickRef.current;
      pushSample({
        timestampS: tm,
        values: {
          'motor.wheel_l_rpm': 220 * Math.sin(tm * 1.4) + 30 * Math.sin(tm * 6.5),
          'motor.wheel_r_rpm': 210 * Math.sin(tm * 1.4 + 0.35),
          'motor.yaw_torque': 1.2 * Math.cos(tm * 2.2),
          'motor.pitch_torque': 0.8 * Math.sin(tm * 3.1),
          'power.chassis_w': 55 + 22 * Math.sin(tm * 0.9) + 6 * Math.cos(tm * 4.5),
          'power.cap_pct': 68 + 18 * Math.cos(tm * 0.5),
          'ref.hp': 200,
          'ref.heat': Math.max(0, 80 + 60 * Math.sin(tm * 0.7)),
          'pid.yaw_err': 0.12 * Math.sin(tm * 5.0) * Math.exp(-((tm % 3) * 0.8)),
          'pid.pitch_err': 0.06 * Math.cos(tm * 4.2),
        },
      });
    }, 50);
    return () => window.clearInterval(timer);
  }, [isOpen, demoWave, paused, pushSample]);

  // Header dragging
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

  // Canvas2D crisp DPR-aware multi-channel waveform plot
  useEffect(() => {
    if (!isOpen) return;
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
    ctx.clearRect(0, 0, width, height);

    // Background
    ctx.fillStyle = '#050a12';
    ctx.fillRect(0, 0, width, height);

    const padLeft = 44;
    const padRight = 12;
    const padTop = 14;
    const padBottom = 22;
    const plotW = Math.max(40, width - padLeft - padRight);
    const plotH = Math.max(40, height - padTop - padBottom);

    // Grid
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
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
      ctx.fillStyle = 'rgba(148, 163, 184, 0.7)';
      ctx.font = '12px Inter, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(t('web.scope.noData'), padLeft + plotW / 2, padTop + plotH / 2);
      return;
    }

    const latestT = visibleSamples[visibleSamples.length - 1].timestampS;
    const startT = latestT - timebaseSec;

    let minY = -100;
    let maxY = 100;
    if (autoScale) {
      minY = Infinity;
      maxY = -Infinity;
      for (const s of visibleSamples) {
        for (const ch of activeChannels) {
          const v = s.values[ch.key];
          if (typeof v === 'number' && Number.isFinite(v)) {
            if (v < minY) minY = v;
            if (v > maxY) maxY = v;
          }
        }
      }
      if (!Number.isFinite(minY) || !Number.isFinite(maxY)) {
        minY = -1;
        maxY = 1;
      } else if (Math.abs(maxY - minY) < 1e-4) {
        minY -= 1;
        maxY += 1;
      } else {
        const margin = (maxY - minY) * 0.12;
        minY -= margin;
        maxY += margin;
      }
    }

    const spanY = Math.max(1e-6, maxY - minY);

    // Y axis ticks
    ctx.fillStyle = 'rgba(148, 163, 184, 0.8)';
    ctx.font = '10px monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 5; i += 1) {
      const val = maxY - (spanY * i) / 5;
      const y = padTop + (plotH * i) / 5;
      ctx.fillText(Math.abs(val) >= 10 ? val.toFixed(0) : val.toFixed(2), padLeft - 6, y);
    }

    // X axis ticks
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let i = 0; i <= 6; i += 1) {
      const tVal = startT + (timebaseSec * i) / 6;
      const x = padLeft + (plotW * i) / 6;
      ctx.fillText(`${tVal.toFixed(1)}s`, x, padTop + plotH + 6);
    }

    // Plot curves
    ctx.save();
    ctx.beginPath();
    ctx.rect(padLeft, padTop, plotW, plotH);
    ctx.clip();

    for (const ch of activeChannels) {
      ctx.strokeStyle = ch.color;
      ctx.lineWidth = 1.7;
      ctx.beginPath();
      let started = false;
      for (const s of visibleSamples) {
        const v = s.values[ch.key];
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        const x = padLeft + ((s.timestampS - startT) / timebaseSec) * plotW;
        const y = padTop + ((maxY - v) / spanY) * plotH;
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    }

    // Hover cursor crosshair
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
  }, [isOpen, visibleSamples, activeChannels, timebaseSec, autoScale, cursorRatio, t]);

  if (!isOpen) return null;

  // Compute cursor sample values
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

  const groups: Array<{ id: SignalChannelDef['group']; labelKey: string }> = [
    { id: 'motors', labelKey: 'web.scope.groupMotors' },
    { id: 'power', labelKey: 'web.scope.groupPower' },
    { id: 'referee', labelKey: 'web.scope.groupReferee' },
    { id: 'pid', labelKey: 'web.scope.groupPid' },
  ];

  return (
    <div
      className="fixed z-40 w-[860px] max-w-[96vw]"
      style={{ left: panelPos.x, top: panelPos.y }}
    >
      <ChamferPanel
        accent="sky"
        cutSize={12}
        header={
          <div
            className="flex items-center gap-2 cursor-grab active:cursor-grabbing select-none"
            onPointerDown={(e) => {
              dragRef.current = {
                startX: e.clientX,
                startY: e.clientY,
                originX: panelPos.x,
                originY: panelPos.y,
              };
            }}
          >
            <GripHorizontal className="w-4 h-4 text-slate-400" />
            <Activity className="w-4 h-4 text-sky-400" />
            <span>{t('web.scope.title')}</span>
          </div>
        }
        headerRight={
          <button
            type="button"
            onClick={() => closeOverlay('oscilloscope')}
            className="text-slate-400 hover:text-white cursor-pointer"
            aria-label={t('web.common.close')}
          >
            <X className="w-4 h-4" />
          </button>
        }
        bodyClassName="p-0 flex flex-col"
      >
        {/* Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 border-b border-slate-800 bg-slate-950/60">
          <div className="flex flex-wrap items-center gap-2">
            <TacticalButton
              variant={paused ? 'amber' : 'secondary'}
              size="xs"
              leftIcon={paused ? <Play className="w-3 h-3" /> : <Pause className="w-3 h-3" />}
              onClick={() => setPaused((v) => !v)}
            >
              {paused ? t('web.scope.resume') : t('web.scope.pause')}
            </TacticalButton>
            <TacticalButton
              variant={autoScale ? 'primary' : 'secondary'}
              size="xs"
              onClick={() => setAutoScale((v) => !v)}
            >
              {autoScale ? t('web.scope.autoScale') : t('web.scope.fixedScale')}
            </TacticalButton>
            <TacticalButton
              variant={demoWave ? 'success' : 'ghost'}
              size="xs"
              leftIcon={<Waves className="w-3 h-3" />}
              onClick={() => setDemoWave((v) => !v)}
            >
              {t('web.scope.demoWave')}
            </TacticalButton>
            <TacticalButton
              variant="ghost"
              size="xs"
              leftIcon={<Trash2 className="w-3 h-3" />}
              onClick={clearSamples}
            >
              {t('web.scope.clear')}
            </TacticalButton>
          </div>

          <div className="flex items-center gap-2 text-xs">
            <span className="text-slate-400">{t('web.scope.timebase')}</span>
            <SegmentedControl<number>
              size="xs"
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
        </div>

        {/* Main split: Signal Browser + Canvas2D Plot */}
        <div className="flex flex-col md:flex-row h-[360px]">
          {/* Signal Browser */}
          <aside className="w-full md:w-56 border-b md:border-b-0 md:border-r border-slate-800 bg-slate-950/45 overflow-y-auto p-3 space-y-3 shrink-0">
            <div className="text-[10px] font-semibold uppercase tracking-widest text-slate-400">
              {t('web.scope.signals')}
            </div>

            {groups.map((grp) => {
              const items = allChannels.filter((c) => c.group === grp.id);
              if (items.length === 0) return null;
              return (
                <div key={grp.id} className="space-y-1">
                  <div className="text-[10px] font-semibold text-slate-500 uppercase">
                    {t(grp.labelKey)}
                  </div>
                  {items.map((ch) => {
                    const checked = Boolean(enabledKeys[ch.key]);
                    const val = cursorSample?.values[ch.key];
                    return (
                      <label
                        key={ch.key}
                        className="flex items-center justify-between gap-2 text-[11px] py-0.5 cursor-pointer hover:bg-slate-800/40 rounded px-1"
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) =>
                              setEnabledKeys((prev) => ({ ...prev, [ch.key]: e.target.checked }))
                            }
                            className="accent-sky-400 shrink-0 cursor-pointer"
                          />
                          <span
                            className="w-2 h-2 rounded-full shrink-0"
                            style={{ backgroundColor: ch.color }}
                          />
                          <span className="truncate text-slate-200">{ch.label}</span>
                        </div>
                        <span className="font-mono text-[10px] text-slate-400 shrink-0">
                          {typeof val === 'number' ? val.toFixed(1) : '--'}
                        </span>
                      </label>
                    );
                  })}
                </div>
              );
            })}
          </aside>

          {/* Canvas2D Plotter */}
          <div className="flex-1 flex flex-col min-w-0">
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
              <div className="px-3 py-1.5 border-t border-slate-800 bg-slate-950/75 flex flex-wrap items-center gap-3 text-[10px] font-mono text-slate-300">
                <span className="text-slate-500">
                  {t('web.scope.cursorReadout')}: {cursorSample.timestampS.toFixed(2)}s
                </span>
                {activeChannels.map((ch) => {
                  const val = cursorSample.values[ch.key];
                  return (
                    <span key={ch.key} className="inline-flex items-center gap-1">
                      <span
                        className="w-1.5 h-1.5 rounded-full"
                        style={{ backgroundColor: ch.color }}
                      />
                      <span>{ch.label}:</span>
                      <strong className="text-white">
                        {typeof val === 'number' ? val.toFixed(2) : '--'}
                        {ch.unit ? ` ${ch.unit}` : ''}
                      </strong>
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </ChamferPanel>
    </div>
  );
}
