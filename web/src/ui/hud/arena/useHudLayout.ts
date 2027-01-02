import { useEffect, useRef, useState } from 'react';
import { isLandscapeFallback, subscribePhoneViewport } from '@/app/PhoneViewport';
import { computeHudScale } from '../hudUtils';
import { playerMaskScale } from '../scoreboard/scoreboardHelpers';

function hudViewport() {
  if (typeof window === 'undefined') return { hudScale: 1, maskScale: 1 };
  const fallback = isLandscapeFallback();
  const width = fallback ? window.innerHeight : window.innerWidth;
  const height = fallback ? window.innerWidth : window.innerHeight;
  return {
    hudScale: computeHudScale(width, height),
    maskScale: playerMaskScale(width),
  };
}

export function useHudViewport() {
  const [viewport, setViewport] = useState(hudViewport);
  useEffect(() => {
    const update = () => setViewport(hudViewport());
    window.addEventListener('resize', update);
    const unsubPhone = subscribePhoneViewport(update);
    return () => {
      window.removeEventListener('resize', update);
      unsubPhone();
    };
  }, []);
  return viewport;
}

export function useMinimapCollapse(
  showMinimap: boolean,
  defaultMinimapCollapsed: boolean,
  onShowMinimapChange?: (show: boolean) => void,
) {
  const [localMinimapCollapsed, setLocalMinimapCollapsed] = useState(
    defaultMinimapCollapsed || !showMinimap,
  );
  const prevShowMinimapRef = useRef(showMinimap);
  useEffect(() => {
    if (prevShowMinimapRef.current !== showMinimap) {
      prevShowMinimapRef.current = showMinimap;
      setLocalMinimapCollapsed(!showMinimap);
    }
  }, [showMinimap]);

  const isMinimapCollapsed = onShowMinimapChange ? !showMinimap : localMinimapCollapsed;
  const handleMinimapCollapsedChange = (nextCollapsed: boolean) => {
    if (!onShowMinimapChange) {
      setLocalMinimapCollapsed(nextCollapsed);
    }
    onShowMinimapChange?.(!nextCollapsed);
  };
  return { isMinimapCollapsed, handleMinimapCollapsedChange };
}
