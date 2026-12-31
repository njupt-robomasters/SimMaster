import { Sliders } from 'lucide-react';
import type { ControlSource } from '@/contracts';
import { useI18n } from '@/i18n';
import type { AutoAimMode } from '@/sim/types';
import { TacticalNumberSlider } from '@/ui/common/TacticalNumberSlider';
import { NativeSegmentedSelector, TacticalToggleSwitch } from '../arenaTheme';
import { useRobotParameters, type RobotParameterOptions } from './useRobotParameters';

const DISPERSION_VALUE_WIDTH = { 'zh-CN': 'w-[120px]', 'en-US': 'w-[140px]' };

type ParameterEditor = ReturnType<typeof useRobotParameters>;
type ChassisProps = Pick<ParameterEditor, 'params' | 'patchParams'> & { disabled?: boolean };

function CardHeader({ title, onReset }: { title: string; onReset: () => void }) {
  const { t } = useI18n();
  return (
    <div className="flex items-center justify-between">
      <span className="text-[11.5px] font-semibold text-[#EEF4FC]">{title}</span>
      <button
        type="button"
        onClick={onReset}
        className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer"
      >
        {t('settings.Defaults')}
      </button>
    </div>
  );
}

function FrictionSlider({ params, patchParams, disabled }: ChassisProps) {
  const { t } = useI18n();
  return (
    <TacticalNumberSlider
      label={t('globalTopChrome.WheelFriction')}
      labelClassName="!w-[76px]"
      min={0.01}
      max={3.0}
      step={0.05}
      precision={2}
      unit="μ"
      value={params.wheelFriction}
      disabled={disabled}
      onChange={(wheelFriction) => patchParams({ wheelFriction })}
    />
  );
}

function PowerSwitches({ params, patchParams, disabled }: ChassisProps) {
  const { t } = useI18n();
  return (
    <div className="pt-0.5 space-y-0.5">
      <TacticalToggleSwitch
        disabled={disabled}
        title={t('globalTopChrome.SuperCap')}
        compact
        checked={params.superCapEnabled}
        onChange={(superCapEnabled) => patchParams({ superCapEnabled })}
      />
      <TacticalToggleSwitch
        disabled={disabled}
        title={t('globalTopChrome.UnlimitedPower')}
        compact
        checked={params.chassisUnlimitedPower}
        onChange={(chassisUnlimitedPower) => patchParams({ chassisUnlimitedPower })}
      />
    </div>
  );
}

function SpreadSliders({ params, patchParams, launcher }: Pick<ParameterEditor, 'params' | 'patchParams' | 'launcher'>) {
  const { t, language } = useI18n();
  return (
    <>
      <TacticalNumberSlider
        label={t('globalTopChrome.SpeedRange')}
        labelClassName="!w-[76px]"
        min={0}
        max={5}
        step={0.1}
        precision={1}
        unit="m/s"
        value={params[launcher.range]}
        onChange={(width) => patchParams({ [launcher.range]: width })}
      />
      <TacticalNumberSlider
        label={t('globalTopChrome.Dispersion')}
        labelClassName="!w-[76px]"
        valueBoxClassName={DISPERSION_VALUE_WIDTH[language]}
        min={0}
        max={20}
        step={1}
        precision={0}
        value={params.dispersionDistanceM}
        formatDisplayValue={(v) => (v <= 0 ? t('globalTopChrome.NoSpread') : t('globalTopChrome.SmallPlateDistance', Math.round(v)))}
        onChange={(dispersionDistanceM) => patchParams({ dispersionDistanceM })}
      />
    </>
  );
}

