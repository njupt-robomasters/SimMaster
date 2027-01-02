import React, { useCallback, useEffect, useRef } from 'react';
import type { OscilloscopeSample } from '@/contracts';
import { useI18n } from '@/i18n';
import type { ResolvedScopeChannel } from '@/sim/diagnostics/oscilloscopeTypes';
import { formatScopeSignalLabel, formatSignalValue, resolveSampleSignalValue } from '@/sim/diagnostics/refereeSignalCatalog';

export interface OscilloscopeCanvasProps {
  visibleSamples: readonly OscilloscopeSample[];
  activeChannels: readonly ResolvedScopeChannel[];
  /** Total added channels (including hidden ones), used to tailor the empty-state guidance. */
  totalChannelCount?: number;
  timebaseSec: number;
  autoScale: boolean;
  normalize: boolean;
  cursorRatio: number | null;
  cursorSample: OscilloscopeSample | null;
  onCursorRatioChange: (ratio: number | null) => void;
}

interface CanvasMetrics {
  width: number;
  height: number;
  left: number;
}

function measureCanvas(canvas: HTMLCanvasElement): CanvasMetrics {
  const rect = canvas.getBoundingClientRect();
  return {
    width: Math.max(160, Math.floor(rect.width)),
    height: Math.max(160, Math.floor(rect.height)),
    left: rect.left,
  };
}

