import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { Check, Eye, EyeOff, Move, RotateCcw, Settings2, X } from 'lucide-react';
import { landscapePoint } from '@/app/PhoneViewport';
import type { RobotControllerActionSpec } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import {
  AIM_SENSITIVITY_MAX, AIM_SENSITIVITY_MIN, STICK_DEADZONE_MAX, STICK_DEADZONE_MIN,
  WIDGET_OPACITY_MAX, WIDGET_OPACITY_MIN, WIDGET_SCALE_MAX, WIDGET_SCALE_MIN,
} from './touchGeometry';
import {
  defaultHandheldPreset, type HandheldControlId, type HandheldAdjustment,
  type HandheldPreset, type HandheldWidget, type StageSize,
} from './handheldLayout';
import {
  activeHandheldPreset, handheldLayoutStore, replaceHandheldPreset,
} from './handheldLayoutStore';
import { useHandheldStage } from './useHandheldStage';
import { HandheldWidgetView, handheldLabel } from './HandheldWidgetView';
import { capturePointer, releasePointer, useTouchTermination, type PointerEnd } from './touchPointer';
import './handheldEditor.css';

interface AdjustmentSliderProps {
  name: string;
  label: string;
  value: number;
  min: number;
  max: number;
  onChange(value: number): void;
}

function AdjustmentSlider({ name, label, value, min, max, onChange }: AdjustmentSliderProps) {
  return (
    <label className="htc-adjust">
      <span>{label}</span>
      <input
        type="range" min={Math.round(min * 100)} max={Math.round(max * 100)}
        aria-label={label} data-tune={name} value={Math.round(value * 100)}
        onChange={(event) => onChange(event.target.valueAsNumber / 100)}
      />
      <output>{Math.round(value * 100)}%</output>
    </label>
  );
}

interface TuningProps {
  en: boolean;
  preset: HandheldPreset;
  widget: HandheldWidget;
  alignRight: boolean;
  updateWidget(patch: HandheldAdjustment): void;
  updatePreset(next: HandheldPreset): void;
}

function TuningPanel({ en, preset, widget, alignRight, updateWidget, updatePreset }: TuningProps) {
  const { id, visible } = widget;
  const edit = preset.widgets[id];
  const visibility = visible ? (en ? 'Hide' : '隐藏') : (en ? 'Show' : '显示');
  const Visibility = visible ? EyeOff : Eye;
  return (
    <div className="htc-tuning" data-side={alignRight ? 'right' : 'left'}>
      <div className="htc-tuning-title">
        <strong>{handheldLabel(widget, en)}</strong>
        <button type="button" data-action="toggle-visible" onClick={() => updateWidget({ visible: !visible })}>
          <Visibility aria-hidden size={16} />{visibility}
        </button>
      </div>
      <AdjustmentSlider
        name="scale" label={en ? 'Size' : '大小'} min={WIDGET_SCALE_MIN} max={WIDGET_SCALE_MAX}
        value={edit?.scale ?? 1} onChange={(scale) => updateWidget({ scale })}
      />
      <AdjustmentSlider
        name="opacity" label={en ? 'Opacity' : '不透明度'} min={WIDGET_OPACITY_MIN} max={WIDGET_OPACITY_MAX}
        value={widget.opacity} onChange={(opacity) => updateWidget({ opacity })}
      />
      {id === 'aim-pad' && (
        <AdjustmentSlider
          name="sensitivity" label={en ? 'Aim' : '灵敏度'} min={AIM_SENSITIVITY_MIN} max={AIM_SENSITIVITY_MAX}
          value={preset.aimSensitivity} onChange={(aimSensitivity) => updatePreset({ ...preset, aimSensitivity })}
        />
      )}
      {id === 'move-stick' && (
        <AdjustmentSlider
          name="deadzone" label={en ? 'Dead zone' : '死区'} min={STICK_DEADZONE_MIN} max={STICK_DEADZONE_MAX}
          value={preset.stickDeadzone} onChange={(stickDeadzone) => updatePreset({ ...preset, stickDeadzone })}
        />
      )}
    </div>
  );
}

interface Drag {
  pointerId: number;
  currentTarget: HTMLButtonElement;
  startX: number;
  startY: number;
  widget: HandheldWidget;
  moved: boolean;
  dx: number;
  dy: number;
}

interface EditorProps {
  onClose(): void;
  viewportSize?: StageSize;
  actions?: readonly RobotControllerActionSpec[];
}

const SIDE_MARGIN = 8;
const TOP_MARGIN = 56;
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
const fraction = (px: number, total: number) => Math.max(0, Math.min(1, px / total));