function DirectCards({ editor, hasJumpCap }: { editor: ParameterEditor; hasJumpCap: boolean }) {
  const { t } = useI18n();
  const { params, patchParams, launcher, readOnlyParams, resetDriveParams, resetLauncherParams, resetAimParams } = editor;
  return (
    <fieldset disabled={readOnlyParams} className="min-w-0 space-y-2 disabled:opacity-60">
      {/* Card 1: 直控运动 */}
      <div
        className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5"
        data-sim-card="drive"
      >
        <CardHeader title={t('globalTopChrome.DirectControl')} onReset={resetDriveParams} />
        <TacticalNumberSlider
          label={t('globalTopChrome.MaxSpeed')}
          labelClassName="!w-[76px]"
          min={0.5}
          max={6.0}
          step={0.1}
          precision={1}
          unit="m/s"
          value={params.directControlMoveSpeedMps}
          onChange={(directControlMoveSpeedMps) => patchParams({ directControlMoveSpeedMps })}
        />
        <TacticalNumberSlider
          label={t('globalTopChrome.SpinRate')}
          labelClassName="!w-[76px]"
          min={0}
          max={25}
          step={0.5}
          precision={1}
          unit="rad/s"
          value={params.directControlSpinRateRadS}
          onChange={(directControlSpinRateRadS) => patchParams({ directControlSpinRateRadS })}
        />
        <TacticalNumberSlider
          label={t('globalTopChrome.MoveAccel')}
          labelClassName="!w-[76px]"
          min={1}
          max={50}
          step={1}
          precision={0}
          unit="m/s²"
          value={params.directControlMoveAccelMps2}
          onChange={(directControlMoveAccelMps2) => patchParams({ directControlMoveAccelMps2 })}
        />
        <TacticalNumberSlider
          label={t('globalTopChrome.SpinAccel')}
          labelClassName="!w-[76px]"
          min={5}
          max={300}
          step={5}
          precision={0}
          unit="rad/s²"
          value={params.directControlSpinAccelRadS2}
          onChange={(directControlSpinAccelRadS2) => patchParams({ directControlSpinAccelRadS2 })}
        />
        {hasJumpCap && (
          <TacticalNumberSlider
            label={t('globalTopChrome.JumpHeight')}
            labelClassName="!w-[76px]"
            min={0.1}
            max={1.0}
            step={0.05}
            precision={2}
            unit="m"
            value={params.jumpHeightM}
            onChange={(jumpHeightM) => patchParams({ jumpHeightM })}
          />
        )}
        <FrictionSlider params={params} patchParams={patchParams} />
        <PowerSwitches params={params} patchParams={patchParams} />
      </div>

      {/* Card 2: 发射机构 */}
      <div
        className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5"
        data-sim-card="launcher"
      >
        <CardHeader title={t('globalTopChrome.Launcher')} onReset={resetLauncherParams} />
        <TacticalNumberSlider
          label={t('globalTopChrome.MuzzleSpeed')}
          labelClassName="!w-[76px]"
          min={10}
          max={35}
          step={0.1}
          precision={1}
          unit="m/s"
          value={params[launcher.speed]}
          onChange={(speed) => patchParams({ [launcher.speed]: speed })}
        />
        <TacticalNumberSlider
          label={t('globalTopChrome.FireRate')}
          labelClassName="!w-[76px]"
          min={1}
          max={30}
          step={1}
          precision={0}
          unit="Hz"
          value={params.directControlFireRateHz}
          onChange={(directControlFireRateHz) => patchParams({ directControlFireRateHz })}
        />
        <SpreadSliders params={params} patchParams={patchParams} launcher={launcher} />
        <TacticalToggleSwitch
          title={t('globalTopChrome.HeatProtection')}
          compact
          checked={params.directControlHeatProtectionEnabled}
          onChange={(directControlHeatProtectionEnabled) =>
            patchParams({ directControlHeatProtectionEnabled })
          }
        />
      </div>

      {/* Card 3: 瞄准设置 */}
      <div
        className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5"
        data-sim-card="aim"
      >
        <CardHeader title={t('globalTopChrome.AimSettings')} onReset={resetAimParams} />
        <div className="flex items-center gap-2 min-h-[26px]">
          <span className="shrink-0 w-[76px] text-[11.5px] text-[#C5D8EC] whitespace-nowrap">
            {t('globalTopChrome.AutoAim')}
          </span>
          <div className="flex-1 min-w-0">
            <NativeSegmentedSelector<AutoAimMode>
              height={24}
              value={params.autoAimMode}
              options={[
                { value: 'off', label: t('roomModels.Off') },
                { value: 'enemy', label: t('globalTopChrome.Enemy') },
                { value: 'both', label: t('globalTopChrome.Both') },
              ]}
              onChange={(autoAimMode) => patchParams({ autoAimMode })}
            />
          </div>
        </div>
        {params.autoAimMode !== 'off' && (
          <TacticalNumberSlider
            label={t('globalTopChrome.AutoAimFov')}
            labelClassName="!w-[76px]"
            min={10}
            max={120}
            step={1}
            precision={0}
            unit="°"
            value={params.autoAimFovDeg}
            onChange={(autoAimFovDeg) => patchParams({ autoAimFovDeg })}
          />
        )}
      </div>
    </fieldset>
  );
}

