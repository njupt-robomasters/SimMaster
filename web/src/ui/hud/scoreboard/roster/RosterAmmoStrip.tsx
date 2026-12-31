import type { RosterSlotMeta } from '../../hudUtils';
import { rosterAmmoGeometry } from './rosterGeometry';
import type { RosterAmmoState } from './rosterState';

interface AmmoStripProps {
  meta: RosterSlotMeta;
  mirrorRight: boolean;
  ammo: RosterAmmoState;
}

function gradientIds(robotId: number) {
  const ammoFillGradId = `rc-ammo-fill-${robotId}`;
  const ammoStrokeGradId = `rc-ammo-stroke-${robotId}`;
  return { ammoFillGradId, ammoStrokeGradId };
}

export function AmmoGradients({ meta, mirrorRight, ammo }: AmmoStripProps) {
  const { ammoFillGradId, ammoStrokeGradId } = gradientIds(meta.robotId);
  const { showNoFire } = ammo;
  const ammoAccentColor = meta.team === 'red' ? '#B83B40' : '#2596CC';
  const ammoFillTipColor = showNoFire ? '#10161E' : meta.team === 'red' ? '#1E1418' : '#101C26';
  const ammoStrokeMaxOpacity = showNoFire ? '0.36' : '0.62';
  const ammoStrokeMidOpacity = showNoFire ? '0.22' : '0.42';
  const ammoStrokeLowOpacity = showNoFire ? '0.08' : '0.12';
  return (
    <>
      <linearGradient
        id={ammoFillGradId}
        x1={!mirrorRight ? '0' : '1'}
        y1="0"
        x2={!mirrorRight ? '1' : '0'}
        y2="0"
      >
        <stop offset="0%" stopColor="#10161E" stopOpacity="0" />
        <stop offset="30%" stopColor="#10161E" stopOpacity="0.30" />
        <stop offset="72%" stopColor="#10161E" stopOpacity="0.56" />
        <stop offset="100%" stopColor={ammoFillTipColor} stopOpacity="0.68" />
      </linearGradient>
      <linearGradient
        id={ammoStrokeGradId}
        x1={!mirrorRight ? '0' : '1'}
        y1="0"
        x2={!mirrorRight ? '1' : '0'}
        y2="0"
      >
        <stop offset="0%" stopColor={ammoAccentColor} stopOpacity="0" />
        <stop offset="35%" stopColor={ammoAccentColor} stopOpacity={ammoStrokeLowOpacity} />
        <stop offset="75%" stopColor={ammoAccentColor} stopOpacity={ammoStrokeMidOpacity} />
        <stop offset="100%" stopColor={ammoAccentColor} stopOpacity={ammoStrokeMaxOpacity} />
      </linearGradient>
    </>
  );
}

export function RosterAmmoStrip({ meta, mirrorRight, ammo }: AmmoStripProps) {
  const { ammoFillGradId, ammoStrokeGradId } = gradientIds(meta.robotId);
  const { points, ammoBracketPath, ammoInnerLeft, ammoMidY } = rosterAmmoGeometry(mirrorRight);
  const { value, showNoFire } = ammo;
  const isHero = meta.slotNumber === 1;
  const ammoColor = value < 0 ? '#FF6B70' : showNoFire ? '#C6CFD9' : '#F2F6FA';
  return (
    <g data-roster-ammo-bar={meta.robotId}>
      <polygon
        points={points}
        fill={`url(#${ammoFillGradId})`}
        stroke="none"
        data-ammo-bg-fill={meta.team}
      />
      <path
        d={ammoBracketPath}
        fill="none"
        stroke={`url(#${ammoStrokeGradId})`}
        strokeWidth="0.9"
        strokeLinecap="round"
        strokeLinejoin="round"
        data-ammo-bracket={meta.team}
      />

      {showNoFire && (
        <g
          transform={`translate(${ammoInnerLeft + 8.5}, ${ammoMidY})`}
          data-ammo-nofire="true"
        >
          <circle cx="0" cy="0" r="4.6" fill="rgba(217,69,69,0.16)" stroke="#D94545" strokeWidth="1.35" />
          <line x1="-3.1" y1="-3.1" x2="3.1" y2="3.1" stroke="#D94545" strokeWidth="1.4" strokeLinecap="round" />
        </g>
      )}

      {isHero ? (
        <g
          transform={`translate(${ammoInnerLeft + (showNoFire ? 21.5 : 13.5)}, ${ammoMidY})`}
          data-ammo-icon="42mm"
        >
          <circle
            cx="0"
            cy="0"
            r="5.3"
            fill="rgba(230,211,163,0.15)"
            stroke="#E6D3A3"
            strokeWidth="1.2"
          />
          <text
            x="0"
            y="0.4"
            textAnchor="middle"
            dominantBaseline="central"
            fill="#F3E2B8"
            fontSize="7.4"
            fontWeight="900"
            fontFamily='"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif'
          >
            R
          </text>
        </g>
      ) : (
        <g
          transform={`translate(${ammoInnerLeft + (showNoFire ? 15.8 : 7.8)}, ${ammoMidY - 5.5})`}
          data-ammo-icon="17mm"
        >
          {[0, 4, 8].map((dy) => (
            <g key={dy} transform={`translate(0, ${dy})`}>
              <rect x="0" y="0.4" width="2.2" height="2.4" rx="0.3" fill="#CBD4DE" />
              <path d="M 3 0.4 H 8.8 L 11.6 1.6 L 8.8 2.8 H 3 Z" fill="#E8EDF2" />
            </g>
          ))}
        </g>
      )}

      <text
        x={showNoFire ? ammoInnerLeft + 47 : ammoInnerLeft + 43.5}
        y={ammoMidY + 0.3}
        textAnchor="middle"
        dominantBaseline="central"
        fill={ammoColor}
        fontSize="11.4"
        fontWeight="700"
        fontFamily='"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif'
        style={{ fontVariantNumeric: 'tabular-nums' }}
      >
        {String(value)}
      </text>
    </g>
  );
}