export function HandheldLayoutEditor({ onClose, viewportSize, actions: actionsOverride }: EditorProps) {
  const en = useI18n().language === 'en-US';
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const robotCatalog = useAppStore((s) => s.robotCatalog);
  const robotActions = useMemo(
    () => actionsOverride ?? robotCatalog.find((r) => r.profileId === selectedProfileId)?.controllerActions ?? [],
    [actionsOverride, robotCatalog, selectedProfileId],
  );
  const [draft, setDraft] = useState(handheldLayoutStore.getState);
  const [selectedId, select] = useState<HandheldControlId>('btn-fire');
  const [tuning, setTuning] = useState(false);
  const preset = activeHandheldPreset(draft);
  const drag = useRef<Drag | null>(null);
  const { ref, size, widgets } = useHandheldStage(preset, viewportSize, robotActions);
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const widgetsById = useRef(new Map<HandheldControlId, HandheldWidget>());
  widgetsById.current.clear();
  for (const widget of widgets) widgetsById.current.set(widget.id, widget);
  const selected = widgets.find(({ id }) => id === selectedId) ?? widgets[0];

  const updatePreset = useCallback((next: HandheldPreset) => {
    setDraft((prev) => replaceHandheldPreset(prev, next));
  }, []);

  const updateWidget = useCallback((id: HandheldControlId, patch: HandheldAdjustment) => {
    setDraft((prev) => {
      const current = activeHandheldPreset(prev);
      const nextWidgets = { ...current.widgets, [id]: { ...current.widgets[id], ...patch } };
      return replaceHandheldPreset(prev, { ...current, widgets: nextWidgets });
    });
  }, []);

  const finish = useCallback((event?: PointerEnd) => {
    const owner = drag.current;
    if (!owner || (event && owner.pointerId !== event.pointerId)) return;
    drag.current = null;
    owner.currentTarget.style.transform = '';
    releasePointer(owner);
    if (event?.type === 'pointerup' && owner.moved) {
      const { id, left, top, width, height } = owner.widget;
      const stage = sizeRef.current;
      updateWidget(id, {
        xPct: fraction(left + width / 2 + owner.dx, stage.width),
        yPct: fraction(top + height / 2 + owner.dy, stage.height),
      });
    }
  }, [updateWidget]);

  useTouchTermination(finish);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const start = useCallback((event: PointerEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (drag.current || event.button !== 0) return;
    const { pointerId, currentTarget } = event;
    const id = currentTarget.dataset.editorWidgetId as HandheldControlId | undefined;
    const widget = id ? widgetsById.current.get(id) : undefined;
    if (!widget) return;
    const { x: startX, y: startY } = landscapePoint(event.clientX, event.clientY);
    drag.current = { pointerId, currentTarget, startX, startY, widget, moved: false, dx: 0, dy: 0 };
    select(widget.id);
    capturePointer(event);
  }, []);

  const move = useCallback((event: PointerEvent<HTMLButtonElement>) => {
    const owner = drag.current;
    if (owner?.pointerId !== event.pointerId) return;
    const { x, y } = landscapePoint(event.clientX, event.clientY);
    const rawDx = x - owner.startX;
    const rawDy = y - owner.startY;
    if (!owner.moved && Math.abs(rawDx) + Math.abs(rawDy) < 3) return;
    if (!owner.moved) {
      owner.moved = true;
      setTuning(false);
    }
    const { left, top, width, height } = owner.widget;
    const stage = sizeRef.current;
    const clampedLeft = clamp(Math.round(left + rawDx), SIDE_MARGIN, Math.max(SIDE_MARGIN, stage.width - width - SIDE_MARGIN));
    const clampedTop = clamp(Math.round(top + rawDy), TOP_MARGIN, Math.max(TOP_MARGIN, stage.height - height - SIDE_MARGIN));
    owner.dx = clampedLeft - left;
    owner.dy = clampedTop - top;
    // Preview drag purely via GPU transform (zero React re-renders, zero collision search, zero storage writes per pixel).
    owner.currentTarget.style.transform = `translate3d(${owner.dx}px, ${owner.dy}px, 0)`;
  }, []);

  const handleWidgetClick = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.editorWidgetId as HandheldControlId | undefined;
    if (id) select(id);
  }, []);

  function save() {
    handheldLayoutStore.save(draft);
    onClose();
  }

  return (
    <div
      className="htc-editor" role="dialog" aria-modal="true" aria-label={en ? 'Touch layout' : '触控布局'}
      data-testid="touch-layout-editor" data-handheld-preset={preset.id}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div ref={ref} className="htc-stage">
        <div className="htc-toolbar">
          <button type="button" data-action="cancel" aria-label={en ? 'Cancel' : '取消'} onClick={onClose}>
            <X aria-hidden size={20} />
          </button>
          <div className="htc-presets">
            {draft.presets.map(({ id }) => (
              <button
                type="button" key={id} data-preset-id={id} aria-pressed={id === preset.id}
                onClick={() => setDraft({ ...draft, activePresetId: id })}
              >
                {id === 'two' ? (en ? '2 fingers' : '双指') : (en ? '3 fingers' : '三指')}
              </button>
            ))}
          </div>
          <button type="button" data-action="tune" aria-pressed={tuning} onClick={() => setTuning(!tuning)}>
            <Settings2 aria-hidden size={17} />{en ? 'Tune' : '微调'}
          </button>
          <button type="button" data-action="reset-default" onClick={() => updatePreset(defaultHandheldPreset(preset.id))}>
            <RotateCcw aria-hidden size={16} />{en ? 'Reset' : '重置布局'}
          </button>
          <button type="button" data-action="done" onClick={save}>
            <Check aria-hidden size={18} />{en ? 'Done' : '完成'}
          </button>
        </div>
        {widgets.map((widget) => (
          <HandheldWidgetView
            key={widget.id} widget={widget} en={en} data-selected={selected.id === widget.id}
            aria-pressed={selected.id === widget.id}
            onPointerDown={start} onPointerMove={move}
            onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
            onClick={handleWidgetClick}
          />
        ))}
        {tuning && selected && (
          <TuningPanel
            en={en} preset={preset} widget={selected} alignRight={selected.left + selected.width / 2 < size.width / 2}
            updateWidget={(patch) => updateWidget(selected.id, patch)} updatePreset={updatePreset}
          />
        )}
        <span className="htc-hint"><Move aria-hidden size={14} />{en ? 'Drag to move' : '拖动调整位置'}</span>
      </div>
    </div>
  );
}
