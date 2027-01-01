import type { InputAdapter } from '@/input/InputAdapter';
import { OCTAGON_CLIP, widgetBoxProps, type ResolvedTouchWidget } from './touchViewport';
import { useAimPad, useMoveStick, type StickMode } from './useTouchAxes';

function buildArcPath(
  cx: number,
  cy: number,
  r: number,
  startAngleRad: number,
  endAngleRad: number,
): string {
  const x1 = cx + Math.cos(startAngleRad) * r;
  const y1 = cy + Math.sin(startAngleRad) * r;
  const x2 = cx + Math.cos(endAngleRad) * r;
  const y2 = cy + Math.sin(endAngleRad) * r;
  const largeArc = Math.abs(endAngleRad - startAngleRad) > Math.PI ? 1 : 0;
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r.toFixed(2)} ${r.toFixed(2)} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
}

interface AxisProps {
  widget: ResolvedTouchWidget;
  inputAdapter: InputAdapter;
}

interface MoveStickProps extends AxisProps {
  mode: StickMode;
  deadzone: number;
}

export function MoveStick({ widget, inputAdapter, mode, deadzone }: MoveStickProps) {
  const { stickUi, handlers } = useMoveStick(inputAdapter, mode, deadzone, widget.rect);
  if (!widget.visible) return null;
  const knobSize = Math.max(30, Math.round(widget.rect.width * 0.38));
  const deadzonePct = Math.round(deadzone * 72);
  const arcHalfSpread = 0.62;

  return (
    <div
      data-touch-id="move-stick"
      data-stick-active={stickUi.active ? 'true' : 'false'}
      data-stick-vx={stickUi.vx.toFixed(3)}
      data-stick-vy={stickUi.vy.toFixed(3)}
      {...widgetBoxProps(widget)}
      className="absolute z-20 pointer-events-auto touch-none"
      {...handlers}
    >
      <div
        style={{
          transform: `translate(${stickUi.originOffsetX.toFixed(1)}px, ${stickUi.originOffsetY.toFixed(1)}px)`,
        }}
        className="relative w-full h-full flex items-center justify-center"
      >
        <svg
          viewBox="0 0 120 120"
          className="absolute inset-0 w-full h-full pointer-events-none overflow-visible"
        >
          <circle
            cx="60"
            cy="60"
            r="55"
            fill={stickUi.active ? 'rgba(6, 22, 38, 0.62)' : 'rgba(8, 15, 25, 0.50)'}
            stroke={stickUi.active ? 'rgba(56, 189, 248, 0.62)' : 'rgba(84, 130, 170, 0.40)'}
            strokeWidth="1.6"
          />
          <circle
            cx="60"
            cy="60"
            r="43"
            fill="none"
            stroke="rgba(125, 211, 252, 0.16)"
            strokeWidth="1"
            strokeDasharray="4 4"
          />
          <circle
            cx="60"
            cy="60"
            r={Math.max(6, Math.round(deadzonePct * 0.55))}
            fill="none"
            stroke="rgba(148, 197, 232, 0.22)"
            strokeWidth="0.9"
          />
          <line x1="60" y1="6" x2="60" y2="14" stroke="rgba(125, 211, 252, 0.55)" strokeWidth="1.8" />
          <line x1="60" y1="106" x2="60" y2="114" stroke="rgba(125, 211, 252, 0.45)" strokeWidth="1.8" />
          <line x1="6" y1="60" x2="14" y2="60" stroke="rgba(125, 211, 252, 0.45)" strokeWidth="1.8" />
          <line x1="106" y1="60" x2="114" y2="60" stroke="rgba(125, 211, 252, 0.45)" strokeWidth="1.8" />

          {stickUi.active && !stickUi.inDeadzone && stickUi.magnitude > 0.01 && (
            <g data-stick-direction-ring="active">
              <path
                d={buildArcPath(
                  60,
                  60,
                  55,
                  stickUi.angleRad - arcHalfSpread,
                  stickUi.angleRad + arcHalfSpread,
                )}
                fill="none"
                stroke="rgba(56, 189, 248, 0.35)"
                strokeWidth="7"
                strokeLinecap="round"
              />
              <path
                d={buildArcPath(
                  60,
                  60,
                  55,
                  stickUi.angleRad - arcHalfSpread * 0.85,
                  stickUi.angleRad + arcHalfSpread * 0.85,
                )}
                fill="none"
                stroke="#5CE1FF"
                strokeWidth="3.2"
                strokeLinecap="round"
                strokeOpacity={Math.min(1, 0.45 + stickUi.magnitude * 0.55)}
              />
            </g>
          )}
        </svg>

        <div
          style={{
            width: `${knobSize}px`,
            height: `${knobSize}px`,
            clipPath: OCTAGON_CLIP,
            transform: `translate(${stickUi.clampedDx.toFixed(1)}px, ${stickUi.clampedDy.toFixed(1)}px)`,
          }}
          className={[
            'pointer-events-none flex items-center justify-center border transition-colors duration-75',
            stickUi.active
              ? 'bg-[#0C3650]/90 border-[#67E8F9] shadow-[0_0_18px_rgba(56,189,248,0.65)]'
              : 'bg-[#132236]/82 border-[#5D8AB0]/70 shadow-[0_2px_10px_rgba(0,0,0,0.55)]',
          ].join(' ')}
        >
          <div
            className={[
              'w-2.5 h-2.5 rotate-45 border',
              stickUi.active
                ? 'bg-cyan-300 border-white'
                : 'bg-cyan-400/45 border-cyan-200/50',
            ].join(' ')}
          />
        </div>
      </div>
    </div>
  );
}

