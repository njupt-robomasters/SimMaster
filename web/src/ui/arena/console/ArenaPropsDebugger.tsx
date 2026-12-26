import React, { useState } from 'react';
import type { ArenaPropCommand } from '@/sim';
import {
  NativeSegmentedSelector,
  SM_THEME,
} from '../arenaTheme';
import {
  CORE_POSE_SLIDER_DEFS,
  CORE_SLIDER_DEFS,
  PROP_TABS,
  cycleRuneBladeState,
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
  onSetDartTarget: (target: PropsConsoleState['station']['dartTarget']) => void;
  onLocateProp: () => void;
  onResetActiveProp: () => void;
  onResetAllProps: () => void;
  onLaunchDart: () => void;
}

const SPIN_OPTIONS: ReadonlyArray<{ value: SpinDirMode; label: string }> = [
  { value: 'stop', label: '停转' },
  { value: 'ccw', label: '逆时针' },
  { value: 'cw', label: '顺时针' },
];

/**
 * 1:1 Native SimMaster five-prop arena debugger covering:
 * Outpost, Base, Power Rune, 6-DOF IK + 9-joint Tech Core, and Dart Station.
 */
export function ArenaPropsDebugger({
  propsState,
  onSelectPropTab,
  onSelectTeam,
  onPropCommand,
  onSetDartTarget,
  onLocateProp,
  onResetActiveProp,
  onResetAllProps,
  onLaunchDart,
}: ArenaPropsDebuggerProps) {
  const [coreDetailsOpen, setCoreDetailsOpen] = useState(false);
  const [coreRawJointsOpen, setCoreRawJointsOpen] = useState(false);

  const teamSide = propsState.team;
  const activeOutpost = propsState.outpost[teamSide];
  const activeBase = propsState.base[teamSide];
  const activeCore = propsState.core[teamSide];
  const activeCoreMeta = teamSide === 'red' ? propsState.core.redMeta : propsState.core.blueMeta;
  const activeEnergyDemo = propsState.energy.demo[teamSide];
  const activeDoorPct =
    teamSide === 'red' ? propsState.station.redDoorPct : propsState.station.blueDoorPct;

  const energyStepLabel = activeEnergyDemo.awaitingResetStep
    ? '复位 (5/5)'
    : activeEnergyDemo.inStepMode
      ? `下一步 (${activeEnergyDemo.stepCurrent}/${activeEnergyDemo.stepTotal})`
      : '单步交互';
  const energyStepDisabled = activeEnergyDemo.locked && !activeEnergyDemo.canStep;
  const energyAutoLabel = activeEnergyDemo.inStepMode && !activeEnergyDemo.awaitingResetStep
    ? '自动播完'
    : '自动演示';
  const energyAutoDisabled = activeEnergyDemo.locked && !activeEnergyDemo.inStepMode;

  const coreStepLabel = activeCoreMeta.inStepMode
    ? activeCoreMeta.canStep
      ? `下一步 (${activeCoreMeta.stepCurrent}/${activeCoreMeta.stepTotal})`
      : `执行中 (${activeCoreMeta.stepCurrent}/${activeCoreMeta.stepTotal})`
    : '单步交互';
  const coreStepDisabled = activeCoreMeta.locked && !(activeCoreMeta.inStepMode && activeCoreMeta.canStep);
  const coreAutoLabel = activeCoreMeta.inStepMode ? '自动播完' : '自动演示';
  const coreAutoDisabled = activeCoreMeta.locked && !activeCoreMeta.inStepMode;

  return (
    <div className="mt-1.5 space-y-1.5 text-xs">
      {/* 5-prop selector */}
      <NativeSegmentedSelector<PropTabId>
        height={24}
        accentColor={SM_THEME.amber}
        value={propsState.activeProp}
        options={PROP_TABS}
        onChange={onSelectPropTab}
      />

      {/* Team selector + locate / reset controls */}
      <div className="grid grid-cols-[1.2fr_auto_auto_auto] gap-1 items-center">
        <NativeSegmentedSelector<PropTeamSide>
          height={23}
          accentColor={teamSide === 'red' ? SM_THEME.red : SM_THEME.blue}
          value={teamSide}
          options={[
            { value: 'red', label: '红方' },
            { value: 'blue', label: '蓝方' },
          ]}
          onChange={onSelectTeam}
        />
        <button
          type="button"
          data-prop-locate-btn
          onClick={onLocateProp}
          className="h-[23px] px-2 rounded-[3px] bg-[#183046] border border-[#00B4D8]/80 text-[11px] font-semibold text-[#7CE6FC] hover:brightness-115 cursor-pointer"
        >
          定位
        </button>
        <button
          type="button"
          data-prop-reset-btn
          onClick={onResetActiveProp}
          className="h-[23px] px-2 rounded-[3px] bg-[#1A273A] border border-[#334B68] text-[11px] text-[#DCE8F5] hover:border-[#00B4D8] cursor-pointer"
        >
          复位
        </button>
        <button
          type="button"
          data-prop-reset-all-btn
          onClick={onResetAllProps}
          className="h-[23px] px-2 rounded-[3px] bg-[#1A273A] border border-[#334B68] text-[11px] text-[#DCE8F5] hover:border-[#00B4D8] cursor-pointer"
        >
          全复位
        </button>
      </div>

      <div className="h-px bg-[#28384F]/80" />

      {/* Prop-specific controls */}
      <div className="max-h-[min(290px,calc(100vh-330px))] overflow-y-auto pr-0.5 space-y-1.5">
        {propsState.activeProp === 'outpost' && (
          <div className="space-y-1.5">
            <PropRangeNumberRow
              label="前哨血量"
              min={0}
              max={1000}
              step={10}
              value={activeOutpost.hp}
              onChange={(hp) => onPropCommand({ type: 'setOutpostHp', team: teamSide, hp, commit: false })}
              onCommit={(hp) => onPropCommand({ type: 'setOutpostHp', team: teamSide, hp, commit: true })}
            />
            <div className="grid grid-cols-[62px_1fr] items-center gap-1.5">
              <span className="text-[11px] text-[#B4C6DA]">旋转模式</span>
              <NativeSegmentedSelector<SpinDirMode>
                height={23}
                value={activeOutpost.spinDir}
                options={SPIN_OPTIONS}
                onChange={(spinDir) =>
                  onPropCommand({ type: 'setOutpostSpin', team: teamSide, spinDir })
                }
              />
            </div>
            <PropRangeValueRow
              label="旋转速度"
              min={0}
              max={5.0}
              step={0.1}
              value={activeOutpost.speedRadS}
              display={`${activeOutpost.speedRadS.toFixed(1)} r/s`}
              valueWidthClass="grid-cols-[62px_1fr_52px]"
              valueTextClass="text-[10.8px] text-[#7CE6FC]"
              onChange={(speedRadS) =>
                onPropCommand({ type: 'setOutpostSpeed', team: teamSide, speedRadS })
              }
            />
            <div className="grid grid-cols-[62px_1fr] items-center gap-1.5">
              <span className="text-[11px] text-[#B4C6DA]">灯条阵营</span>
              <NativeSegmentedSelector<PropTeamSide>
                height={23}
                accentColor={activeOutpost.owner === 'red' ? SM_THEME.red : SM_THEME.blue}
                value={activeOutpost.owner}
                options={[
                  { value: 'red', label: '红方灯条' },
                  { value: 'blue', label: '蓝方灯条' },
                ]}
                onChange={(owner) =>
                  onPropCommand({ type: 'setOutpostOwner', team: teamSide, owner })
                }
              />
            </div>
            <div className="grid grid-cols-2 gap-1.5 pt-0.5">
              <button
                type="button"
                onClick={() =>
                  onPropCommand({ type: 'setOutpostHp', team: teamSide, hp: 0, commit: true })
                }
                className="py-1 rounded-[3px] bg-[#2D141B] border border-[#E63946]/70 text-[11px] font-semibold text-[#FF9BA4] hover:brightness-115 cursor-pointer"
              >
                摧毁前哨 (0 HP)
              </button>
              <button
                type="button"
                onClick={() =>
                  onPropCommand({ type: 'setOutpostHp', team: teamSide, hp: 1000, commit: true })
                }
                className="py-1 rounded-[3px] bg-[#143629] border border-[#2ECC71]/70 text-[11px] font-semibold text-[#A7F3C9] hover:brightness-115 cursor-pointer"
              >
                满血恢复 (1000)
              </button>
            </div>
          </div>
        )}

        {propsState.activeProp === 'base' && (
          <div className="space-y-1.5">
            <PropRangeNumberRow
              label="基地血量"
              min={0}
              max={10000}
              step={100}
              value={activeBase.hp}
              onChange={(hp) => onPropCommand({ type: 'setBaseHp', team: teamSide, hp, commit: false })}
              onCommit={(hp) => onPropCommand({ type: 'setBaseHp', team: teamSide, hp, commit: true })}
            />
            <PropRangeValueRow
              label="装甲展开"
              min={0}
              max={100}
              step={1}
              value={activeBase.openingPct}
              display={`${activeBase.openingPct}%`}
              onChange={(pct) =>
                onPropCommand({ type: 'setBaseOpening', team: teamSide, opening: pct / 100 })
              }
            />
            <div className="grid grid-cols-[62px_1fr] items-center gap-1.5">
              <span className="text-[11px] text-[#B4C6DA]">平滑开合</span>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => onPropCommand({ type: 'setBaseOpenSmooth', team: teamSide, open: true })}
                  className="py-1 rounded-[3px] bg-[#143629] border border-[#2ECC71]/70 text-[11px] font-semibold text-[#A7F3C9] hover:brightness-115 cursor-pointer"
                >
                  展开装甲
                </button>
                <button
                  type="button"
                  onClick={() => onPropCommand({ type: 'setBaseOpenSmooth', team: teamSide, open: false })}
                  className="py-1 rounded-[3px] bg-[#1C2A3E] border border-[#35506F] text-[11px] font-semibold text-[#DCE8F5] hover:border-[#00B4D8] cursor-pointer"
                >
                  合拢装甲
                </button>
              </div>
            </div>
            <PropRangeValueRow
              label="底部偏移"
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
              <span className="text-[11px] text-[#B4C6DA]">机关规格</span>
              <NativeSegmentedSelector<string>
                height={23}
                value={propsState.energy.isLarge ? 'large' : 'small'}
                options={[
                  { value: 'small', label: '小能量 (恒速)' },
                  { value: 'large', label: '大能量 (变速)' },
                ]}
                onChange={(v) =>
                  onPropCommand({ type: 'setEnergySpec', team: teamSide, isLarge: v === 'large' })
                }
              />
            </div>

            <div className="grid grid-cols-[62px_1fr] items-center gap-1.5">
              <span className="text-[11px] text-[#B4C6DA]">旋转模式</span>
              <NativeSegmentedSelector<SpinDirMode>
                height={23}
                value={propsState.energy.spinDir}
                options={SPIN_OPTIONS}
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
                className={`py-1.5 rounded-[3px] border text-[11.2px] font-semibold transition ${
                  energyStepDisabled
                    ? 'bg-[#17212E] border-[#29384D] text-[#60748C] cursor-not-allowed'
                    : 'bg-[#12394A] border-[#00B4D8] text-[#B8F2FF] hover:brightness-115 cursor-pointer'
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
                className={`py-1.5 rounded-[3px] border text-[11.2px] font-semibold transition ${
                  energyAutoDisabled
                    ? 'bg-[#2A2218] border-[#4A3B28] text-[#7D6C58] cursor-not-allowed'
                    : 'bg-[#4E3516] border-[#F4A261] text-[#FFE0B5] hover:brightness-115 cursor-pointer'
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
              <span className="text-[11px] text-[#B4C6DA]">任务难度</span>
              <NativeSegmentedSelector<1 | 2 | 3 | 4>
                height={23}
                value={propsState.core.difficulty}
                options={[
                  { value: 1, label: '1 级' },
                  { value: 2, label: '2 级' },
                  { value: 3, label: '3 级' },
                  { value: 4, label: '4 级' },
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
                className={`py-1.5 rounded-[3px] border text-[11.2px] font-semibold transition ${
                  coreStepDisabled
                    ? 'bg-[#17212E] border-[#29384D] text-[#60748C] cursor-not-allowed'
                    : 'bg-[#12394A] border-[#00B4D8] text-[#B8F2FF] hover:brightness-115 cursor-pointer'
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
                className={`py-1.5 rounded-[3px] border text-[11.2px] font-semibold transition ${
                  coreAutoDisabled
                    ? 'bg-[#2A2218] border-[#4A3B28] text-[#7D6C58] cursor-not-allowed'
                    : 'bg-[#4E3516] border-[#F4A261] text-[#FFE0B5] hover:brightness-115 cursor-pointer'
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
                ? '▾ 收起详细参数（支持演示中实时修改）'
                : '▸ 展开详细参数（支持演示中实时修改）'}
            </button>

            {coreDetailsOpen && (
              <div className="space-y-1 pt-0.5">
                {CORE_POSE_SLIDER_DEFS.map((sl) => {
                  const val = activeCoreMeta.pose[sl.index];
                  return (
                    <div key={sl.index} className="grid grid-cols-[62px_1fr_54px] items-center gap-1.5">
                      <span className="text-[10.8px] text-[#B4C6DA] truncate">{sl.label}</span>
                      <input
                        type="range"
                        min={sl.min}
                        max={sl.max}
                        step={sl.step}
                        value={val}
                        onChange={(e) =>
                          onPropCommand({
                            type: 'setCorePose',
                            team: teamSide,
                            index: sl.index,
                            value: Number(e.target.value),
                          })
                        }
                        className="accent-[#00B4D8]"
                      />
                      <span className="text-right font-mono text-[10.5px] text-[#7CE6FC]">
                        {val.toFixed(sl.decimals)}
                        {sl.unit}
                      </span>
                    </div>
                  );
                })}
                <PropRangeValueRow
                  label="目标角度"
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
                    目标位姿超出可达域（IK 残差 {activeCoreMeta.residualMm.toFixed(1)} mm）
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => setCoreRawJointsOpen((v) => !v)}
                  className="w-full text-left px-2 py-0.5 rounded-[2px] bg-[#111A27] border border-[#24364E] text-[10.5px] text-[#8DA9C7] hover:text-white cursor-pointer"
                >
                  {coreRawJointsOpen ? '▾ 收起 9 轴关节直调' : '▸ 展开 9 轴关节直调'}
                </button>

                {coreRawJointsOpen && (
                  <div className="space-y-0.5 pt-0.5">
                    {CORE_SLIDER_DEFS.map((sl) => (
                      <div key={sl.key} className="grid grid-cols-[80px_1fr_48px] items-center gap-1.5">
                        <span className="text-[10.5px] text-[#B4C6DA] truncate">{sl.label}</span>
                        <input
                          type="range"
                          min={sl.min}
                          max={sl.max}
                          step={1}
                          value={activeCore[sl.key]}
                          onChange={(e) => {
                            const v = Number(e.target.value);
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
                          className="accent-[#00B4D8]"
                        />
                        <span className="text-right font-mono text-[10.3px] text-[#7CE6FC]">
                          {Math.round(activeCore[sl.key])}
                          {sl.unit}
                        </span>
                      </div>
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
              label="飞镖闸门"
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

            <div className="grid grid-cols-[62px_1fr] items-center gap-1.5">
              <span className="text-[11px] text-[#B4C6DA]">平滑开关</span>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    onPropCommand({ type: 'setStationDoorSmooth', team: teamSide, open: true })
                  }
                  className="py-1 rounded-[3px] bg-[#4E3516] border border-[#F4A261]/80 text-[11px] font-semibold text-[#FFE0B5] hover:brightness-115 cursor-pointer"
                >
                  开启闸门
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onPropCommand({ type: 'setStationDoorSmooth', team: teamSide, open: false })
                  }
                  className="py-1 rounded-[3px] bg-[#1C2A3E] border border-[#35506F] text-[11px] font-semibold text-[#DCE8F5] hover:border-[#00B4D8] cursor-pointer"
                >
                  关闭闸门
                </button>
              </div>
            </div>

            <div className="grid grid-cols-[62px_1fr] items-center gap-1.5">
              <span className="text-[11px] text-[#B4C6DA]">打击目标</span>
              <NativeSegmentedSelector<PropsConsoleState['station']['dartTarget']>
                height={23}
                accentColor={SM_THEME.amber}
                value={propsState.station.dartTarget}
                options={[
                  { value: 'outpost', label: '前哨站' },
                  { value: 'base-fixed', label: '基地固定' },
                  { value: 'base-random', label: '基地随机' },
                ]}
                onChange={onSetDartTarget}
              />
            </div>

            <div className="flex items-center justify-between gap-2 pt-0.5">
              <button
                type="button"
                onClick={onLaunchDart}
                className="flex-1 py-1 rounded-[3px] bg-[#5C431C] border border-[#F4A261] text-[11.5px] font-bold text-[#FFE0B5] hover:brightness-115 cursor-pointer"
              >
                发射飞镖测试
              </button>
              <span className="font-mono text-[10.8px] text-[#95ABC6]">
                已发 {propsState.station.launchCount} 枚
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
