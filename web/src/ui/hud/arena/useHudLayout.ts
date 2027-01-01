import { useEffect, useRef, useState } from 'react';
import { computeHudScale } from '../hudUtils';
import { playerMaskScale } from '../scoreboard/scoreboardHelpers';

function hudViewport() {
  if (typeof window === 'undefined') return { hudScale: 1, maskScale: 1 };
  return {
    hudScale: computeHudScale(window.innerWidth, window.innerHeight),
    maskScale: playerMaskScale(window.innerWidth),
  };
}

export function useHudViewport() {
  const [viewport, setViewport] = useState(hudViewport);
  useEffect(() => {
    const update = () => setViewport(hudViewport());
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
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
