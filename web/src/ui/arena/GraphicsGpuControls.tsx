import { isNativeAdapterId, type RenderStats } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { GRAPHICS_SECTION_TITLE_CLASS } from './quickGraphics/GraphicsSelectors';

function DeviceInfoBlock({ label, value, title, dataAttr }: {
  label: string;
  value: string;
  title?: string;
  dataAttr?: 'web';
}) {
  return (
    <div className="space-y-1" title={title} data-web-gpu-section={dataAttr === 'web' ? true : undefined}>
      <div className={GRAPHICS_SECTION_TITLE_CLASS}>{label}</div>
      <div className="min-h-[25px] flex items-center px-2 py-1 rounded-[4px] border border-[#2B3E57] bg-[#080D16]/85 text-[11px] text-[#DCE8F5] [overflow-wrap:anywhere]">
        {value}
      </div>
    </div>
  );
}

export function reportedGpuName(name?: string) {
  const trimmed = name?.trim();
  return trimmed && !/^(?:auto|detecting\.*|webgpu adapter|webgl2 gpu|unknown(?: gpu)?)$/i.test(trimmed) ? trimmed : '';
}

export function WebGpuControls({ stats }: { stats?: RenderStats }) {
  const { t } = useI18n();
  const gpuName = useAppStore((s) => s.renderStats.gpuName);
  const actual = reportedGpuName(stats ? stats.gpuName : gpuName);
  return <DeviceInfoBlock label={t('gpu.actual')} value={actual || t('gpu.unknown')} dataAttr="web" />;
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
    <div className="space-y-2" data-native-render-gpu-section>
      {(adapters.length > 0 || selected) && (
        <label className="block space-y-1">
          <span className={`block ${GRAPHICS_SECTION_TITLE_CLASS}`}>{t('gpu.native')}</span>
          <select
            aria-label={t('gpu.native')}
            value={selected ?? ''}
            onChange={(event) => patch({ selectedAdapterId: event.target.value || null })}
            className="h-[25px] w-full cursor-pointer rounded-[4px] border border-[#2B3E57] bg-[#080D16]/85 px-2 text-[11px] text-[#F1F6FC] focus:border-[#00D4FF] focus:outline-none"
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
        <DeviceInfoBlock
          label={t('gpu.actual')}
          title={status.activeAdapterId}
          value={actual && 'vendorId' in actual && actual.vendorId
            ? `${name} · ${pciId(actual.vendorId)}:${pciId(actual.deviceId)}` : name}
        />
      )}
      {status.adapterFallback && (
        <div role="status" className="text-[11px] text-[#FFD687]">{t('gpu.fallback')}</div>
      )}
    </div>
  );
}
