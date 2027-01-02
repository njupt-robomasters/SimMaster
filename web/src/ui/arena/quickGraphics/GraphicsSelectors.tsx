import { Fragment, useState, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { useI18n } from '@/i18n';
import { DesktopClientHoverTip } from '@/ui/common/DesktopClientHoverTip';
import type { SegmentedCapabilityOption } from '@/ui/settings/graphicsPresetUtils';
import { NativeSegmentedSelector, SM_THEME, type NativeSegmentedSelectorProps } from '../arenaTheme';

export function CapabilitySegmentedBar<T extends string>({
  value,
  options,
  onChange,
  accentColor = SM_THEME.blue,
  height = 28,
  onWakeup,
  onDownload,
}: {
  value: T;
  options: ReadonlyArray<SegmentedCapabilityOption<T>>;
  onChange: (next: T) => void;
  accentColor?: string;
  height?: number;
  onWakeup: () => void;
  onDownload: () => void;
}) {
  const activeIdx = options.findIndex((o) => o.value === value && !o.disabled);
  const innerHeight = Math.max(20, height - 4);
  return (
    <div
      role="tablist"
      className="flex w-full items-center p-[2px] rounded-[4px] border border-[#2B3E57] bg-[#080D16]/85"
      style={{ minHeight: height }}
    >
      {options.map((opt, idx) => {
        const active = opt.value === value && !opt.disabled;
        const loading = Boolean(opt.loading && !opt.disabled);
        const showDivider = idx > 0 && idx !== activeIdx && idx - 1 !== activeIdx;
        const btn = (
          <button
            type="button"
            role="tab"
            aria-selected={active}
            aria-busy={loading ? true : undefined}
            data-backend-starting={loading ? 'true' : undefined}
            aria-disabled={opt.disabled ? true : undefined}
            disabled={opt.disabled && !opt.requiresDesktopClient}
            title={opt.title}
            onClick={() => {
              if (!opt.disabled) onChange(opt.value);
            }}
            className={`relative w-full min-w-0 inline-flex items-center justify-center px-2 text-[11.5px] rounded-[3px] border font-semibold transition-colors whitespace-nowrap ${
              opt.disabled
                ? 'border-transparent opacity-45 cursor-not-allowed text-[#5E738E]'
                : active
                  ? 'cursor-pointer text-white'
                  : loading
                    ? 'cursor-wait text-[#9EEBFF] animate-pulse'
                    : 'cursor-pointer border-transparent text-[#8AA0BA] hover:text-[#DCE8F5] hover:bg-[#283952]/75'
            }`}
            style={{
              height: innerHeight,
              ...(active
                ? {
                    backgroundColor: `${accentColor}3D`,
                    borderColor: accentColor,
                    boxShadow: `inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 0 8px ${accentColor}26`,
                  }
                : loading
                  ? {
                      backgroundColor: `${accentColor}24`,
                      borderColor: `${accentColor}B3`,
                    }
                  : undefined),
            }}
          >
            {loading && (
              <Loader2 className="w-3 h-3 mr-1 shrink-0 animate-spin text-[#7CE6FC]" aria-hidden="true" />
            )}
            <span className="truncate">{opt.label}</span>
            {active && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-1.5 bottom-0 h-[2px] rounded-full"
                style={{ backgroundColor: accentColor }}
              />
            )}
          </button>
        );
        const item = (
          <div className="flex-1 min-w-0 flex">
            {opt.requiresDesktopClient && opt.disabled ? (
              <DesktopClientHoverTip
                disabled
                placement="left"
                onWakeup={onWakeup}
                onDownload={onDownload}
                className="w-full flex"
              >
                {btn}
              </DesktopClientHoverTip>
            ) : (
              btn
            )}
          </div>
        );
        return (
          <Fragment key={opt.value}>
            {idx > 0 && (
              <span
                aria-hidden="true"
                className={`w-[1px] h-[14px] shrink-0 transition-opacity ${
                  showDivider ? 'bg-[#22344B] opacity-100' : 'opacity-0'
                }`}
              />
            )}
            {item}
          </Fragment>
        );
      })}
    </div>
  );
}

interface PresetSelectorProps<T extends string> extends NativeSegmentedSelectorProps<T> {
  kind: 'quality' | 'imaging';
  defaultOpen?: boolean;
  children: ReactNode;
}

export const GRAPHICS_SECTION_TITLE_CLASS = 'text-[11px] font-semibold text-[#EEF4FC]';

export function PresetSelector<T extends string>({
  kind, defaultOpen = false, children, ...selector
}: PresetSelectorProps<T>) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const imaging = kind === 'imaging';
  const presetLabel = imaging ? t('web.graphics.imagingPreset') : t('web.graphics.qualityPreset');
  const detailsLabel = imaging ? t('web.graphics.imagingDetails') : t('web.graphics.qualityDetails');
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <span className={GRAPHICS_SECTION_TITLE_CLASS}>{presetLabel}</span>
        <button
          type="button"
          data-imaging-details-toggle={imaging || undefined}
          data-quality-details-toggle={!imaging || undefined}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="px-2 py-0.5 rounded-[3px] bg-[#172436] border border-[#2F4766] text-[10px] text-[#9EC4E6] hover:text-white cursor-pointer"
        >
          {`${open ? '▾' : '▸'} ${detailsLabel}`}
        </button>
      </div>
      <NativeSegmentedSelector<T> {...selector} height={25} />
      {open && children}
    </div>
  );
}
