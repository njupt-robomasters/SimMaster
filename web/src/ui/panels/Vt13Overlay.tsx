import React, { useEffect, useRef, useState } from 'react';
import { Gamepad2, GripHorizontal, RotateCcw, X } from 'lucide-react';
import { useI18n } from '@/i18n';
import { DEFAULT_VT13_STATE, useAppStore } from '@/store';
import { ChamferPanel, TacticalButton } from '@/ui/common';

const VT13_KEYS = ['W', 'S', 'A', 'D', 'Q', 'E', 'Shift', 'Ctrl', 'R', 'F', 'G', 'B', 'Z', 'X', 'C', 'V'] as const;

const CODE_TO_VT13: Record<string, string> = {
  KeyW: 'W',
  KeyS: 'S',
  KeyA: 'A',
  KeyD: 'D',
  KeyQ: 'Q',
  KeyE: 'E',
  ShiftLeft: 'Shift',
  ShiftRight: 'Shift',
  ControlLeft: 'Ctrl',
  ControlRight: 'Ctrl',
  KeyR: 'R',
  KeyF: 'F',
  KeyG: 'G',
  KeyB: 'B',
  KeyZ: 'Z',
  KeyX: 'X',
  KeyC: 'C',
  KeyV: 'V',
};

const STICK_LEFT_CENTER = { x: 120, y: 100, r: 44 };
const STICK_RIGHT_CENTER = { x: 312, y: 100, r: 44 };

const MODE_X: Record<'C' | 'N' | 'S', number> = {
  C: 184,
  N: 216,
  S: 248,
};

