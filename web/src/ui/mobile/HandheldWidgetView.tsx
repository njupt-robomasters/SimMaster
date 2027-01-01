import type { ButtonHTMLAttributes } from 'react';
import {
  ArrowUpFromLine, Camera, ChevronUp, Crosshair, FoldVertical, MoveHorizontal, MoveVertical,
  Orbit, ScanEye, Tornado, UnfoldVertical, Zap, type LucideIcon,
} from 'lucide-react';
import type { HandheldGestures } from './HandheldGestures';
import type { HandheldControlId, HandheldWidget } from './handheldLayout';
import './handheldTouch.css';

const ACTIONS = {
  'move-stick': ['移动摇杆', 'Move', MoveVertical],
  'aim-pad': ['滑动瞄准', 'Swipe to aim', MoveHorizontal],
  'btn-fire': ['开火', 'Fire', Crosshair],
  'btn-fire-left': ['辅助开火', 'Left fire', Crosshair],
  'btn-spin': ['小陀螺', 'Spin', Tornado],
  'btn-cap': ['超电', 'Boost', Zap],
  'btn-jump': ['跳跃', 'Jump', ArrowUpFromLine],
  'btn-fold': ['折叠', 'Fold', FoldVertical],
  'btn-stance': ['腿姿', 'Stance', MoveVertical],
  'btn-camera': ['视角', 'View', Camera],
  'btn-autoaim': ['自瞄', 'Auto aim', ScanEye],
  'btn-rune': ['长按激活', 'Hold', Orbit],
} as const satisfies Record<HandheldControlId, readonly [string, string, LucideIcon]>;
const STANCE = { low: ['低', 'Low'], middle: ['中', 'Mid'], high: ['高', 'High'] };

type Feedback = ReturnType<HandheldGestures['snapshot']>;
export function handheldLabel(id: HandheldControlId, en: boolean, feedback?: Feedback) {
  if (id === 'btn-fold' && feedback?.folded) return en ? 'Unfold' : '展开';
  if (id === 'btn-stance' && feedback) {
    return en ? STANCE[feedback.stance][1] : '腿姿' + STANCE[feedback.stance][0];
  }
  return ACTIONS[id][en ? 1 : 0];
}

interface HandheldWidgetViewProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  widget: HandheldWidget;
  en: boolean;
  feedback?: Feedback;
  runeProgress?: number;
}

export function HandheldWidgetView({ widget, en, feedback, runeProgress = 0, ...events }: HandheldWidgetViewProps) {
  const { id, left, top, width, height, visible, opacity } = widget;
  const held = feedback?.held.has(id) ?? false;
  const editor = !feedback;
  const label = handheldLabel(id, en, feedback);
  const caption = id === 'btn-autoaim' && en ? 'Auto' : id === 'btn-rune' && !en && width < 52 ? '长按' : label;
  const fire = id === 'btn-fire' || id === 'btn-fire-left';
  const stick = id === 'move-stick';
  const aim = id === 'aim-pad';
  const Icon = id === 'btn-fold' && feedback?.folded ? UnfoldVertical : ACTIONS[id][2];
  const vector = feedback?.stick;
  const kind = stick ? 'stick' : aim ? 'aim' : fire ? 'fire' : 'action';
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={id === 'btn-fold' || id === 'btn-spin' ? held : undefined}
      className={'htc-widget htc-' + kind}
      data-editor-widget-id={editor ? id : undefined}
      data-touch-id={editor ? undefined : id}
      data-pressed={held}
      data-visible={visible}
      data-aim-active={aim ? held : undefined}
      data-stick-active={stick ? held : undefined}
      data-stick-vx={stick ? vector?.vx.toFixed(3) : undefined}
      data-stick-vy={stick ? vector?.vy.toFixed(3) : undefined}
      style={{ left, top, width, height, opacity: !visible ? 0.4 : held ? 1 : opacity }}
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
      ) : (
        <>
          {id === 'btn-rune' && held && (
            <span className="htc-rune-progress" style={{ background: 'conic-gradient(#ffcf74 ' + runeProgress + 'turn, transparent 0)' }} />
          )}
          <Icon aria-hidden size={fire ? Math.round(width * 0.43) : width < 50 ? 17 : 21} />
          {(!fire || editor) && <span className="htc-caption">{caption}</span>}
        </>
      )}
    </button>
  );
}
