import type { PointerEvent, MouseEvent } from 'react';
import type { SupportedLanguage } from '@/i18n';
import type { FirmwareControls, FirmwareRemoteControl } from '@/sim/types';
import { MODE_X, SVG_HEIGHT, SVG_WIDTH, WHEEL_CENTER_X } from './remoteGeometry';
import { VT13_ACTIVE, VT13_LOCKED, Vt13Housing, Vt13ModeSwitch, Vt13Stick } from './Vt13Hardware';
import type { ButtonKey, RemoteControls } from './useVt13Input';

const VT13_ACTIVE_FILL = '#136762';
const VT13_LOCKED_FILL = '#AA5F1B';

interface Vt13RemoteProps {
  uid: string;
  labels?: FirmwareControls['vt13'];
  language: SupportedLanguage;
  controls: RemoteControls;
}

export function Vt13Remote({ uid, labels, language, controls }: Vt13RemoteProps) {
  const { vt13State, latched, svgRef, handleSvgPointerMove, finishSvgDrag } = controls;
  const wheelThumbX = WHEEL_CENTER_X + vt13State.wheel * 36 - 8;

  function buttonProps(key: ButtonKey, name: string) {
    const release = (e: PointerEvent<SVGGElement>) => controls.releaseButton(key, e);
    return {
      'data-vt13-control': name,
      'data-vt13-active': vt13State[key] ? 'true' : undefined,
      'data-vt13-latched': latched[key] ? 'true' : undefined,
      className: 'cursor-pointer',
      onPointerDown: (e: PointerEvent<SVGGElement>) => controls.pressButton(key, e),
      onPointerUp: release,
      onPointerCancel: release,
      onContextMenu: (e: MouseEvent<SVGGElement>) => e.preventDefault(),
    };
  }

  function buttonFill(key: ButtonKey) {
    if (latched[key]) return VT13_LOCKED_FILL;
    return vt13State[key] ? VT13_ACTIVE_FILL : `url(#${uid}-button)`;
  }

  function buttonStroke(key: ButtonKey) {
    if (latched[key]) return VT13_LOCKED;
    if (vt13State[key]) return VT13_ACTIVE;
    return key === 'trigger' ? '#101721' : 'none';
  }

  const caption = (id: FirmwareRemoteControl, x: number, y: number, width: number) => {
    const text = labels?.[id]?.[language];
    if (!text) return null;
    // Restrict long custom labels to their own region without resizing the physical hit targets.
    const fit = text.length * (language === 'zh-CN' ? 12 : 7) > width;
    return (
      <text data-vt13-label={id} x={x} y={y} textAnchor="middle" pointerEvents="none"
        fill="#BFE5EE" fontSize="12" fontWeight="500"
        textLength={fit ? width : undefined} lengthAdjust="spacingAndGlyphs">
        {text}
      </text>
    );
  };

  return (
    <svg
      ref={svgRef}
      viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`}
      className="block w-full h-auto touch-none"
      data-vt13-svg
      onPointerMove={handleSvgPointerMove}
      onPointerUp={finishSvgDrag}
      onPointerCancel={finishSvgDrag}
      onContextMenu={(e) => e.preventDefault()}
    >
      <Vt13Housing uid={uid} />
      <g
        data-vt13-control="wheel_track"
        data-vt13-latched={latched.wheel ? 'true' : undefined}
        className="cursor-ew-resize"
        onPointerDown={(e) => controls.beginAxisDrag('wheel', e)}
        onWheel={controls.handleWheelScroll}
        onDoubleClick={controls.resetWheel}
        onContextMenu={(e) => e.preventDefault()}
      >
        <rect
          x="42"
          y="2"
          width="100"
          height="24"
          rx="9"
          fill={`url(#${uid}-metal)`}
          stroke={latched.wheel ? VT13_LOCKED : '#0b1119'}
          strokeWidth="2"
        />
        <rect x="45" y="3" width="94" height="21" rx="7" fill={`url(#${uid}-knurl)`} />
        <rect
          x={wheelThumbX}
          y="4"
          width="16"
          height="19"
          rx="6"
          fill={latched.wheel ? VT13_LOCKED : vt13State.wheel !== 0 ? '#00D4FF' : VT13_ACTIVE}
          fillOpacity={latched.wheel || vt13State.wheel !== 0 ? 0.92 : 0.65}
          stroke={latched.wheel ? '#FFF2D6' : '#E6FAFF'}
          strokeOpacity="0.7"
          strokeWidth="1"
          pointerEvents="none"
        />
      </g>

      <g {...buttonProps('trigger', 'btn_Trigger')}>
        <rect
          x="290"
          y="2"
          width="100"
          height="24"
          rx="10"
          fill={buttonFill('trigger')}
          stroke={buttonStroke('trigger')}
          strokeWidth="2"
        />
        <text
          x={labels?.trigger ? 316 : 340}
          y="18"
          fontSize={labels?.trigger ? 11.5 : 13.5}
          fontWeight="600"
          fill={vt13State.trigger || latched.trigger ? '#FFFFFF' : '#E3EBF2'}
          textAnchor="middle"
          pointerEvents="none"
        >
          Trigger
        </text>
        {caption('trigger', 363, 18, 44)}
      </g>

      {/* Sculpted Soft-Touch Chassis Frame */}
      <use href={`#${uid}-contour`} y="4" fill="#0d131b" stroke="#111823" strokeWidth="4" />
      <use href={`#${uid}-contour`} fill={`url(#${uid}-shell)`} stroke="#4c5566" strokeWidth="2.5" />
      <use href={`#${uid}-contour`} fill={`url(#${uid}-side)`} stroke="#4c5566" strokeWidth="1" />

      <g {...buttonProps('fn1', 'btn_Fn1')}>
        <g filter={`url(#${uid}-shade)`}>
          <circle cx="46" cy="55" r="15" fill={`url(#${uid}-lip)`} />
          <circle cx="46" cy="55" r="13" fill={`url(#${uid}-metal)`} />
        </g>
        <circle
          cx="46"
          cy="55"
          r="12.2"
          fill={buttonFill('fn1')}
          stroke={buttonStroke('fn1')}
          strokeWidth={vt13State.fn1 || latched.fn1 ? '1.6' : '0'}
        />
        <text
          x="46"
          y="59"
          fontSize="10.5"
          fontWeight="600"
          fill={vt13State.fn1 || latched.fn1 ? '#FFFFFF' : '#E3EBF2'}
          textAnchor="middle"
          pointerEvents="none"
        >
          Fn
        </text>
      </g>

      <g {...buttonProps('fn2', 'btn_Fn2')}>
        <g filter={`url(#${uid}-shade)`}>
          <circle cx="386" cy="55" r="15" fill={`url(#${uid}-lip)`} />
          <circle cx="386" cy="55" r="13" fill={`url(#${uid}-metal)`} />
        </g>
        <circle
          cx="386"
          cy="55"
          r="12.2"
          fill={buttonFill('fn2')}
          stroke={buttonStroke('fn2')}
          strokeWidth={vt13State.fn2 || latched.fn2 ? '1.6' : '0'}
        />
        <g
          transform="translate(378 46.5) scale(.8)"
          fill="none"
          stroke={vt13State.fn2 || latched.fn2 ? '#FFFFFF' : '#E3EBF2'}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.5"
          pointerEvents="none"
        >
          <path d="M3 7h2.5l1.2-2h6.6l1.2 2H17a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 17 16H3a1.5 1.5 0 0 1-1.5-1.5v-6A1.5 1.5 0 0 1 3 7z" />
          <circle cx="10" cy="11.3" r="2.7" />
        </g>
      </g>

      <Vt13Stick
        uid={uid} side="left" x={vt13State.leftX} y={vt13State.leftY}
        latched={latched.left} onPointerDown={(e) => controls.beginAxisDrag('left', e)}
      />
      <Vt13Stick
        uid={uid} side="right" x={vt13State.rightX} y={vt13State.rightY}
        latched={latched.right} onPointerDown={(e) => controls.beginAxisDrag('right', e)}
      />

      {/* Engraved Center Faceplate Wordmark */}
      <text
        x="216"
        y="104"
        fontSize="13"
        fontWeight="700"
        letterSpacing="1.8"
        fill="#AEBDCB"
        textAnchor="middle"
        pointerEvents="none"
      >
        VT13
      </text>

      <g {...buttonProps('pause', 'btn_Pause')}>
        <g filter={`url(#${uid}-shade)`}>
          <circle cx="137" cy="204" r="20.5" fill={`url(#${uid}-lip)`} />
          <circle cx="137" cy="204" r="18" fill={`url(#${uid}-metal)`} />
        </g>
        <circle
          cx="137"
          cy="204"
          r="17"
          fill={buttonFill('pause')}
          stroke={buttonStroke('pause')}
          strokeWidth={vt13State.pause || latched.pause ? '1.8' : '0'}
        />
        <path
          d="M133 197v14M141 197v14"
          stroke={vt13State.pause || latched.pause ? '#FFFFFF' : '#E7EDF4'}
          strokeLinecap="round"
          strokeWidth="3.8"
          pointerEvents="none"
        />
      </g>

      {/* Lower-Right Power Button */}
      <g
        data-vt13-control="btn_power"
        className="cursor-pointer"
        onClick={controls.handlePowerToggle}
        onContextMenu={(e) => e.preventDefault()}
      >
        <g filter={`url(#${uid}-shade)`}>
          <circle cx="294" cy="204" r="20.5" fill={`url(#${uid}-lip)`} />
          <circle cx="294" cy="204" r="18" fill={`url(#${uid}-metal)`} />
        </g>
        <circle
          cx="294"
          cy="204"
          r="17"
          fill={vt13State.power ? VT13_ACTIVE_FILL : `url(#${uid}-button)`}
          stroke={vt13State.power ? VT13_ACTIVE : 'none'}
          strokeWidth={vt13State.power ? '1.6' : '0'}
        />
        <path
          d="M294 194v10M288.3 197.7a8.6 8.6 0 1 0 11.4 0"
          fill="none"
          stroke={vt13State.power ? '#C8F7EC' : '#8FA3B8'}
          strokeWidth="2.3"
          strokeLinecap="round"
          pointerEvents="none"
        />
      </g>

      <Vt13ModeSwitch value={vt13State.modeSwitch} onDrag={controls.beginModeDrag} />

      {/* 4 Hardware Status LEDs on Faceplate (all 4 lit when powered ON, dark when powered OFF) */}
      <g stroke="#111821" strokeWidth="2" pointerEvents="none" data-vt13-leds>
        {[189, 207, 225, 243].map((cx, idx) => {
          const lit = vt13State.power && Boolean(vt13State.leds[idx]);
          return (
            <circle
              key={cx}
              cx={cx}
              cy="237"
              r="3.6"
              data-vt13-led={idx}
              data-vt13-led-lit={lit ? 'true' : 'false'}
              fill={lit ? '#5AF0C8' : '#0c141d'}
            />
          );
        })}
      </g>

      <g pointerEvents="none" data-vt13-labels>
        {caption('wheel', 92, 38, 86)}
        {caption('fn1', 42, 85, 34)}
        {caption('fn2', 390, 85, 34)}
        {caption('leftStick', 120, 175, 72)}
        {caption('rightStick', 312, 175, 72)}
        {caption('pause', 73, 209, 76)}
        {caption('C', MODE_X.C, 166, 29)}
        {caption('N', MODE_X.N, 166, 29)}
        {caption('S', MODE_X.S, 166, 29)}
      </g>

      {/* Sculpted Lower Grip & Lanyard Recesses */}
      <g stroke="#515f6e" strokeWidth="0.9" fill="#0d131c" pointerEvents="none">
        <rect x="146" y="267" width="34" height="3" rx="1.5" />
        <rect x="252" y="267" width="34" height="3" rx="1.5" />
        <rect x="208" y="266" width="16" height="5" rx="2.5" />
      </g>
    </svg>
  );
}
