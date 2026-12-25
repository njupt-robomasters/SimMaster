import React from 'react';
import { buildChamferClipPath } from './ChamferPanel';

export interface KeyCapBadgeProps {
  keyText: string;
  highlighted?: boolean;
  accentColor?: string;
  className?: string;
}

/**
 * 1:1 Web port of native `SimMaster.DesignSystem.Controls.KeyCapBadge`:
 * Physical TR+BL 4px chamfered keycap with subtle 3D bottom bevel.
 */
export function KeyCapBadge({
  keyText,
  highlighted = false,
  accentColor,
  className = '',
}: KeyCapBadgeProps) {
  const clipPath = buildChamferClipPath(4, false, true, false, true);
  const bg = highlighted ? (accentColor ?? '#F4B858') : 'rgba(19, 28, 42, 0.92)';
  const border = highlighted ? '#FFE4A8' : (accentColor ?? '#5E86AA');
  const fg = highlighted ? '#080D14' : '#E2EEF9';

  return (
    <span
      className={`inline-flex items-center justify-center min-w-[22px] h-[21px] px-1.5 text-[11px] font-bold leading-none select-none shrink-0 sm-mono ${className}`}
      style={{
        clipPath,
        backgroundColor: bg,
        color: fg,
        boxShadow: `inset 0 0 0 1px ${border}, inset 0 -2px 0 rgba(0,0,0,0.52)`,
      }}
    >
      {keyText}
    </span>
  );
}