function McuCards({ editor }: { editor: ParameterEditor }) {
  const { t } = useI18n();
  const { params, patchParams, launcher, readOnlyParams, energy, resetMcuSpreadParams } = editor;
  const {
    mcuSupplyVoltageV, mcuBatteryResistanceMilliOhm,
    updateMcuSupplyVoltage, updateMcuBatteryResistance, resetMcuEnergyParams,
  } = energy;
  return (
    <div className="space-y-2">
      {/* MCU Card 1: 底盘与能量 */}
      <fieldset
        disabled={readOnlyParams}
        className="min-w-0 p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5 disabled:opacity-60"
        data-sim-card="mcu-energy"
      >
        <CardHeader title={t('mcu.ChassisEnergy')} onReset={resetMcuEnergyParams} />
        <FrictionSlider params={params} patchParams={patchParams} disabled={readOnlyParams} />
        <TacticalNumberSlider
          label={t('mcu.SupplyVoltage')}
          labelClassName="!w-[76px]"
          min={18}
          max={26}
          step={0.1}
          precision={1}
          unit="V"
          value={mcuSupplyVoltageV}
          onChange={updateMcuSupplyVoltage}
        />
        <TacticalNumberSlider
          label={t('mcu.BatteryResistance')}
          labelClassName="!w-[76px]"
          min={0}
          max={100}
          step={1}
          precision={0}
          unit="mΩ"
          value={mcuBatteryResistanceMilliOhm}
          onChange={updateMcuBatteryResistance}
        />
        <PowerSwitches params={params} patchParams={patchParams} disabled={readOnlyParams} />
      </fieldset>

      {/* MCU Card 2: 弹道散布 */}
      <fieldset
        disabled={readOnlyParams}
        className="min-w-0 p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5 disabled:opacity-60"
        data-sim-card="mcu-spread"
      >
        <CardHeader title={t('globalTopChrome.Dispersion')} onReset={resetMcuSpreadParams} />
        <SpreadSliders params={params} patchParams={patchParams} launcher={launcher} />
      </fieldset>
    </div>
  );
}

export function RobotParameterCards({ controlSource, ...options }: RobotParameterOptions & { controlSource: ControlSource }) {
  const { t } = useI18n();
  const editor = useRobotParameters(options);
  return (
    <section className="space-y-2">
      <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[#EEF4FC]">
        <Sliders className="w-3.5 h-3.5 text-[#7CE6FC]" />
        <span>{controlSource === 'direct' ? t('globalTopChrome.DirectParamSettings') : t('globalTopChrome.SimParamSettings')}</span>
      </div>

      {controlSource === 'direct' ? (
        <DirectCards editor={editor} hasJumpCap={Boolean(options.activeRobot?.canJump)} />
      ) : (
        <McuCards editor={editor} />
      )}
    </section>
  );
}