function createSvgEl<K extends keyof SVGElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs: Record<string, string | number>
): SVGElementTagNameMap[K] {
  const el = doc.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

export function Vt13Overlay() {
  const { t } = useI18n();
  const isOpen = useAppStore((s) => s.openOverlays.vt13);
  const vt13State = useAppStore((s) => s.vt13State);
  const patchVt13State = useAppStore((s) => s.patchVt13State);
  const setVt13State = useAppStore((s) => s.setVt13State);
  const closeOverlay = useAppStore((s) => s.closeOverlay);

  const svgHostRef = useRef<HTMLDivElement>(null);
  const svgElRef = useRef<SVGSVGElement | null>(null);
  const dragModeRef = useRef<'none' | 'left' | 'right' | 'wheel'>('none');
  const panelDragRef = useRef<{ startX: number; startY: number; originX: number; originY: number } | null>(null);

  const [svgRaw, setSvgRaw] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [panelPos, setPanelPos] = useState({ x: 36, y: 76 });

  // Fetch `assets/images/ui/vt13.svg` once when opened
  useEffect(() => {
    if (!isOpen || svgRaw) return;
    let cancelled = false;
    fetch('./assets/images/ui/vt13.svg', { cache: 'no-cache' })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      })
      .then((text) => {
        if (!cancelled) {
          setSvgRaw(text);
          setLoadError(false);
        }
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, svgRaw]);

  // Mount parsed SVG DOM & attach interactive hit handlers
  useEffect(() => {
    const host = svgHostRef.current;
    if (!isOpen || !host || !svgRaw) return;

    const parser = new DOMParser();
    const parsed = parser.parseFromString(svgRaw, 'image/svg+xml');
    const svg = parsed.querySelector('svg');
    if (!svg) {
      setLoadError(true);
      return;
    }

    const adopted = document.importNode(svg, true) as SVGSVGElement;
    adopted.setAttribute('width', '100%');
    adopted.setAttribute('height', 'auto');
    adopted.style.display = 'block';
    adopted.style.userSelect = 'none';
    adopted.style.touchAction = 'none';

    // Append dynamic live indicator overlay elements (mode thumb, wheel thumb, stick dots)
    const liveGroup = createSvgEl(document, 'g', { id: 'sm-vt13-live', 'pointer-events': 'none' });
    const modeKnob = createSvgEl(document, 'rect', {
      id: 'sm_mode_knob',
      x: MODE_X.N - 13,
      y: 193.5,
      width: 26,
      height: 21,
      rx: 10.5,
      fill: '#38bdf8',
      stroke: '#e0f2fe',
      'stroke-width': 1.5,
    });
    const wheelThumb = createSvgEl(document, 'rect', {
      id: 'sm_wheel_thumb',
      x: 84,
      y: 4,
      width: 16,
      height: 19,
      rx: 6,
      fill: '#38bdf8',
      'fill-opacity': 0.85,
    });
    const leftStickDot = createSvgEl(document, 'circle', {
      id: 'sm_stick_left_dot',
      cx: STICK_LEFT_CENTER.x,
      cy: STICK_LEFT_CENTER.y,
      r: 12,
      fill: '#38bdf8',
      stroke: '#f8fafc',
      'stroke-width': 2,
    });
    const rightStickDot = createSvgEl(document, 'circle', {
      id: 'sm_stick_right_dot',
      cx: STICK_RIGHT_CENTER.x,
      cy: STICK_RIGHT_CENTER.y,
      r: 12,
      fill: '#38bdf8',
      stroke: '#f8fafc',
      'stroke-width': 2,
    });

    liveGroup.append(modeKnob, wheelThumb, leftStickDot, rightStickDot);
    adopted.appendChild(liveGroup);

    host.innerHTML = '';
    host.appendChild(adopted);
    svgElRef.current = adopted;

    // Make key/button targets clearly interactive
    const setPointer = (id: string) => {
      const el = adopted.getElementById(id);
      if (el) (el as SVGElement).style.cursor = 'pointer';
    };
    ['stick_left', 'stick_right', 'wheel_track', 'btn_Trigger', 'btn_Fn1', 'btn_Fn2', 'btn_Pause', 'btn_power', 'mode_C', 'mode_N', 'mode_S'].forEach(setPointer);
    VT13_KEYS.forEach((k) => setPointer(`key_${k}`));

    const stickLeftEl = adopted.getElementById('stick_left');
    const stickRightEl = adopted.getElementById('stick_right');
    if (stickLeftEl) stickLeftEl.setAttribute('fill', 'transparent');
    if (stickRightEl) stickRightEl.setAttribute('fill', 'transparent');

    const updateStickFromPointer = (clientX: number, clientY: number, kind: 'left' | 'right' | 'wheel') => {
      const rect = adopted.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const sx = ((clientX - rect.left) / rect.width) * 432;
      const sy = ((clientY - rect.top) / rect.height) * 376;
      if (kind === 'wheel') {
        const norm = Math.max(-1, Math.min(1, (sx - 92) / 40));
        patchVt13State({ wheel: Number(norm.toFixed(2)) });
        return;
      }
      const c = kind === 'left' ? STICK_LEFT_CENTER : STICK_RIGHT_CENTER;
      let dx = (sx - c.x) / c.r;
      let dy = (sy - c.y) / c.r;
      const mag = Math.hypot(dx, dy);
      if (mag > 1) {
        dx /= mag;
        dy /= mag;
      }
      if (kind === 'left') {
        patchVt13State({ leftX: Number(dx.toFixed(2)), leftY: Number((-dy).toFixed(2)) });
      } else {
        patchVt13State({ rightX: Number(dx.toFixed(2)), rightY: Number((-dy).toFixed(2)) });
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      const id = target?.id ?? '';
      if (id === 'stick_left') {
        dragModeRef.current = 'left';
        updateStickFromPointer(e.clientX, e.clientY, 'left');
      } else if (id === 'stick_right') {
        dragModeRef.current = 'right';
        updateStickFromPointer(e.clientX, e.clientY, 'right');
      } else if (id === 'wheel_track') {
        dragModeRef.current = 'wheel';
        updateStickFromPointer(e.clientX, e.clientY, 'wheel');
      } else if (id === 'mode_C' || id === 'mode_N' || id === 'mode_S') {
        patchVt13State({ modeSwitch: id.slice(-1) as 'C' | 'N' | 'S' });
      } else if (id === 'btn_Trigger') {
        patchVt13State({ trigger: !useAppStore.getState().vt13State.trigger });
      } else if (id === 'btn_Fn1') {
        patchVt13State({ fn1: !useAppStore.getState().vt13State.fn1 });
      } else if (id === 'btn_Fn2') {
        patchVt13State({ fn2: !useAppStore.getState().vt13State.fn2 });
      } else if (id === 'btn_Pause') {
        patchVt13State({ pause: !useAppStore.getState().vt13State.pause });
      } else if (id === 'btn_power') {
        patchVt13State({ power: !useAppStore.getState().vt13State.power });
      } else if (id.startsWith('key_')) {
        const keyName = id.slice(4);
        const cur = useAppStore.getState().vt13State.pressedKeys;
        patchVt13State({ pressedKeys: { ...cur, [keyName]: !cur[keyName] } });
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (dragModeRef.current === 'none') return;
      updateStickFromPointer(e.clientX, e.clientY, dragModeRef.current);
    };

    const onPointerUp = () => {
      const mode = dragModeRef.current;
      dragModeRef.current = 'none';
      if (mode === 'left') patchVt13State({ leftX: 0, leftY: 0 });
      if (mode === 'right') patchVt13State({ rightX: 0, rightY: 0 });
    };

    adopted.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);

    return () => {
      adopted.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      svgElRef.current = null;
    };
  }, [isOpen, svgRaw, patchVt13State]);

  // Synchronize live `vt13State` onto SVG DOM attributes
  useEffect(() => {
    const svg = svgElRef.current;
    if (!svg) return;

    const leftDot = svg.getElementById('sm_stick_left_dot');
    if (leftDot) {
      leftDot.setAttribute('cx', String(STICK_LEFT_CENTER.x + vt13State.leftX * STICK_LEFT_CENTER.r));
      leftDot.setAttribute('cy', String(STICK_LEFT_CENTER.y - vt13State.leftY * STICK_LEFT_CENTER.r));
    }

    const rightDot = svg.getElementById('sm_stick_right_dot');
    if (rightDot) {
      rightDot.setAttribute('cx', String(STICK_RIGHT_CENTER.x + vt13State.rightX * STICK_RIGHT_CENTER.r));
      rightDot.setAttribute('cy', String(STICK_RIGHT_CENTER.y - vt13State.rightY * STICK_RIGHT_CENTER.r));
    }

    const modeKnob = svg.getElementById('sm_mode_knob');
    if (modeKnob) {
      modeKnob.setAttribute('x', String(MODE_X[vt13State.modeSwitch] - 13));
    }

    const wheelThumb = svg.getElementById('sm_wheel_thumb');
    if (wheelThumb) {
      wheelThumb.setAttribute('x', String(84 + vt13State.wheel * 34));
    }

    const highlight = (id: string, active: boolean, activeColor = '#0284c7') => {
      const el = svg.getElementById(id) as SVGElement | null;
      if (!el) return;
      if (active) {
        el.style.fill = activeColor;
        el.style.stroke = '#7dd3fc';
        el.style.strokeWidth = '2';
      } else {
        el.style.fill = '';
        el.style.stroke = '';
        el.style.strokeWidth = '';
      }
    };

    highlight('btn_Trigger', vt13State.trigger, '#ef4444');
    highlight('btn_Fn1', vt13State.fn1, '#f59e0b');
    highlight('btn_Fn2', vt13State.fn2, '#f59e0b');
    highlight('btn_Pause', vt13State.pause, '#f59e0b');
    highlight('btn_power', vt13State.power, '#10b981');

    VT13_KEYS.forEach((k) => {
      highlight(`key_${k}`, Boolean(vt13State.pressedKeys[k]), '#0ea5e9');
    });

    vt13State.leds.forEach((on, idx) => {
      const led = svg.getElementById(`led_${idx}`);
      if (led) {
        led.setAttribute('fill', on ? '#34d399' : '#0c141d');
      }
    });
  }, [vt13State]);

  // Live keyboard listener for testing VT13 keys
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const mapped = CODE_TO_VT13[e.code];
      if (!mapped) return;
      const cur = useAppStore.getState().vt13State.pressedKeys;
      if (!cur[mapped]) {
        patchVt13State({ pressedKeys: { ...cur, [mapped]: true } });
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      const mapped = CODE_TO_VT13[e.code];
      if (!mapped) return;
      const cur = useAppStore.getState().vt13State.pressedKeys;
      if (cur[mapped]) {
        patchVt13State({ pressedKeys: { ...cur, [mapped]: false } });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [isOpen, patchVt13State]);

  // Draggable header
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const drag = panelDragRef.current;
      if (!drag) return;
      setPanelPos({
        x: Math.max(8, Math.min(window.innerWidth - 220, drag.originX + e.clientX - drag.startX)),
        y: Math.max(8, Math.min(window.innerHeight - 120, drag.originY + e.clientY - drag.startY)),
      });
    };
    const onUp = () => {
      panelDragRef.current = null;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, []);

  if (!isOpen) return null;

  return (
    <div
      className="fixed z-40 w-[430px] max-w-[95vw]"
      style={{ left: panelPos.x, top: panelPos.y }}
    >
      <ChamferPanel
        accent="sky"
        cutSize={12}
        header={
          <div
            className="flex items-center gap-2 cursor-grab active:cursor-grabbing select-none"
            onPointerDown={(e) => {
              panelDragRef.current = {
                startX: e.clientX,
                startY: e.clientY,
                originX: panelPos.x,
                originY: panelPos.y,
              };
            }}
          >
            <GripHorizontal className="w-4 h-4 text-slate-400" />
            <Gamepad2 className="w-4 h-4 text-sky-400" />
            <span>{t('web.vt13.title')}</span>
          </div>
        }
        headerRight={
          <div className="flex items-center gap-1.5">
            <TacticalButton
              variant="ghost"
              size="xs"
              leftIcon={<RotateCcw className="w-3 h-3" />}
              onClick={() =>
                setVt13State({
                  ...DEFAULT_VT13_STATE,
                  leds: [...DEFAULT_VT13_STATE.leds] as [boolean, boolean, boolean, boolean],
                  pressedKeys: {},
                })
              }
            >
              {t('web.vt13.reset')}
            </TacticalButton>
            <button
              type="button"
              onClick={() => closeOverlay('vt13')}
              className="text-slate-400 hover:text-white cursor-pointer"
              aria-label={t('web.common.close')}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        }
        bodyClassName="p-3.5 space-y-3"
      >
        <p className="text-[11px] text-slate-400">{t('web.vt13.hint')}</p>

        {loadError ? (
          <div className="p-6 text-center rounded bg-slate-950/80 border border-slate-800 space-y-2">
            <img
              src="./assets/images/ui/vt13.svg"
              alt="VT13"
              className="w-full h-auto opacity-80"
              onError={(e) => {
                (e.currentTarget as HTMLImageElement).style.display = 'none';
              }}
            />
            <div className="text-xs text-amber-300">{t('web.vt13.loadError')}</div>
          </div>
        ) : (
          <div ref={svgHostRef} className="w-full rounded bg-slate-950/60 p-2 border border-slate-800/80" />
        )}

        <div className="grid grid-cols-4 gap-2 text-[10px] font-mono text-slate-300 bg-slate-950/75 px-2.5 py-1.5 rounded border border-slate-800">
          <div>
            L: {vt13State.leftX.toFixed(2)}, {vt13State.leftY.toFixed(2)}
          </div>
          <div>
            R: {vt13State.rightX.toFixed(2)}, {vt13State.rightY.toFixed(2)}
          </div>
          <div>
            {t('web.vt13.wheel')}: {vt13State.wheel.toFixed(2)}
          </div>
          <div className="text-right text-sky-300">
            {t('web.vt13.mode')}: {vt13State.modeSwitch}
          </div>
        </div>
      </ChamferPanel>
    </div>
  );
}
