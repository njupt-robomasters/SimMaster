import { SegmentedControl } from '@/ui/common/SegmentedControl';
import { SM_THEME } from '@/ui/common/themePalette';

export { TacticalActionBtn, type TacticalActionBtnProps } from '@/ui/common/TacticalActionBtn';

export interface NativeSegmentedOption<T extends string | number> {
  value: T;
  label: string;
  badge?: string;
  disabled?: boolean;
  title?: string;
}

export interface NativeSegmentedSelectorProps<T extends string | number> {
  value: T;
  options: ReadonlyArray<NativeSegmentedOption<T>>;
  onChange: (value: T) => void;
  accentColor?: string;
  height?: number;
  className?: string;
}

/**
 * Clean full-corner rectangular segmented selector with enclosed active pill.
 */
export function NativeSegmentedSelector<T extends string | number>({
  value,
  options,
  onChange,
  accentColor = SM_THEME.blue,
  height = 30,
  className = '',
}: NativeSegmentedSelectorProps<T>) {
  return (
    <SegmentedControl
      value={value}
      options={options}
      onChange={onChange}
      accentColor={accentColor}
      height={height}
      fullWidth
      className={className}
    />
  );
}

export interface TacticalToggleSwitchProps {
  title: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  accentColor?: string;
  disabled?: boolean;
  compact?: boolean;
  showDivider?: boolean;
  description?: string;
  ariaLabel?: string;
}

/**
 * Clean full-corner rectangular ON/OFF toggle switch matching native SimMaster.
 */
export function TacticalToggleSwitch({
  title,
  checked,
  onChange,
  accentColor = SM_THEME.blue,
  disabled = false,
  compact = false,
  showDivider = false,
  description,
  ariaLabel,
}: TacticalToggleSwitchProps) {
  const swW = compact ? 48 : 54;
  const swH = compact ? 20 : 22;
  const knobW = compact ? 16 : 18;

  return (
    <div
      className={`flex items-center justify-between gap-3 ${
        compact ? 'py-1' : 'py-1.5'
      } ${showDivider ? 'border-b border-[#1C2A3D]/90' : ''} ${
        disabled ? 'opacity-50 pointer-events-none' : ''
      }`}
    >
      <div className="min-w-0">
        <div className={`${compact ? 'text-[11.5px]' : 'text-[12.2px]'} text-[#C2D4E8] truncate`}>
          {title}
        </div>
        {description && (
          <div className="text-[10.5px] text-[#7A92AD] truncate">{description}</div>
        )}
      </div>
      <button
        type="button"
        role="switch"
        aria-label={ariaLabel ?? title}
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className="shrink-0 relative inline-flex items-center rounded-[3px] border transition-colors duration-150 cursor-pointer select-none"
        style={{
          width: `${swW}px`,
          height: `${swH}px`,
          backgroundColor: checked ? `${accentColor}40` : 'rgba(8, 13, 21, 0.78)',
          borderColor: checked ? accentColor : '#364C69',
          boxShadow: checked ? `0 0 8px ${accentColor}26` : undefined,
        }}
      >
        <span
          className="absolute text-[9px] font-mono font-bold tracking-wider leading-none select-none"
          style={{
            left: checked ? '6px' : undefined,
            right: checked ? undefined : '5px',
            color: checked ? '#FFFFFF' : '#6F86A3',
          }}
        >
          {checked ? 'ON' : 'OFF'}
        </span>
        <span
          className="absolute top-[2px] rounded-[2px] transition-all duration-150"
          style={{
            width: `${knobW}px`,
            height: `${swH - 6}px`,
            left: checked ? `${swW - knobW - 4}px` : '2px',
            backgroundColor: checked ? accentColor : '#607691',
          }}
        />
      </button>
    </div>
  );
}
