import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { isLandscapeFallback, subscribePhoneViewport } from '@/app/PhoneViewport';
import type { TouchLayoutPreset } from '@/contracts';
import {
  ALL_MOBILE_CONTROL_IDS,
  MOBILE_WIDGET_SPECS,
  resolveWidgetViewportRect,
  type MobileTouchControlId,
  type MobileTouchWidgetLayout,
  type ResolvedWidgetRect,
} from './touchGeometry';

export const SAFE_AREA_STYLE: CSSProperties = {
  paddingTop: 'env(safe-area-inset-top, 0px)',
  paddingRight: 'env(safe-area-inset-right, 0px)',
  paddingBottom: 'env(safe-area-inset-bottom, 0px)',
  paddingLeft: 'env(safe-area-inset-left, 0px)',
};

export const OCTAGON_CLIP =
  'polygon(22% 0%, 78% 0%, 100% 22%, 100% 78%, 78% 100%, 22% 100%, 0% 78%, 0% 22%)';

export const CHAMFER_PLATE_CLIP =
  'polygon(0 0, calc(100% - 8px) 0, 100% 8px, 100% 100%, 8px 100%, 0 calc(100% - 8px))';

interface ViewportSize {
  width: number;
  height: number;
}

function readViewport(): ViewportSize {
  if (typeof window === 'undefined') return { width: 844, height: 390 };
  const fallback = isLandscapeFallback();
  const rawW = fallback ? window.innerHeight : window.innerWidth;
  const rawH = fallback ? window.innerWidth : window.innerHeight;
  return {
    width: Math.max(320, rawW || 844),
    height: Math.max(240, rawH || 390),
  };
}

export function useTouchViewport(override?: ViewportSize): ViewportSize {
  const [size, setSize] = useState(() => override ?? readViewport());
  useEffect(() => {
    if (override) {
      setSize(override);
      return;
    }
    if (typeof window === 'undefined') return;
    const onResize = () => setSize(readViewport());
    onResize();
    window.addEventListener('resize', onResize);
    const unsubPhone = subscribePhoneViewport(onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      unsubPhone();
    };
  }, [override?.width, override?.height]);
  return override ?? size;
}

export interface ResolvedTouchWidget extends MobileTouchWidgetLayout {
  rect: ResolvedWidgetRect;
}

export function useTouchWidgets(
  widgets: Record<MobileTouchControlId, MobileTouchWidgetLayout>,
  { width, height }: ViewportSize,
  overrides?: TouchLayoutPreset['widgets'],
) {
  return useMemo(() => {
    const resolved = {} as Record<MobileTouchControlId, ResolvedTouchWidget>;
    for (const id of ALL_MOBILE_CONTROL_IDS) {
      // Only an explicitly supplied legacy store overrides placement. Labels stay mobile.
      const override = id !== 'btn-remote' && id !== 'btn-stance' ? overrides?.[id] : undefined;
      let widget = widgets[id];
      if (override) {
        const { xPct, yPct, scale, opacity, visible } = override;
        widget = { ...widget, xPct, yPct, scale, opacity, visible };
      }
      resolved[id] = { ...widget, rect: resolveWidgetViewportRect(widget, width, height) };
    }
    return resolved;
  }, [widgets, width, height, overrides]);
}

function getWidgetClipPath(id: MobileTouchControlId): string | undefined {
  const shape = MOBILE_WIDGET_SPECS[id].shape;
  if (shape === 'stick') return undefined;
  if (shape === 'pad' || shape === 'utility' || shape === 'stance') return CHAMFER_PLATE_CLIP;
  return OCTAGON_CLIP;
}

export function widgetBoxProps(widget: ResolvedTouchWidget, opacity = widget.opacity) {
  const { rect } = widget;
  const clipPath = getWidgetClipPath(widget.id);
  return {
    'data-rect-left': Math.round(rect.left),
    'data-rect-top': Math.round(rect.top),
    'data-rect-right': Math.round(rect.right),
    'data-rect-bottom': Math.round(rect.bottom),
    style: {
      left: `${rect.left.toFixed(1)}px`,
      top: `${rect.top.toFixed(1)}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      opacity,
      ...(clipPath ? { clipPath } : {}),
    },
  };
}
