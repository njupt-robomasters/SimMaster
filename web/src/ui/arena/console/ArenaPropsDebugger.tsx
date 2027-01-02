import React, { useState } from 'react';
import { useI18n } from '@/i18n';
import type { ArenaPropCommand } from '@/sim';
import { TacticalNumberSlider } from '@/ui/common/TacticalNumberSlider';
import {
  NativeSegmentedSelector,
  SM_THEME,
} from '../arenaTheme';
import {
  cycleRuneBladeState,
  getCorePoseSliderDefs,
  getCoreSliderDefs,
  getPropTabs,
  runeBladesToMasks,
  type PropTabId,
  type PropTeamSide,
  type PropsConsoleState,
  type SpinDirMode,
} from './propsConsoleState';
import {
  EnergyBladeGrid,
  PropRangeNumberRow,
  PropRangeValueRow,
} from './PropControlRows';

export interface ArenaPropsDebuggerProps {
  propsState: PropsConsoleState;
  onSelectPropTab: (activeProp: PropTabId) => void;
  onSelectTeam: (team: PropTeamSide) => void;
  onPropCommand: (cmd: ArenaPropCommand) => void;
  onLocateProp: () => void;
  onResetActiveProp: () => void;
  onResetAllProps: () => void;
}

export const ArenaPropsDebugger = React.memo(function ArenaPropsDebugger({
  propsState,
  onSelectPropTab,
  onSelectTeam,
  onPropCommand,
  onLocateProp,
  onResetActiveProp,
  onResetAllProps,
}: ArenaPropsDebuggerProps) {
  const { t } = useI18n();
  const [coreDetailsOpen, setCoreDetailsOpen] = useState(false);
  const [coreRawJointsOpen, setCoreRawJointsOpen] = useState(false);

  const spinOptions: ReadonlyArray<{ value: SpinDirMode; label: string }> = [
    { value: 'stop', label: t('web.props.spinStop') },
    { value: 'ccw', label: t('web.props.spinCcw') },
    { value: 'cw', label: t('web.props.spinCw') },
  ];
  const propTabs = getPropTabs(t);
  const corePoseSliderDefs = getCorePoseSliderDefs(t);
  const coreSliderDefs = getCoreSliderDefs(t);

  const teamSide = propsState.team;
  const activeOutpost = propsState.outpost[teamSide];
  const activeBase = propsState.base[teamSide];
  const activeCore = propsState.core[teamSide];
  const activeCoreMeta = teamSide === 'red' ? propsState.core.redMeta : propsState.core.blueMeta;
  const activeEnergyDemo = propsState.energy.demo[teamSide];
  const activeDoorPct =
    teamSide === 'red' ? propsState.station.redDoorPct : propsState.station.blueDoorPct;

  const energyStepLabel = activeEnergyDemo.awaitingResetStep
    ? t('web.props.stepReset')
    : activeEnergyDemo.inStepMode
      ? t('web.props.stepNext', activeEnergyDemo.stepCurrent, activeEnergyDemo.stepTotal)
      : t('web.props.singleStep');
  const energyStepDisabled = activeEnergyDemo.locked && !activeEnergyDemo.canStep;
  const energyAutoLabel = activeEnergyDemo.inStepMode && !activeEnergyDemo.awaitingResetStep
    ? t('web.props.autoFinish')
    : t('web.props.autoDemo');
  const energyAutoDisabled = activeEnergyDemo.locked && !activeEnergyDemo.inStepMode;

  const coreStepLabel = activeCoreMeta.inStepMode
    ? activeCoreMeta.canStep
      ? t('web.props.stepNext', activeCoreMeta.stepCurrent, activeCoreMeta.stepTotal)
      : t('web.props.stepRunning', activeCoreMeta.stepCurrent, activeCoreMeta.stepTotal)
    : t('web.props.singleStep');
  const coreStepDisabled = activeCoreMeta.locked && !(activeCoreMeta.inStepMode && activeCoreMeta.canStep);
  const coreAutoLabel = activeCoreMeta.inStepMode ? t('web.props.autoFinish') : t('web.props.autoDemo');
  const coreAutoDisabled = activeCoreMeta.locked && !activeCoreMeta.inStepMode;

  return (
    <div className="mt-1.5 space-y-1.5 text-xs">
      {/* 5-prop selector */}
      <NativeSegmentedSelector<PropTabId>
        height={24}
        accentColor={SM_THEME.amber}
        value={propsState.activeProp}
        options={propTabs}
        onChange={onSelectPropTab}
      />

      {/* Team selector + locate / reset controls */}
      <div className="grid grid-cols-[1.2fr_auto_auto_auto] gap-1 items-center">
        <NativeSegmentedSelector<PropTeamSide>
          height={23}
          accentColor={teamSide === 'red' ? SM_THEME.red : SM_THEME.blue}
          value={teamSide}
          options={[
            { value: 'red', label: t('web.team.red') },
            { value: 'blue', label: t('web.team.blue') },
          ]}
          onChange={onSelectTeam}
        />
        <button
          type="button"
          data-prop-locate-btn
          onClick={onLocateProp}
          className="h-[23px] px-2 rounded-[3px] bg-[#1A3248] hover:bg-[#00B4D8]/28 border border-[#00B4D8] text-[11px] font-semibold text-[#7CE6FC] hover:text-white transition-colors cursor-pointer"
        >
          {t('web.props.locate')}
        </button>
        <button
          type="button"
          data-prop-reset-btn
          onClick={onResetActiveProp}
          className="h-[23px] px-2 rounded-[3px] bg-[#1C2A3E] border border-[#35506F] text-[11px] text-[#DCE8F5] hover:border-[#00B4D8] hover:text-white transition-colors cursor-pointer"
        >
          {t('web.props.reset')}
        </button>
        <button
          type="button"
          data-prop-reset-all-btn
          onClick={onResetAllProps}
          className="h-[23px] px-2 rounded-[3px] bg-[#1C2A3E] border border-[#35506F] text-[11px] text-[#DCE8F5] hover:border-[#00B4D8] hover:text-white transition-colors cursor-pointer"
        >
          {t('web.props.resetAll')}
        </button>
      </div>

      <div className="h-px bg-[#28384F]/80" />

      {/* Prop-specific controls */}
      <div className="max-h-[min(290px,calc(100vh-330px))] overflow-y-auto pr-0.5 space-y-1.5">
        {propsState.activeProp === 'outpost' && (
          <div className="space-y-1.5">
            <PropRangeNumberRow
              label={t('web.props.outpostHp')}
              min={0}
              max={1000}
              step={10}
              value={activeOutpost.hp}
              onChange={(hp) => onPropCommand({ type: 'setOutpostHp', team: teamSide, hp, commit: false })}
              onCommit={(hp) => onPropCommand({ type: 'setOutpostHp', team: teamSide, hp, commit: true })}
            />
            <div className="grid grid-cols-[62px_1fr] items-center gap-1.5">
              <span className="text-[11px] text-[#B4C6DA]">{t('web.props.spinMode')}</span>
              <NativeSegmentedSelector<SpinDirMode>
                height={23}
                value={activeOutpost.spinDir}
                options={spinOptions}
                onChange={(spinDir) =>
                  onPropCommand({ type: 'setOutpostSpin', team: teamSide, spinDir })
                }
              />
            </div>
            <div className="grid grid-cols-[62px_1fr] items-center gap-1.5">
              <span className="text-[11px] text-[#B4C6DA]">{t('web.props.lightTeam')}</span>
              <NativeSegmentedSelector<PropTeamSide>
                height={23}
                accentColor={activeOutpost.owner === 'red' ? SM_THEME.red : SM_THEME.blue}
                value={activeOutpost.owner}
                options={[
                  { value: 'red', label: t('web.props.redLight') },
                  { value: 'blue', label: t('web.props.blueLight') },
                ]}
                onChange={(owner) =>
                  onPropCommand({ type: 'setOutpostOwner', team: teamSide, owner })
                }
              />
            </div>
          </div>
        )}

        {propsState.activeProp === 'base' && (
          <div className="space-y-1.5">
            <PropRangeNumberRow
              label={t('web.props.baseHp')}
              min={0}
              max={10000}
              step={100}
              value={activeBase.hp}
              onChange={(hp) => onPropCommand({ type: 'setBaseHp', team: teamSide, hp, commit: false })}
              onCommit={(hp) => onPropCommand({ type: 'setBaseHp', team: teamSide, hp, commit: true })}
            />
            <PropRangeValueRow
              label={t('web.props.baseOpening')}
              min={0}
              max={100}
              step={1}
              value={activeBase.openingPct}
              display={`${activeBase.openingPct}%`}
              onChange={(pct) =>
                onPropCommand({ type: 'setBaseOpening', team: teamSide, opening: pct / 100 })
              }
            />
            <PropRangeValueRow
              label={t('web.props.crownOffset')}
              min={-280}
              max={280}
              step={5}
              value={activeBase.crownOffsetMm}
              display={`${activeBase.crownOffsetMm}mm`}
              onChange={(offsetMm) =>
                onPropCommand({ type: 'setBaseCrownOffsetMm', team: teamSide, offsetMm })
              }
            />
          </div>
        )}

        {propsState.activeProp === 'energy' && (
          <div className="space-y-1.5">
            <div className="grid grid-cols-[62px_1fr] items-center gap-1.5">
              <span className="text-[11px] text-[#B4C6DA]">{t('web.props.energySpec')}</span>
              <NativeSegmentedSelector<string>
                height={23}
                value={propsState.energy.isLarge ? 'large' : 'small'}
                options={[
                  { value: 'small', label: t('web.props.smallRune') },
                  { value: 'large', label: t('web.props.largeRune') },
                ]}
                onChange={(v) =>
                  onPropCommand({ type: 'setEnergySpec', team: teamSide, isLarge: v === 'large' })
                }
              />
            </div>

            <div className="grid grid-cols-[62px_1fr] items-center gap-1.5">
              <span className="text-[11px] text-[#B4C6DA]">{t('web.props.spinMode')}</span>
              <NativeSegmentedSelector<SpinDirMode>
                height={23}
                value={propsState.energy.spinDir}
                options={spinOptions}
                onChange={(spinDir) =>
                  onPropCommand({ type: 'setEnergyMotion', team: teamSide, spinDir })
                }
              />
            </div>

            <div className="grid grid-cols-2 gap-1.5 pt-0.5">
              <button
                type="button"
                disabled={energyStepDisabled}
                onClick={() =>
                  onPropCommand({
                    type: 'energyStep',
                    team: teamSide,
                    isLarge: propsState.energy.isLarge,
                  })
                }
                className={`py-1.5 rounded-[3px] border text-[11.2px] font-bold transition ${
                  energyStepDisabled
                    ? 'bg-[#1B2838] border-[#3A4F68] text-[#8FA6BF] opacity-85 cursor-not-allowed'
                    : 'bg-[#009EC0] hover:bg-[#14C6EB] active:bg-[#007E9A] border-[#7EE7FC] text-[#060B12] cursor-pointer'
                }`}
              >
                {energyStepLabel}
              </button>
              <button
                type="button"
                disabled={energyAutoDisabled}
                onClick={() =>
                  onPropCommand({
                    type: 'energyAuto',
                    team: teamSide,
                    isLarge: propsState.energy.isLarge,
                  })
                }
                className={`py-1.5 rounded-[3px] border text-[11.2px] font-bold transition ${
                  energyAutoDisabled
                    ? 'bg-[#1B2838] border-[#3A4F68] text-[#8FA6BF] opacity-85 cursor-not-allowed'
                    : 'bg-[#EE9B52] hover:bg-[#FFB474] active:bg-[#D8823B] border-[#FFD0A3] text-[#080D15] cursor-pointer'
                }`}
              >
                {energyAutoLabel}
              </button>
            </div>

            <EnergyBladeGrid
              team={teamSide}
              blades={propsState.energy.blades}
              onCycleBlade={(idx) => {
                const next = cycleRuneBladeState(propsState.energy.blades, idx);
                const { litMask, lockedMask } = runeBladesToMasks(next);
                onPropCommand({ type: 'setEnergyBlades', team: teamSide, litMask, lockedMask });
              }}
              onLockAll={() =>
                onPropCommand({
                  type: 'setEnergyBlades',
                  team: teamSide,
                  litMask: 0x1f,
                  lockedMask: 0x1f,
                })
              }
              onClearAll={() => onPropCommand({ type: 'setEnergyTeam', team: 'none' })}
            />
          </div>
        )}

        {propsState.activeProp === 'core' && (
          <div className="space-y-1.5">
            <div className="grid grid-cols-[62px_1fr] items-center gap-1.5">
              <span className="text-[11px] text-[#B4C6DA]">{t('web.props.difficulty')}</span>
              <NativeSegmentedSelector<1 | 2 | 3 | 4>
                height={23}
                value={propsState.core.difficulty}
                options={[
                  { value: 1, label: t('web.props.levelN', 1) },
                  { value: 2, label: t('web.props.levelN', 2) },
                  { value: 3, label: t('web.props.levelN', 3) },
                  { value: 4, label: t('web.props.levelN', 4) },
                ]}
                onChange={(d) =>
                  onPropCommand({
                    type: 'setCoreDifficulty',
                    difficulty: (d - 1) as 0 | 1 | 2 | 3,
                  })
                }
              />
            </div>

            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                disabled={coreStepDisabled}
                onClick={() =>
                  onPropCommand({
                    type: 'coreStep',
                    team: teamSide,
                    difficulty: (propsState.core.difficulty - 1) as 0 | 1 | 2 | 3,
                  })
                }
                className={`py-1.5 rounded-[3px] border text-[11.2px] font-bold transition ${
                  coreStepDisabled
                    ? 'bg-[#1B2838] border-[#3A4F68] text-[#8FA6BF] opacity-85 cursor-not-allowed'
                    : 'bg-[#009EC0] hover:bg-[#14C6EB] active:bg-[#007E9A] border-[#7EE7FC] text-[#060B12] cursor-pointer'
                }`}
              >
                {coreStepLabel}
              </button>
              <button
                type="button"
                disabled={coreAutoDisabled}
                onClick={() =>
                  onPropCommand({
                    type: 'coreAuto',
                    team: teamSide,
                    difficulty: (propsState.core.difficulty - 1) as 0 | 1 | 2 | 3,
                  })
                }
                className={`py-1.5 rounded-[3px] border text-[11.2px] font-bold transition ${
                  coreAutoDisabled
                    ? 'bg-[#1B2838] border-[#3A4F68] text-[#8FA6BF] opacity-85 cursor-not-allowed'
                    : 'bg-[#EE9B52] hover:bg-[#FFB474] active:bg-[#D8823B] border-[#FFD0A3] text-[#080D15] cursor-pointer'
                }`}
              >
                {coreAutoLabel}
              </button>
            </div>

            <button
              type="button"
              onClick={() => setCoreDetailsOpen((v) => !v)}
              className="w-full text-left px-2 py-1 rounded-[3px] bg-[#172436] border border-[#2F4766] text-[11px] font-semibold text-[#9EC4E6] hover:border-[#00B4D8] cursor-pointer"
            >
              {coreDetailsOpen
                ? `▾ ${t('web.props.collapseDetails')}`
                : `▸ ${t('web.props.expandDetails')}`}
            </button>

            {coreDetailsOpen && (
              <div className="space-y-1 pt-0.5">
                {corePoseSliderDefs.map((sl) => {
                  const val = activeCoreMeta.pose[sl.index];
                  return (
                    <TacticalNumberSlider
                      key={sl.index}
                      label={sl.label}
                      labelClassName="!w-[62px] !text-[10.8px]"
                      valueBoxClassName="w-[84px]"
                      min={sl.min}
                      max={sl.max}
                      step={sl.step}
                      precision={sl.decimals}
                      unit={sl.unit}
                      value={val}
                      onChange={(nextVal) =>
                        onPropCommand({
                          type: 'setCorePose',
                          team: teamSide,
                          index: sl.index,
                          value: nextVal,
                        })
                      }
                    />
                  );
                })}
                <PropRangeValueRow
                  label={t('web.props.targetAngle')}
                  min={-90}
                  max={90}
                  step={5}
                  value={activeCoreMeta.targetDeg}
                  display={`${activeCoreMeta.targetDeg}°`}
                  valueWidthClass="grid-cols-[62px_1fr_54px]"
                  onChange={(targetDeg) =>
                    onPropCommand({ type: 'setCoreTarget', team: teamSide, targetDeg })
                  }
                />
                {activeCoreMeta.residualMm > 0.5 && (
                  <div className="text-[10.5px] text-[#F4A261]">
                    {t('web.props.ikResidualWarning', activeCoreMeta.residualMm.toFixed(1))}
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => setCoreRawJointsOpen((v) => !v)}
                  className="w-full text-left px-2 py-0.5 rounded-[2px] bg-[#111A27] border border-[#24364E] text-[10.5px] text-[#8DA9C7] hover:text-white cursor-pointer"
                >
                  {coreRawJointsOpen ? `▾ ${t('web.props.collapseJoints')}` : `▸ ${t('web.props.expandJoints')}`}
                </button>

                {coreRawJointsOpen && (
                  <div className="space-y-1 pt-0.5">
                    {coreSliderDefs.map((sl) => (
                      <TacticalNumberSlider
                        key={sl.key}
                        label={sl.label}
                        labelClassName="!w-[78px] !text-[10.5px]"
                        valueBoxClassName="w-[82px]"
                        min={sl.min}
                        max={sl.max}
                        step={1}
                        precision={0}
                        unit={sl.unit}
                        value={activeCore[sl.key]}
                        onChange={(v) => {
                          if (sl.key === 'turnDeg') {
                            onPropCommand({ type: 'setCoreJoints', team: teamSide, turnDeg: v });
                          } else {
                            const jointKeyMap = {
                              shoulderDeg: 'shoulder',
                              elbowDeg: 'elbow',
                              wristDeg: 'wrist',
                              yawDeg: 'yaw',
                              spinDeg: 'spin',
                              rollDeg: 'roll',
                              liftMm: 'lift',
                              pitchDeg: 'pitch',
                            } as const;
                            onPropCommand({
                              type: 'setCoreJoints',
                              team: teamSide,
                              joints: { [jointKeyMap[sl.key]]: v },
                            });
                          }
                        }}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {propsState.activeProp === 'station' && (
          <div className="space-y-1.5">
            <PropRangeValueRow
              label={t('web.props.dartGate')}
              min={0}
              max={100}
              step={1}
              value={activeDoorPct}
              display={`${activeDoorPct}%`}
              accentClass="accent-[#F4C461]"
              valueTextClass="text-[11px] text-[#F4C461]"
              onChange={(pct) =>
                onPropCommand({ type: 'setStationDoor', team: teamSide, door: pct / 100 })
              }
            />
          </div>
        )}
      </div>
    </div>
  );
});
