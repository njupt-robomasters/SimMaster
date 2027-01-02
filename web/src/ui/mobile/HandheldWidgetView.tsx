import type { ButtonHTMLAttributes } from 'react';
import {
  ArrowDownToLine, ArrowUpFromLine, ArrowUpToLine, Camera, ChevronLeft, ChevronUp, Crosshair,
  FoldVertical, MoveHorizontal, MoveVertical, ScanEye, Shield, Sparkles, Tornado, UnfoldVertical,
  Zap, type LucideIcon,
} from 'lucide-react';
import {
  resolveRobotActionLabel,
  type RobotActionMobileIcon,
  type RobotControllerActionSpec,
} from '@/contracts';
import type { HandheldGestures } from './HandheldGestures';
import type { HandheldCoreControlId, HandheldWidget } from './handheldLayout';
import './handheldTouch.css';

const CORE_META = {
  'move-stick': ['移动摇杆', 'Move', MoveVertical],
  'aim-pad': ['滑动瞄准', 'Swipe to aim', MoveHorizontal],
  'btn-fire': ['自瞄/发射', 'Aim & Fire', Crosshair],
  'btn-spin': ['小陀螺', 'Spin', Tornado],
  'btn-camera': ['视角', 'View', Camera],
} as const satisfies Record<HandheldCoreControlId, readonly [string, string, LucideIcon]>;

function resolveActionIcon(icon: RobotActionMobileIcon | undefined, active: boolean): LucideIcon {
  if (icon === 'fold' && active) return UnfoldVertical;
  switch (icon) {
    case 'jump': return ArrowUpFromLine;
    case 'fold': return FoldVertical;
    case 'unfold': return UnfoldVertical;
    case 'leg-low': return ArrowDownToLine;
    case 'leg-mid': return MoveVertical;
    case 'leg-high': return ArrowUpToLine;
    case 'stance': return MoveVertical;
    case 'boost': return Zap;
    case 'shield': return Shield;
    default: return Sparkles;
  }
}

type Feedback = ReturnType<HandheldGestures['snapshot']>;

export function handheldLabel(
  widget: Pick<HandheldWidget, 'id' | 'action'>,
  en: boolean,
  active = false,
): string {
  if (widget.action) {
    const label = active && widget.action.activeLabel ? widget.action.activeLabel : widget.action.label;
    return resolveRobotActionLabel(label, en ? 'en-US' : 'zh-CN');
  }
  const core = CORE_META[widget.id as HandheldCoreControlId];
  return core ? core[en ? 1 : 0] : widget.id;
}

interface HandheldWidgetViewProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  widget: HandheldWidget;
  en: boolean;
  feedback?: Feedback;
  autoAimAvailable?: boolean;
  actionState?: Readonly<Record<string, boolean>>;
}

function resolveActionActive(
  action: RobotControllerActionSpec | undefined,
  actionState: Readonly<Record<string, boolean>> | undefined,
): boolean {
  return Boolean(action && actionState?.[action.id]);
}

export function HandheldWidgetView({
  widget,
  en,
  feedback,
  autoAimAvailable = true,
  actionState,
  ...events
}: HandheldWidgetViewProps) {
  const { id, left, top, width, height, visible, opacity, action } = widget;
  const editor = !feedback;
  const actionActive = resolveActionActive(action, actionState);
  const held = (feedback?.held.has(id) ?? false) || actionActive;
  const label = handheldLabel(widget, en, actionActive);
  const fire = id === 'btn-fire';
  const stick = id === 'move-stick';
  const aim = id === 'aim-pad';
  const aimFireState = fire ? (feedback?.aimFireState ?? 'idle') : undefined;
  const showDualFirePod = fire && (editor || autoAimAvailable);
  const renderedWidth = fire && !showDualFirePod ? height : width;
  const renderedLeft = fire && !showDualFirePod ? left + (width - height) : left;
  const Icon = action
    ? resolveActionIcon(action.mobileIcon, actionActive)
    : CORE_META[id as HandheldCoreControlId][2];
  const vector = feedback?.stick;
  const kind = stick ? 'stick' : aim ? 'aim' : fire ? (showDualFirePod ? 'fire htc-fire-pod' : 'fire') : 'action';
  const ariaPressed = id === 'btn-spin'
    ? held
    : action && (action.kind === 'toggle' || Boolean(action.group))
      ? actionActive
      : undefined;

  return (
    <button
      type="button"
      aria-label={fire && !showDualFirePod ? (en ? 'Fire' : '发射') : label}
      aria-pressed={ariaPressed}
      className={'htc-widget htc-' + kind}
      data-editor-widget-id={editor ? id : undefined}
      data-touch-id={editor ? undefined : id}
      data-pressed={held}
      data-visible={visible}
      data-aim-active={aim ? held : undefined}
      data-stick-active={stick ? held : undefined}
      data-stick-vx={stick ? vector?.vx.toFixed(3) : undefined}
      data-stick-vy={stick ? vector?.vy.toFixed(3) : undefined}
      data-aim-fire-state={fire ? aimFireState : undefined}
      data-autoaim-available={fire ? String(showDualFirePod) : undefined}
      style={{
        left: renderedLeft,
        top,
        width: renderedWidth,
        height,
        opacity: !visible ? 0.4 : held ? 1 : opacity,
      }}
      {...events}
    >
      {stick ? (
        <>
          {[0, 90, 180, 270].map((rotation) => (
            <ChevronUp key={rotation} aria-hidden style={{ transform: 'rotate(' + rotation + 'deg)' }} />
          ))}
          <span className="htc-knob" style={vector ? {
            transform: 'translate(' + vector.x + 'px,' + vector.y + 'px)',
          } : undefined} />
        </>
      ) : showDualFirePod ? (
        <>
          <span
            className="htc-fire-zone htc-fire-zone-fire"
            data-fire-zone="fire"
            data-zone-active={aimFireState === 'fire' || aimFireState === 'aim-fire'}
          >
            <Crosshair aria-hidden size={height < 60 ? 18 : 22} />
            <span className="htc-fire-zone-label">{en ? 'Fire' : '发射'}</span>
          </span>
          <span className="htc-fire-rail" aria-hidden="true">
            <ChevronLeft size={14} />
          </span>
          <span
            className="htc-fire-zone htc-fire-zone-aim"
            data-fire-zone="aim"
            data-zone-active={aimFireState === 'aim' || aimFireState === 'aim-fire'}
          >
            <ScanEye aria-hidden size={height < 60 ? 18 : 22} />
            <span className="htc-fire-zone-label">{en ? 'Aim' : '自瞄'}</span>
            <span className="htc-fire-slide-hint">{en ? '← Fire' : '← 发射'}</span>
          </span>
        </>
      ) : (
        <>
          <Icon aria-hidden size={fire ? Math.round(renderedWidth * 0.42) : width < 50 ? 17 : 20} />
          {(!fire || editor) && <span className="htc-caption">{label}</span>}
        </>
      )}
    </button>
  );
}
