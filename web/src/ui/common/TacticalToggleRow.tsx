import React from 'react';
import { buildChamferClipPath } from './ChamferPanel';

export interface TacticalToggleRowProps {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  accentColor?: string;
  compact?: boolean;
  showBottomDivider?: boolean;
  disabled?: boolean;
  className?: string;
}

/**
 * 1:1 Web port of native `SimMaster.DesignSystem.Controls.TacticalToggleRow`:
 * Sleek chamfered ON/OFF pill switch replacing boxy browser checkboxes.
 */
export function TacticalToggleRow({
  title,
  subtitle,
  checked,
  onChange,
  accentColor = '#00B4D8',
  compact = true,
  showBottomDivider = true,
  disabled = false,
  className = '',
}: TacticalToggleRowProps) {
  const trackClip = buildChamferClipPath(5, false, true, false, true);
  const knobClip = buildChamferClipPath(3.5, false, true, false, true);
  const swW = compact ? 46 : 54;
  const swH = compact ? 20 : 22;
  const knobW = compact ? 17 : 20;

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => {
        if (!disabled) onChange(!checked);
      }}
      className={`group w-full flex items-center justify-between gap-3 text-left transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed hover:bg-[#1F2E43]/75 px-1.5 ${
        compact ? (subtitle ? 'min-h-[40px] py-1' : 'h-[32px]') : subtitle ? 'min-h-[46px] py-1.5' : 'h-[38px]'
      } ${showBottomDivider ? 'border-b border-[#1C2A3D]' : ''} ${className}`}
    >
      <div className="min-w-0 flex-1">
        <div className={`truncate ${compact ? 'text-[12px]' : 'text-[12.5px]'} text-[#B4C6DA] group-hover:text-[#F0F4F8] transition-colors`}>
          {title}
        </div>
        {subtitle && (
          <div className="truncate text-[10px] text-[#7C94B2] leading-tight mt-0.5">{subtitle}</div>
        )}
      </div>

      {/* Native chamfered ON/OFF switch pill */}
      <span
        aria-hidden="true"
        className="relative shrink-0 inline-flex items-center transition-colors duration-150"
        style={{
          width: `${swW}px`,
          height: `${swH}px`,
          clipPath: trackClip,
          backgroundColor: checked ? `${accentColor}40` : 'rgba(8, 13, 21, 0.78)',
          boxShadow: `inset 0 0 0 1.1px ${checked ? accentColor : '#364C69'}`,
        }}
      >
        <span
          className="absolute text-[8.5px] font-bold tracking-wider sm-mono select-none"
          style={{
            left: checked ? '5.5px' : undefined,
            right: checked ? undefined : '4.5px',
            color: checked ? '#FFFFFF' : '#6F86A3',
          }}
        >
          {checked ? 'ON' : 'OFF'}
        </span>
        <span
          className="absolute top-[3px] transition-all duration-150"
          style={{
            width: `${knobW}px`,
            height: `${swH - 6}px`,
            left: checked ? `${swW - knobW - 3}px` : '3px',
            clipPath: knobClip,
            backgroundColor: checked ? accentColor : '#607691',
          }}
        />
      </span>
    </button>
  );
}