interface AimPadProps extends AxisProps {
  sensitivity: number;
}

export function AimPad({ widget, inputAdapter, sensitivity }: AimPadProps) {
  const { aimActive, handlers } = useAimPad(inputAdapter, sensitivity);
  if (!widget.visible) return null;

  return (
    <div
      data-touch-id="aim-pad"
      data-aim-active={aimActive ? 'true' : 'false'}
      {...widgetBoxProps(widget)}
      className={[
        'absolute z-10 pointer-events-auto touch-none border backdrop-blur-[2px]',
        'flex flex-col items-center justify-center transition-colors duration-100',
        aimActive
          ? 'bg-[#082438]/48 border-[#38BDF8]/80 shadow-[inset_0_0_18px_rgba(56,189,248,0.22)]'
          : 'bg-[#08111E]/28 border-[#2E4F6E]/45',
      ].join(' ')}
      {...handlers}
    >
      <span className="absolute top-1.5 left-1.5 w-2.5 h-2.5 border-t border-l border-cyan-300/60 pointer-events-none" />
      <span className="absolute bottom-1.5 right-1.5 w-2.5 h-2.5 border-b border-r border-cyan-300/60 pointer-events-none" />

      <svg
        width="26"
        height="26"
        viewBox="0 0 26 26"
        className="pointer-events-none opacity-75"
        aria-hidden="true"
      >
        <circle
          cx="13"
          cy="13"
          r="9"
          fill="none"
          stroke={aimActive ? '#67E8F9' : '#7BA4C7'}
          strokeWidth="1.2"
          strokeDasharray="3 3"
        />
        <line x1="13" y1="2" x2="13" y2="6" stroke="#67E8F9" strokeWidth="1.2" />
        <line x1="13" y1="20" x2="13" y2="24" stroke="#67E8F9" strokeWidth="1.2" />
        <line x1="2" y1="13" x2="6" y2="13" stroke="#67E8F9" strokeWidth="1.2" />
        <line x1="20" y1="13" x2="24" y2="13" stroke="#67E8F9" strokeWidth="1.2" />
        <circle cx="13" cy="13" r="1.8" fill={aimActive ? '#67E8F9' : '#94B8D8'} />
      </svg>
      <span
        className={`mt-1 text-[10px] tracking-widest pointer-events-none transition-opacity ${
          aimActive ? 'text-cyan-200/90 opacity-90' : 'text-slate-300/65 opacity-70'
        }`}
      >
        滑动瞄准
      </span>
    </div>
  );
}
