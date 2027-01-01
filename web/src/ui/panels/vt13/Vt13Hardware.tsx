import type { PointerEventHandler } from 'react';
import type { Vt13ControlState } from '@/store/types';
import { MODE_X, STICK_CENTERS } from './remoteGeometry';
import type { RemoteControls } from './useVt13Input';

export const VT13_ACTIVE = '#71F5DD';
export const VT13_LOCKED = '#FFBD58';

export function Vt13Housing({ uid }: { uid: string }) {
  const contourPath =
    'M44 24 H388 Q414 24 414 50 V210 Q414 280 345 280 H87 Q18 280 18 210 V50 Q18 24 44 24 Z';
  return (
    <>
      <defs>
        <radialGradient id={`${uid}-shell`} cx="50%" cy="8%" r="100%">
          <stop stopColor="#3c434f" />
          <stop offset="45%" stopColor="#2c323c" />
          <stop offset="100%" stopColor="#20252e" />
        </radialGradient>
        <linearGradient id={`${uid}-side`}>
          <stop stopColor="#070c15" stopOpacity="0.38" />
          <stop offset="5%" stopColor="#171d28" stopOpacity="0.09" />
          <stop offset="35%" stopColor="#bbcbd8" stopOpacity="0.02" />
          <stop offset="65%" stopColor="#bbcbd8" stopOpacity="0.02" />
          <stop offset="95%" stopColor="#171d28" stopOpacity="0.09" />
          <stop offset="100%" stopColor="#070c15" stopOpacity="0.38" />
        </linearGradient>
        <linearGradient id={`${uid}-metal`} x2="0" y2="1">
          <stop stopColor="#96a5b6" />
          <stop offset="14%" stopColor="#556173" />
          <stop offset="62%" stopColor="#252d38" />
          <stop offset="100%" stopColor="#111721" />
        </linearGradient>
        <linearGradient id={`${uid}-button`} x2="0" y2="1">
          <stop stopColor="#3a414f" />
          <stop offset="65%" stopColor="#232832" />
          <stop offset="100%" stopColor="#191d25" />
        </linearGradient>
        <linearGradient id={`${uid}-lip`} x2="0" y2="1">
          <stop stopColor="#090e16" />
          <stop offset="62%" stopColor="#1c222c" />
          <stop offset="100%" stopColor="#6c7b8a" />
        </linearGradient>
        <radialGradient id={`${uid}-well`} cx="50%" cy="62%" r="62%">
          <stop stopColor="#121925" />
          <stop offset="54%" stopColor="#1b2430" />
          <stop offset="86%" stopColor="#0f151f" />
          <stop offset="100%" stopColor="#060a10" />
        </radialGradient>
        <radialGradient id={`${uid}-thumb`} cx="42%" cy="35%" r="65%">
          <stop stopColor="#465262" />
          <stop offset="55%" stopColor="#1d2530" />
          <stop offset="100%" stopColor="#0c1118" />
        </radialGradient>
        <pattern id={`${uid}-knurl`} width="6" height="26" patternUnits="userSpaceOnUse">
          <path d="M1 0v26" stroke="#070d14" strokeWidth="2" />
          <path d="M3 0v26" stroke="#9eaebe" strokeOpacity="0.6" />
        </pattern>
        <filter id={`${uid}-shade`} x="-35%" y="-35%" width="170%" height="180%">
          <feDropShadow dx="0" dy="3" stdDeviation="3" floodColor="#040910" floodOpacity="0.78" />
        </filter>
        <path id={`${uid}-contour`} d={contourPath} />
      </defs>

      {/* Folded Center Antenna & Shoulder Housing */}
      <rect
        x="177"
        y="8"
        width="78"
        height="29"
        rx="7"
        fill={`url(#${uid}-metal)`}
        stroke="#121924"
        strokeWidth="2"
      />
      <rect
        x="168"
        y="17"
        width="96"
        height="20"
        rx="5"
        fill={`url(#${uid}-button)`}
        stroke="#141922"
      />
      <path d="M46 47V20H140V34M292 34V20H386V47" fill="#171f29" />
    </>
  );
}

interface StickProps {
  uid: string;
  side: keyof typeof STICK_CENTERS;
  x: number;
  y: number;
  latched: boolean;
  onPointerDown: PointerEventHandler<SVGCircleElement>;
}

export function Vt13Stick({ uid, side, x, y, latched, onPointerDown }: StickProps) {
  const center = STICK_CENTERS[side];
  const knobX = center.x + x * center.r;
  const knobY = center.y - y * center.r;
  return (
    <g>
      <circle cx={center.x} cy={center.y} r="59" fill={`url(#${uid}-lip)`} />
      <circle
        cx={center.x}
        cy={center.y}
        r="56.5"
        fill={`url(#${uid}-well)`}
        stroke="#080e17"
        strokeWidth="1.5"
      />
      <circle
        cx={center.x}
        cy={center.y}
        r="51"
        fill="none"
        stroke="#3b4858"
        strokeWidth="1.2"
      />
      {/* Interactive hit dome */}
      <circle
        cx={center.x}
        cy={center.y}
        r="58"
        fill="transparent"
        data-vt13-control={`stick_${side}`}
        data-vt13-latched={latched ? 'true' : undefined}
        className="cursor-grab active:cursor-grabbing"
        onPointerDown={onPointerDown}
      />
      {/* Realistic 3D thumbstick cap */}
      <g filter={`url(#${uid}-shade)`} pointerEvents="none">
        <circle
          cx={knobX}
          cy={knobY}
          r="17"
          fill={latched ? VT13_LOCKED : '#8FA1B4'}
          stroke={latched ? '#FFE0B5' : '#C5D3E0'}
          strokeWidth="1.2"
        />
        <circle cx={knobX} cy={knobY} r="12.5" fill={`url(#${uid}-thumb)`} />
        <circle
          cx={knobX}
          cy={knobY}
          r="3.2"
          fill={latched ? VT13_LOCKED : VT13_ACTIVE}
        />
      </g>
    </g>
  );
}

export function Vt13ModeSwitch({ value, onDrag }: {
  value: Vt13ControlState['modeSwitch'];
  onDrag: RemoteControls['beginModeDrag'];
}) {
  const modeKnobX = MODE_X[value] - 13;
  return (
    <>
      <g fontSize="13" fontWeight="600" textAnchor="middle" pointerEvents="none">
        <text x="184" y="184" fill={value === 'C' ? VT13_ACTIVE : '#C5D3E0'}>
          C
        </text>
        <text x="216" y="184" fill={value === 'N' ? VT13_ACTIVE : '#C5D3E0'}>
          N
        </text>
        <text x="248" y="184" fill={value === 'S' ? VT13_ACTIVE : '#C5D3E0'}>
          S
        </text>
      </g>
      <rect
        x="167"
        y="191.5"
        width="98"
        height="25"
        rx="12.5"
        fill="#0b1018"
        stroke="#566472"
        strokeWidth="1.5"
      />
      <rect
        x={modeKnobX}
        y="194"
        width="26"
        height="20"
        rx="10"
        fill="#00B4D8"
        stroke="#D9F6FF"
        strokeWidth="1.4"
        pointerEvents="none"
      />
      {(['C', 'N', 'S'] as const).map((mode, index) => (
        <rect
          key={mode}
          x={[167, 199.67, 232.33][index]}
          y="174"
          width={mode === 'N' ? 32.66 : 32.67}
          height="44"
          fill="transparent"
          data-vt13-control={`mode_${mode}`}
          className="cursor-pointer"
          onPointerDown={(e) => onDrag(mode, e)}
        />
      ))}
    </>
  );
}