function drawScopeCanvas(
  canvas: HTMLCanvasElement,
  metrics: CanvasMetrics,
  visibleSamples: readonly OscilloscopeSample[],
  activeChannels: readonly ResolvedScopeChannel[],
  timebaseSec: number,
  autoScale: boolean,
  normalize: boolean,
  cursorRatio: number | null,
): void {
  const { width, height } = metrics;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const targetW = Math.floor(width * dpr);
  const targetH = Math.floor(height * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#06101B';
  ctx.fillRect(0, 0, width, height);

  const padLeft = 48;
  const padTop = 14;
  const plotW = Math.max(40, width - padLeft - 14);
  const plotH = Math.max(40, height - padTop - 24);

  // Subtle tactical background grid
  ctx.strokeStyle = 'rgba(130, 168, 206, 0.13)';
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

  // Do not draw bogus axes, ticks, or demo waves when there are no active channels or samples
  if (visibleSamples.length < 2 || activeChannels.length === 0) {
    return;
  }

  const latestT = visibleSamples[visibleSamples.length - 1].timestampS;
  const startT = latestT - timebaseSec;
  let globalMin = normalize ? 0 : -100;
  let globalMax = normalize ? 1 : 100;

  if (autoScale && !normalize) {
    globalMin = Infinity;
    globalMax = -Infinity;
    for (let i = 0; i < visibleSamples.length; i += 1) {
      const s = visibleSamples[i];
      for (let j = 0; j < activeChannels.length; j += 1) {
        const v = resolveSampleSignalValue(s, activeChannels[j].signal);
        if (v !== undefined) {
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
      const margin = (globalMax - globalMin) * 0.12;
      globalMin -= margin;
      globalMax += margin;
    }
  }

  const spanY = Math.max(1e-6, globalMax - globalMin);
  ctx.fillStyle = '#8FA8C6';
  ctx.font = '10px monospace';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  // Use the grid spacing, not the signal magnitude. Stationary yaw can span
  // less than 0.001 rad even though all readings are near 1 rad.
  const decimals = Math.min(6, Math.max(0, Math.ceil(-Math.log10(spanY / 5))));
  for (let i = 0; i <= 5; i += 1) {
    const val = globalMax - (spanY * i) / 5;
    const text = normalize
      ? `${Math.round(val * 100)}%`
      : val.toFixed(decimals);
    ctx.fillText(text, padLeft - 6, padTop + (plotH * i) / 5, padLeft - 8);
  }

  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (let i = 0; i <= 6; i += 1) {
    ctx.fillText(
      `${(startT + (timebaseSec * i) / 6).toFixed(1)}s`,
      padLeft + (plotW * i) / 6,
      padTop + plotH + 6,
    );
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(padLeft, padTop, plotW, plotH);
  ctx.clip();

  for (let cIdx = 0; cIdx < activeChannels.length; cIdx += 1) {
    const ch = activeChannels[cIdx];
    let chMin = globalMin;
    let chSpan = spanY;
    if (normalize) {
      let mn = Infinity;
      let mx = -Infinity;
      for (let i = 0; i < visibleSamples.length; i += 1) {
        const v = resolveSampleSignalValue(visibleSamples[i], ch.signal);
        if (v !== undefined) {
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
      }
      chMin = Number.isFinite(mn) ? mn : 0;
      chSpan = Number.isFinite(mx) && mx > mn ? mx - mn : 1;
    }

    const isDiscreteStep = ch.signal.categoryId === 'referee';
    ctx.strokeStyle = ch.color;
    ctx.lineWidth = 1.9;
    ctx.lineJoin = isDiscreteStep ? 'miter' : 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    let started = false;
    let lastX = 0;
    let lastY = 0;

    for (let i = 0; i < visibleSamples.length; i += 1) {
      const s = visibleSamples[i];
      const v = resolveSampleSignalValue(s, ch.signal);
      if (v === undefined) continue;
      const x = padLeft + ((s.timestampS - startT) / timebaseSec) * plotW;
      const ratio = normalize ? (v - chMin) / chSpan : (v - globalMin) / spanY;
      const y = padTop + (1 - ratio) * plotH;
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        if (isDiscreteStep && y !== lastY) {
          // Zero-order hold (step-after staircase) for discrete referee downlink packets
          ctx.lineTo(x, lastY);
        }
        ctx.lineTo(x, y);
      }
      lastX = x;
      lastY = y;
    }

    if (started) {
      ctx.stroke();
      ctx.fillStyle = ch.color;
      ctx.beginPath();
      ctx.arc(lastX, lastY, 2.6, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  if (cursorRatio !== null) {
    const cx = padLeft + cursorRatio * plotW;
    ctx.strokeStyle = 'rgba(0, 212, 255, 0.58)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(cx, padTop);
    ctx.lineTo(cx, padTop + plotH);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.restore();
}

export const OscilloscopeCanvas = React.memo(function OscilloscopeCanvas({
  visibleSamples,
  activeChannels,
  totalChannelCount,
  timebaseSec,
  autoScale,
  normalize,
  cursorRatio,
  cursorSample,
  onCursorRatioChange,
}: OscilloscopeCanvasProps) {
  const { t, language } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const metricsRef = useRef<CanvasMetrics | null>(null);
  const drawParamsRef = useRef({
    visibleSamples,
    activeChannels,
    timebaseSec,
    autoScale,
    normalize,
    cursorRatio,
  });
  drawParamsRef.current = {
    visibleSamples,
    activeChannels,
    timebaseSec,
    autoScale,
    normalize,
    cursorRatio,
  };
  const cursorRafRef = useRef<number | null>(null);
  const pendingClientXRef = useRef<number | null>(null);

  const totalChannels = totalChannelCount ?? activeChannels.length;
  const hasPlottableWaveform = activeChannels.length > 0 && visibleSamples.length >= 2;
  const emptyPrompt =
    totalChannels === 0
      ? t('web.scope.emptyNoSignals')
      : activeChannels.length === 0
        ? t('web.scope.emptyNoVisible')
        : visibleSamples.length < 2
          ? t('web.scope.emptyNoSamples')
          : null;

  const paintNow = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!metricsRef.current) {
      metricsRef.current = measureCanvas(canvas);
    }
    const p = drawParamsRef.current;
    drawScopeCanvas(
      canvas,
      metricsRef.current,
      p.visibleSamples,
      p.activeChannels,
      p.timebaseSec,
      p.autoScale,
      p.normalize,
      p.cursorRatio,
    );
  }, []);

  // Single persistent ResizeObserver across the entire component lifetime (zero per-sample RO teardown or reflow).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    metricsRef.current = measureCanvas(canvas);
    paintNow();

    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry?.contentRect) {
        const nextW = Math.max(160, Math.floor(entry.contentRect.width));
        const nextH = Math.max(160, Math.floor(entry.contentRect.height));
        const prev = metricsRef.current;
        if (prev && prev.width === nextW && prev.height === nextH) return;
        metricsRef.current = { width: nextW, height: nextH, left: canvas.getBoundingClientRect().left };
      } else {
        metricsRef.current = measureCanvas(canvas);
      }
      paintNow();
    });
    ro.observe(canvas);
    return () => {
      ro.disconnect();
      if (cursorRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(cursorRafRef.current);
        cursorRafRef.current = null;
      }
    };
  }, [paintNow]);

  // Redraw whenever waveform/display props change using cached dimensions (0 getBoundingClientRect calls).
  useEffect(() => {
    paintNow();
  }, [visibleSamples, activeChannels, timebaseSec, autoScale, normalize, cursorRatio, paintNow]);

  const handleMouseMove = useCallback((e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!hasPlottableWaveform) return;
    pendingClientXRef.current = e.clientX;
    if (cursorRafRef.current !== null) return;
    const flush = () => {
      cursorRafRef.current = null;
      const clientX = pendingClientXRef.current;
      const canvas = canvasRef.current;
      if (clientX === null || !canvas) return;
      const rect = canvas.getBoundingClientRect();
      metricsRef.current = {
        width: Math.max(160, Math.floor(rect.width)),
        height: Math.max(160, Math.floor(rect.height)),
        left: rect.left,
      };
      const ratio = (clientX - rect.left - 48) / Math.max(1, rect.width - 62);
      onCursorRatioChange(Math.max(0, Math.min(1, ratio)));
    };
    if (typeof requestAnimationFrame === 'function') {
      cursorRafRef.current = requestAnimationFrame(flush);
    } else {
      flush();
    }
  }, [hasPlottableWaveform, onCursorRatioChange]);

  const handleMouseLeave = useCallback(() => {
    pendingClientXRef.current = null;
    if (cursorRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(cursorRafRef.current);
      cursorRafRef.current = null;
    }
    onCursorRatioChange(null);
  }, [onCursorRatioChange]);

  return (
    <div
      className="flex-1 min-w-0 md:min-w-[240px] flex flex-col rounded-[6px] border border-[#233C55] overflow-hidden bg-[#06101B]"
      data-scope-plot-panel
      data-active-channels={activeChannels.map((c) => c.signal.fieldName).join(',')}
    >
      <div className="relative flex-1 min-h-0">
        <canvas
          ref={canvasRef}
          data-scope-canvas
          className={`block w-full h-full ${hasPlottableWaveform ? 'cursor-crosshair' : 'cursor-default'}`}
          onMouseMove={handleMouseMove}
          onMouseLeave={handleMouseLeave}
        />
        {emptyPrompt && (
          <div
            className="pointer-events-none absolute inset-0 flex items-center justify-center px-5 text-center select-none"
            data-scope-empty-prompt
          >
            <div className="px-3.5 py-2 rounded-[6px] bg-[#081523]/88 border border-[#233C55]/85 text-[12px] text-[#9BC2DA] leading-relaxed shadow-[0_4px_16px_rgba(0,0,0,0.35)]">
              {emptyPrompt}
            </div>
          </div>
        )}
      </div>
      {cursorSample && activeChannels.length > 0 && (
        <div
          className="px-2.5 py-1.5 bg-[#091625] border-t border-[#1D354D] flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10.2px] text-[#C5D8EC]"
          data-scope-cursor-bar
        >
          <span className="text-[#7A94B0] sm-tabular">
            {t('web.scope.cursorAt', cursorSample.timestampS.toFixed(2))}
          </span>
          {activeChannels.map((ch) => {
            const val = resolveSampleSignalValue(cursorSample, ch.signal);
            return (
              <span
                key={ch.signalId}
                data-cursor-channel={ch.signal.fieldName}
                className="inline-flex items-center gap-1"
              >
                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: ch.color }} />
                <span className="text-[#9EC4DF]">{formatScopeSignalLabel(ch.signal, language)}</span>
                <strong className="text-white sm-tabular">
                  {formatSignalValue(val, ch.signal, language)}
                </strong>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
});
