import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AUTO_AIM_FOV_SLIDER_PREVIEW_KEYS,
  parseAutoAimFovInputValue,
  resolveAutoAimFovControlInput,
  type AutoAimFovControlKind,
} from '../utils/autoAimFovFrame';

/**
 * 1:1 port of native `MainWindow.AimPreview.cs`:
 * Displays the viewport-centered 4:3 Auto-Aim FOV reference frame whenever the user actively
 * adjusts the `自瞄视场` slider (pointer drag / arrow keys) or focuses/edits its numeric input,
 * and dismisses immediately on release, blur, Escape/Enter, or popover close.
 */
export function useLiveAutoAimFovPreview(): number | null {
  const [previewFovDeg, setPreviewFovDeg] = useState<number | null>(null);
  const activeElementRef = useRef<HTMLInputElement | null>(null);
  const activeKindRef = useRef<AutoAimFovControlKind | null>(null);
  const pointerDraggingRef = useRef(false);
  const keyAdjustingRef = useRef(false);

  const end = useCallback(() => {
    pointerDraggingRef.current = false;
    keyAdjustingRef.current = false;
    activeElementRef.current = null;
    activeKindRef.current = null;
    setPreviewFovDeg(null);
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;

    const begin = (el: HTMLInputElement, kind: AutoAimFovControlKind) => {
      activeElementRef.current = el;
      activeKindRef.current = kind;
      const parsed = parseAutoAimFovInputValue(el.value);
      if (parsed !== null) {
        setPreviewFovDeg(parsed);
      }
    };

    const onPointerDown = (e: Event) => {
      const hit = resolveAutoAimFovControlInput(e.target);
      if (!hit || hit.kind !== 'slider' || hit.element.disabled) return;
      pointerDraggingRef.current = true;
      begin(hit.element, 'slider');
    };

    const onPointerEnd = () => {
      if (!pointerDraggingRef.current) return;
      pointerDraggingRef.current = false;
      if (activeKindRef.current === 'slider' && !keyAdjustingRef.current) {
        end();
      }
    };

    const onFocusIn = (e: FocusEvent) => {
      const hit = resolveAutoAimFovControlInput(e.target);
      if (!hit || hit.kind !== 'text' || hit.element.disabled) return;
      begin(hit.element, 'text');
    };

    const onFocusOut = (e: FocusEvent) => {
      const hit = resolveAutoAimFovControlInput(e.target);
      if (!hit) return;
      if (hit.element === activeElementRef.current) {
        end();
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const hit = resolveAutoAimFovControlInput(e.target);
      if (!hit || hit.element.disabled) return;
      if (hit.kind === 'slider' && AUTO_AIM_FOV_SLIDER_PREVIEW_KEYS.has(e.key)) {
        keyAdjustingRef.current = true;
        begin(hit.element, 'slider');
      } else if (hit.kind === 'text' && (e.key === 'Enter' || e.key === 'Escape')) {
        end();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (!keyAdjustingRef.current) return;
      if (AUTO_AIM_FOV_SLIDER_PREVIEW_KEYS.has(e.key)) {
        keyAdjustingRef.current = false;
        if (activeKindRef.current === 'slider' && !pointerDraggingRef.current) {
          end();
        }
      }
    };

    const onInput = (e: Event) => {
      const hit = resolveAutoAimFovControlInput(e.target);
      if (!hit || hit.element.disabled) return;
      if (
        activeElementRef.current === hit.element ||
        pointerDraggingRef.current ||
        keyAdjustingRef.current ||
        document.activeElement === hit.element
      ) {
        begin(hit.element, hit.kind);
      }
    };

    const onWindowBlur = () => {
      if (activeElementRef.current !== null) {
        end();
      }
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('mousedown', onPointerDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('keyup', onKeyUp, true);
    document.addEventListener('input', onInput, true);
    document.addEventListener('change', onInput, true);
    window.addEventListener('pointerup', onPointerEnd, true);
    window.addEventListener('pointercancel', onPointerEnd, true);
    window.addEventListener('mouseup', onPointerEnd, true);
    window.addEventListener('blur', onWindowBlur);

    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('mousedown', onPointerDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('focusout', onFocusOut, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('keyup', onKeyUp, true);
      document.removeEventListener('input', onInput, true);
      document.removeEventListener('change', onInput, true);
      window.removeEventListener('pointerup', onPointerEnd, true);
      window.removeEventListener('pointercancel', onPointerEnd, true);
      window.removeEventListener('mouseup', onPointerEnd, true);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [end]);

  const isPreviewActive = previewFovDeg !== null;
  useEffect(() => {
    if (!isPreviewActive || typeof MutationObserver === 'undefined' || typeof document === 'undefined') {
      return;
    }
    const observer = new MutationObserver(() => {
      const el = activeElementRef.current;
      if (el && (!el.isConnected || el.disabled)) {
        end();
      }
    });
    if (document.body) {
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['disabled'],
      });
    }
    return () => observer.disconnect();
  }, [isPreviewActive, end]);

  return previewFovDeg;
}
