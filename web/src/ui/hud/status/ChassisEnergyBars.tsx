import { useI18n } from '@/i18n';
import { computeSlantedPolygon } from '../hudUtils';
import type { chassisEnergyDisplay } from './robotStatus';

interface ChassisEnergyBarsProps {
  energy: ReturnType<typeof chassisEnergyDisplay>;
  expLabel?: string;
}

export function ChassisEnergyBars({ energy, expLabel }: ChassisEnergyBarsProps) {
  const { t } = useI18n();
  const { power, buffer, superCap, cut } = energy;
  return (
    <div className="relative z-[2] ml-[108px] flex w-[320px] flex-col pt-[97px]">
      {cut.remaining > 0.02 && (
        <div className="relative my-[1px] h-[21px] w-full overflow-hidden animate-pulse" style={{ background: 'rgba(84,23,34,0.83)', clipPath: computeSlantedPolygon(7) }} role="alert" data-overpower-strip>
          <div className="h-full bg-[#E53636] transition-[width] duration-75" style={{ width: `${Math.min(100, (cut.remaining / cut.duration) * 100).toFixed(1)}%` }} />
          <span className="absolute inset-0 flex items-center justify-center font-mono text-[12.5px] font-bold text-white drop-shadow">
            {t('web.hud.chassisCutBanner', cut.yellow ? t('web.hud.yellowCutReason') : t('web.hud.overpowerCutReason'), cut.remaining.toFixed(1))}
          </span>
        </div>
      )}

      <div className="grid grid-cols-[1fr_74px] items-center">
        <div className="flex h-[22px] items-center">
          <div className="h-[12px] w-full overflow-hidden" style={{ background: 'rgba(25,58,66,0.78)', clipPath: computeSlantedPolygon(6) }} data-chassis-buffer-bar>
            <div className="h-full transition-[width] duration-100" style={{ width: `${(buffer.ratio * 100).toFixed(1)}%`, background: buffer.color }} data-chassis-buffer-fill />
          </div>
        </div>
        <div className="ml-[7px] font-mono text-[16px] font-bold leading-none whitespace-nowrap" style={{ color: power.over ? '#FF5454' : '#E2FFF9', textShadow: '1px 1.1px 2px rgba(5,8,15,0.88)' }} data-chassis-power-value>
          {Math.round(power.value)} W
        </div>
        {superCap && (
          <>
            <div className="flex h-[22px] items-center">
              <div className="h-[12px] w-full overflow-hidden" style={{ background: 'rgba(23,44,50,0.76)', clipPath: computeSlantedPolygon(6) }} data-supercap-bar>
                <div className="h-full transition-[width] duration-100" style={{ width: `${(superCap.ratio * 100).toFixed(1)}%`, background: '#48E5AA' }} data-supercap-fill />
              </div>
            </div>
            <div className="ml-[7px] font-mono text-[16px] font-bold leading-none whitespace-nowrap" style={{ color: '#82F7C5', textShadow: '1px 1.1px 2px rgba(5,8,15,0.88)' }} data-supercap-value>
              {superCap.joules} J
            </div>
          </>
        )}
      </div>

      <div className="flex h-[25px] items-center gap-[14px]">
        {expLabel !== undefined && <span className="text-[14px] font-bold leading-none whitespace-nowrap text-[#FFDB87]" style={{ textShadow: '1px 1.1px 2px rgba(5,8,15,0.90)' }}>{expLabel}</span>}
        <span className="text-[14px] font-semibold leading-none whitespace-nowrap text-[#C2E6FA]" style={{ textShadow: '1px 1.1px 2px rgba(5,8,15,0.90)' }}>
          {t('web.hud.chassisPowerLimitW', Math.round(power.limit))}
        </span>
      </div>
    </div>
  );
}
