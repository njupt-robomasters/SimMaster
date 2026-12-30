import React from 'react';
import { isNativeAdapterId, type GpuPreference, type RenderStats } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { NativeSegmentedSelector } from './arenaTheme';

const powerLabels: Record<GpuPreference, string> = {
  auto: 'gpu.auto',
  'high-performance': 'gpu.high-performance',
  'low-power': 'gpu.low-power',
};
const powerHints = Object.keys(powerLabels) as GpuPreference[];
const buttonClass = 'shrink-0 cursor-pointer rounded-[3px] border border-[#227F9D] bg-[#0D4764]/65 px-2 py-1 text-[11px] font-semibold text-[#9EEBFF] hover:bg-[#126181] hover:text-white disabled:cursor-wait disabled:opacity-60';

export function GpuRestartNotice() {
  const { t } = useI18n();
  const pending = useAppStore((s) => s.pendingGpuRestart);
  const restart = useAppStore((s) => s.commands.restartDesktopForGpuChange);
  if (!pending || !restart) return null;
  return (
    <div data-gpu-restart-notice className="mt-2 flex shrink-0 items-center justify-between gap-2 rounded border border-[#304663] bg-[#102137] px-2 py-1.5 text-[11px] text-[#DCE8F5]">
      <span role="status">{t('gpu.saved')} · {t(powerLabels[pending.gpuPreference])}</span>
      <button type="button" disabled={pending.restarting} className={buttonClass} onClick={() => void restart()}>
        {t(pending.restarting ? 'gpu.restarting' : 'gpu.restart')}
      </button>
    </div>
  );
}

function DeviceRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start justify-between gap-3 text-[10.5px]">
      <dt className="shrink-0 text-[#95ABC6]">{label}</dt>
      <dd className="min-w-0 text-right text-[#DCE8F5] [overflow-wrap:anywhere]">{value}</dd>
    </div>
  );
}

export function reportedGpuName(name?: string) {
  const trimmed = name?.trim();
  return trimmed && !/^(?:auto|detecting\.*|webgpu adapter|webgl2 gpu|unknown(?: gpu)?)$/i.test(trimmed) ? trimmed : '';
}

export function WebGpuControls({ desktop, stats }: { desktop: boolean; stats?: RenderStats }) {
  const { t } = useI18n();
  const preference = useAppStore((s) => s.renderQuality.gpuPreference);
  const gpuName = useAppStore((s) => s.renderStats.gpuName);
  const gpuSource = useAppStore((s) => s.renderStats.gpuSource);
  const patch = useAppStore((s) => s.patchRenderQuality);
  const rebuild = useAppStore((s) => s.rebuildRenderContext);
  const restarting = useAppStore((s) => s.pendingGpuRestart?.restarting);
  const actual = reportedGpuName(stats ? stats.gpuName : gpuName);
  const source = stats ? stats.gpuSource : gpuSource;
  return (
    <div className="space-y-1.5 border-t border-[#1D3048] pt-1" data-web-gpu-section>
      <div className="text-[10.5px] text-[#95ABC6]">{t('gpu.preference')}</div>
      <NativeSegmentedSelector<GpuPreference>
        height={23}
        value={preference}
        options={powerHints.map((value) => ({ value, label: t(powerLabels[value]), disabled: restarting }))}
        onChange={(gpuPreference) => patch({ gpuPreference })}
      />
      <dl className="space-y-1">
        <DeviceRow label={t('gpu.actual')} value={actual || t('gpu.unknown')} />
        <DeviceRow label={t('gpu.source')} value={(actual && source) || t('gpu.unknown')} />
      </dl>
      {!desktop && (
        <button type="button" className={`${buttonClass} w-full`} data-gpu-rebuild onClick={rebuild}>
          {t('gpu.rebuild')}
        </button>
      )}
    </div>
  );
}

function pciId(value: number) {
  return value.toString(16).padStart(4, '0').toUpperCase();
}

export function NativeGpuControls() {
  const { t } = useI18n();
  const status = useAppStore((s) => s.renderStatus);
  const available = useAppStore((s) => s.availableGpus);
  const selected = useAppStore((s) => s.renderQuality.selectedAdapterId);
  const patch = useAppStore((s) => s.patchRenderQuality);
  const adapters = (status.adapterDetails?.length ? status.adapterDetails : available)
    .filter(({ id }) => isNativeAdapterId(id));
  const unavailable = selected && !adapters.some(({ id }) => id === selected);
  const actual = adapters.find(({ id }) => id === status.activeAdapterId);
  const name = reportedGpuName(status.activeGpu) || actual?.name;
  if (!adapters.length && !selected && !name) return null;

  return (
    <div className="space-y-1" data-native-render-gpu-section>
      {(adapters.length > 0 || selected) && (
        <label className="block space-y-1 text-[11px] text-[#B4C6DA]">
          <span>{t('gpu.native')}</span>
          <select
            aria-label={t('gpu.native')}
            value={selected ?? ''}
            onChange={(event) => patch({ selectedAdapterId: event.target.value || null })}
            className="h-[26px] w-full cursor-pointer rounded-[3px] border border-[#304663] bg-[#0E1624] px-2 text-[11px] text-[#F1F6FC] focus:border-[#00D4FF] focus:outline-none"
          >
            <option value="">{t('gpu.automaticAdapter')}</option>
            {unavailable && <option value={selected} disabled>{t('gpu.missing')}</option>}
            {adapters.map(({ id, name, hwRtCapable }) => {
              const sameName = adapters.some((other) => other.id !== id && other.name === name);
              const capability = hwRtCapable === undefined ? '' : ` (${t(hwRtCapable ? 'gpu.hardware' : 'gpu.raster')})`;
              return <option key={id} value={id} title={id}>{name}{sameName ? ` · ${id}` : ''}{capability}</option>;
            })}
          </select>
        </label>
      )}
      {name && (
        <dl title={status.activeAdapterId}>
          <DeviceRow
            label={t('gpu.actual')}
            value={actual && 'vendorId' in actual && actual.vendorId
              ? `${name} · ${pciId(actual.vendorId)}:${pciId(actual.deviceId)}` : name}
          />
        </dl>
      )}
      {status.adapterFallback && (
        <div role="status" className="text-[11px] text-[#FFD687]">{t('gpu.fallback')}</div>
      )}
    </div>
  );
}
