import type { LegStance } from '@/contracts';
import { MOBILE_WIDGET_SPECS } from './touchGeometry';
import { widgetBoxProps, type ResolvedTouchWidget } from './touchViewport';
import type { ButtonBinding, RuneBinding } from './useTouchButtons';

const HOLD_ACTIVE = {
  fire: 'bg-[#C82836]/92 border-[#FF8F98] text-white scale-[0.93] shadow-[0_0_24px_rgba(230,57,70,0.72)]',
  amber: 'bg-[#B97224]/90 border-[#FFD18C] text-white scale-[0.93] shadow-[0_0_18px_rgba(244,162,97,0.6)]',
  emerald: 'bg-[#168A56]/90 border-[#7CF0B8] text-white scale-[0.93] shadow-[0_0_18px_rgba(46,204,113,0.58)]',
  cyan: 'bg-[#007FA3]/90 border-[#7CEBFF] text-white scale-[0.93] shadow-[0_0_20px_rgba(56,189,248,0.62)]',
};

const TAP_ACTIVE = {
  amber: 'bg-[#B97224]/88 border-[#FFD18C] text-white shadow-[0_0_16px_rgba(244,162,97,0.55)]',
  emerald: 'bg-[#168A56]/88 border-[#7CF0B8] text-white shadow-[0_0_16px_rgba(46,204,113,0.55)]',
  indigo: 'bg-[#3C46B8]/88 border-[#A5B4FC] text-white shadow-[0_0_16px_rgba(129,140,248,0.55)]',
  cyan: 'bg-[#007FA3]/88 border-[#7CEBFF] text-white shadow-[0_0_16px_rgba(56,189,248,0.58)]',
};

const IDLE_FIRE = 'bg-[#1D1016]/82 border-[#E63946]/65 text-[#FFE5E7] shadow-[inset_0_1px_0_rgba(255,140,148,0.22),0_4px_16px_rgba(6,10,18,0.65)]';
const IDLE_HOLD = 'bg-[#0B1422]/78 border-[#2B4E6E]/75 text-[#E5F2FC] shadow-[inset_0_1px_0_rgba(120,214,255,0.14),0_4px_14px_rgba(5,9,16,0.6)]';
const IDLE_TAP = 'bg-[#0B1422]/76 border-[#2B4E6E]/75 text-[#E3F1FC] shadow-[inset_0_1px_0_rgba(120,214,255,0.14),0_4px_12px_rgba(5,9,16,0.58)]';

function FireIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" className="pointer-events-none" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="8" cy="8" r="2" fill="currentColor" />
      <line x1="8" y1="0.5" x2="8" y2="3" stroke="currentColor" strokeWidth="1.4" />
      <line x1="8" y1="13" x2="8" y2="15.5" stroke="currentColor" strokeWidth="1.4" />
      <line x1="0.5" y1="8" x2="3" y2="8" stroke="currentColor" strokeWidth="1.4" />
      <line x1="13" y1="8" x2="15.5" y2="8" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

type TouchButtonProps = {
  widget: ResolvedTouchWidget;
  binding: ButtonBinding;
  label?: string;
} & (
  | { hold: keyof typeof HOLD_ACTIVE; tap?: never }
  | { tap: keyof typeof TAP_ACTIVE; hold?: never }
);

export function TouchButton({ widget, binding, label, hold, tap }: TouchButtonProps) {
  if (!widget.visible) return null;
  const { defaultLabel, keyHint } = MOBILE_WIDGET_SPECS[widget.id];
  const title = label ?? defaultLabel;
  const { width, height } = widget.rect;
  const fontSize = Math.max(10, Math.round(Math.min(width, height) * (hold ? 0.21 : 0.25)));
  const idle = hold ? (hold === 'fire' ? IDLE_FIRE : IDLE_HOLD) : IDLE_TAP;
  const lit = hold ? HOLD_ACTIVE[hold] : TAP_ACTIVE[tap];

  return (
    <button
      type="button"
      data-touch-id={widget.id}
      {...widgetBoxProps(widget)}
      aria-label={title}
      aria-pressed={binding.active}
      className={[
        'absolute z-20 pointer-events-auto select-none touch-none',
        'flex flex-col items-center justify-center gap-0.5 font-semibold tracking-wider',
        'border backdrop-blur-md transition-[transform,background-color,border-color,box-shadow] duration-75',
        ...(hold ? [] : ['active:scale-[0.93]']),
        binding.active || binding.flashing ? lit : idle,
      ].join(' ')}
      {...binding.handlers}
    >
      {hold === 'fire' && <FireIcon />}
      <span style={{ fontSize: `${fontSize}px`, lineHeight: 1.05 }}>{title}</span>
      {keyHint && (
        <span className="font-mono text-[9px] leading-none text-cyan-200/80 tracking-normal">
          {keyHint}
        </span>
      )}
    </button>
  );
}

