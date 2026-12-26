import React from 'react';
import { ToastStack } from '@/ui/common/ToastStack';

export interface UnderGoldToastHostProps {
  /** Render inline as a normal flex child inside ArenaHudRoot's unified under-gold stack (default false). */
  embeddedInStack?: boolean;
  /** Optional HUD uniform scale when rendered standalone. */
  hudScale?: number;
  className?: string;
}

/**
 * Arena 4-color semantic toast host positioned cleanly beneath the Top Gold bar.
 * When `embeddedInStack` is true, renders inline inside `ArenaHudRoot`'s
 * `[data-under-gold-stack="true"]` flex column so toasts NEVER overlap Outpost/Fortress
 * capture progress bars or the 6-second remote delivery countdown banner.
 */
export function UnderGoldToastHost({
  embeddedInStack = false,
  hudScale,
  className = '',
}: UnderGoldToastHostProps) {
  return (
    <ToastStack
      embeddedInStack={embeddedInStack}
      forceArenaBanner
      hudScaleOverride={hudScale}
      className={className}
    />
  );
}
