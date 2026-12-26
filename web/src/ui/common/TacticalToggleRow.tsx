import React from 'react';

export interface TacticalToggleRowProps {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  accentColor?: string;
  compact?: boolean;
  showBottomDivider?: boolean;
  flush?: boolean;
  disabled?: boolean;
  className?: string;
}

/**
 * Clean full-corner rectangular ON/OFF toggle row matching native SimMaster.
 */
export function TacticalToggleRow({
  title,
  subtitle,
  checked,
  onChange,
  accentColor = '#00B4D8',
  compact = true,
  showBottomDivider = true,
  flush = false,
  disabled = false,
  className = '',
}: TacticalToggleRowProps) {
  const swW = compact ? 48 : 54;
  const swH = compact ? 20 : 22;
  const knobW = compact ? 16 : 18;

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => {
        if (!disabled) onChange(!checked);
      }}
      className={`group w-full flex items-center justify-between gap-3 text-left transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed hover:bg-[#19283D]/55 rounded-[2px] ${
        flush ? 'px-0' : 'px-1.5'
      } ${
        compact ? (subtitle ? 'min-h-[40px] py-1' : 'h-[30px]') : subtitle ? 'min-h-[46px] py-1.5' : 'h-[36px]'
      } ${showBottomDivider ? 'border-b border-[#1D2D42]/80' : ''} ${className}`}
    >
      <div className="min-w-0 flex-1">
        <div
          className={`truncate ${compact ? 'text-[12px]' : 'text-[12.5px]'} text-[#B4C6DA] group-hover:text-[#F0F4F8] transition-colors`}
        >
          {title}
        </div>
        {subtitle && (
          <div className="truncate text-[10px] text-[#7C94B2] leading-tight mt-0.5">{subtitle}</div>
        )}
      </div>

      {/* Crisp full-corner rectangular ON/OFF switch */}
      <span
        aria-hidden="true"
        data-toggle-track
        className="relative shrink-0 inline-flex items-center rounded-[3px] border transition-colors duration-150"
        style={{
          width: `${swW}px`,
          height: `${swH}px`,
          backgroundColor: checked ? `${accentColor}40` : 'rgba(8, 13, 21, 0.78)',
          borderColor: checked ? accentColor : '#364C69',
          boxShadow: checked ? `0 0 8px ${accentColor}26` : undefined,
        }}
      >
        <span
          className="absolute text-[9px] font-bold tracking-wider sm-mono select-none leading-none"
          style={{
            left: checked ? '6px' : undefined,
            right: checked ? undefined : '5px',
            color: checked ? '#FFFFFF' : '#6F86A3',
          }}
        >
          {checked ? 'ON' : 'OFF'}
        </span>
        <span
          data-toggle-knob
          className="absolute top-[2px] rounded-[2px] transition-all duration-150"
          style={{
            width: `${knobW}px`,
            height: `${swH - 6}px`,
            left: checked ? `${swW - knobW - 4}px` : '2px',
            backgroundColor: checked ? accentColor : '#607691',
          }}
        />
      </span>
    </button>
  );
}