const LEG_STANCE_OPTIONS: ReadonlyArray<{ value: LegStance; label: string }> = [
  { value: 'high', label: '高' },
  { value: 'middle', label: '中' },
  { value: 'low', label: '低' },
];

interface StanceSelectorProps {
  widget: ResolvedTouchWidget;
  legStance: LegStance;
  onSelect: (value: LegStance) => void;
}

export function StanceSelector({ widget, legStance, onSelect }: StanceSelectorProps) {
  if (!widget.visible) return null;
  return (
    <div
      data-touch-id="btn-stance"
      data-active-stance={legStance}
      {...widgetBoxProps(widget)}
      className="absolute z-20 pointer-events-auto select-none touch-none flex items-stretch bg-[#0A1321]/82 border border-[#2B4E6E]/80 backdrop-blur-md shadow-[0_4px_14px_rgba(5,9,16,0.58)] overflow-hidden"
      onPointerDown={(e) => e.stopPropagation()}
      onPointerUp={(e) => e.stopPropagation()}
    >
      {LEG_STANCE_OPTIONS.map((opt, idx) => {
        const selected = legStance === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            data-stance={opt.value}
            aria-label={`腿姿${opt.label}`}
            aria-pressed={selected}
            className={[
              'flex-1 flex items-center justify-center text-[11px] font-semibold tracking-wider transition-colors',
              idx > 0 ? 'border-l border-[#26425C]/70' : '',
              selected
                ? 'bg-cyan-500/35 text-cyan-100 shadow-[inset_0_0_10px_rgba(56,189,248,0.45)]'
                : 'text-slate-300/85 hover:bg-slate-800/60',
            ].join(' ')}
            onPointerDown={(e) => {
              e.stopPropagation();
              e.preventDefault();
              onSelect(opt.value);
            }}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

interface RuneButtonProps {
  widget: ResolvedTouchWidget;
  binding: RuneBinding;
}

export function RuneButton({ widget, binding }: RuneButtonProps) {
  if (!widget.visible) return null;
  const { progress, flashing, handlers } = binding;
  const { defaultLabel, keyHint } = MOBILE_WIDGET_SPECS[widget.id];
  return (
    <button
      type="button"
      data-touch-id={widget.id}
      data-rune-progress={progress.toFixed(2)}
      {...widgetBoxProps(widget)}
      aria-label={defaultLabel}
      className={[
        'absolute z-20 pointer-events-auto select-none touch-none',
        'flex flex-col items-center justify-center font-semibold border backdrop-blur-md transition-colors',
        progress > 0 || flashing
          ? 'bg-[#5B2A86]/88 border-[#D8B4FE] text-white shadow-[0_0_18px_rgba(192,132,252,0.62)]'
          : 'bg-[#0B1422]/78 border-[#384F70]/80 text-[#E5F2FC] shadow-[0_4px_12px_rgba(5,9,16,0.58)]',
      ].join(' ')}
      {...handlers}
    >
      {progress > 0 && (
        <svg
          className="absolute inset-0.5 w-[calc(100%-4px)] h-[calc(100%-4px)] -rotate-90 pointer-events-none"
          viewBox="0 0 36 36"
        >
          <circle
            cx="18"
            cy="18"
            r="15.5"
            fill="none"
            stroke="rgba(216, 180, 254, 0.25)"
            strokeWidth="2.4"
          />
          <circle
            cx="18"
            cy="18"
            r="15.5"
            fill="none"
            stroke="#E9D5FF"
            strokeWidth="2.8"
            strokeLinecap="round"
            strokeDasharray={`${(progress * 97.39).toFixed(2)} 97.39`}
          />
        </svg>
      )}
      <span style={{ fontSize: `${Math.max(9, Math.round(widget.rect.width * 0.19))}px`, lineHeight: 1.05 }}>
        机关
      </span>
      <span className="font-mono text-[9px] leading-none text-purple-200/85 mt-0.5">{keyHint}</span>
    </button>
  );
}
