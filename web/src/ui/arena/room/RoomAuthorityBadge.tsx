import React from 'react';
import { SM_THEME } from '../arenaTheme';

const color = SM_THEME.roomAuthority;

export function RoomAuthorityBadge({ children, ...props }: React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      {...props}
      className="inline-flex items-center gap-0.5 rounded-[4px] border px-1 py-[0.5px] text-[9.5px] font-semibold leading-tight shrink-0 whitespace-nowrap"
      style={{ color, borderColor: color + '99', backgroundColor: color + '1F' }}
    >
      {children}
    </span>
  );
}
