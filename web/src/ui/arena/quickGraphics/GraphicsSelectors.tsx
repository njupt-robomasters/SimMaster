import { useState, type ReactNode } from 'react';
import { useI18n } from '@/i18n';
import { DesktopClientHoverTip } from '@/ui/common/DesktopClientHoverTip';
import { SegmentedControl } from '@/ui/common/SegmentedControl';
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
  const byValue = new Map(options.map((opt) => [opt.value, opt]));
  return (
    <SegmentedControl<T>
      value={value}
      options={options.map((opt) => ({
        ...opt,
        allowDisabledHover: Boolean(opt.requiresDesktopClient),
      }))}
      onChange={onChange}
      accentColor={accentColor}
      height={height}
      fullWidth
      wrapOption={(opt, button) => {
        const cap = byValue.get(opt.value);
        return cap?.requiresDesktopClient && cap.disabled ? (
          <DesktopClientHoverTip
            disabled
            placement="left"
            onWakeup={onWakeup}
            onDownload={onDownload}
            className="w-full flex"
          >
            {button}
          </DesktopClientHoverTip>
        ) : button;
      }}
    />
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
