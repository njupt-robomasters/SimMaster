import React from 'react';
import {
  NativeSegmentedSelector,
  SM_THEME,
  TacticalToggleSwitch,
} from '../arenaTheme';
import {
  CORE_SLIDER_DEFS,
  PROP_TABS,
  cycleRuneBladeState,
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
  onCommitProps: (
    updater: (prev: PropsConsoleState) => PropsConsoleState,
    markOverride?: boolean,
  ) => void;
  onDispatchReferee: (action: string, targetId?: number, value?: number, toastLabel?: string) => void;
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

/** Five-prop arena debugger covering Outpost, Base, Power Rune, 9-joint Tech Core, and Dart Station. */
export function ArenaPropsDebugger({
  propsState,
  onSelectPropTab,
  onCommitProps,
  onDispatchReferee,
  onLocateProp,
  onResetActiveProp,
  onResetAllProps,
  onLaunchDart,
}: ArenaPropsDebuggerProps) {
  const teamSide = propsState.team;
  const activeOutpost = propsState.outpost[teamSide];
  const activeBase = propsState.base[teamSide];
  const activeCore = propsState.core[teamSide];
  const activeDoorPct =
    teamSide === 'red' ? propsState.station.redDoorPct : propsState.station.blueDoorPct;

  const updateOutpost = (patch: Partial<PropsConsoleState['outpost']['red']>) => {
    onCommitProps((p) => ({
      ...p,
      outpost: { ...p.outpost, [teamSide]: { ...p.outpost[teamSide], ...patch } },
    }));
  };

  const updateBase = (patch: Partial<PropsConsoleState['base']['red']>) => {
    onCommitProps((p) => ({
      ...p,
      base: { ...p.base, [teamSide]: { ...p.base[teamSide], ...patch } },
    }));
  };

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
          onChange={(team) =>
            onCommitProps(
              (prev) => ({
                ...prev,
                team,
                energy: { ...prev.energy, team },
              }),
              false,
            )
          }
        />
        <button
          type="button"
          onClick={onLocateProp}
          className="h-[23px] px-2 rounded-[3px] bg-[#183046] border border-[#00B4D8]/80 text-[11px] font-semibold text-[#7CE6FC] hover:brightness-115 cursor-pointer"
        >
          定位
        </button>
        <button
          type="button"
          onClick={onResetActiveProp}
          className="h-[23px] px-2 rounded-[3px] bg-[#1A273A] border border-[#334B68] text-[11px] text-[#DCE8F5] hover:border-[#00B4D8] cursor-pointer"
        >
          复位
        </button>
        <button
          type="button"
          onClick={onResetAllProps}
          className="h-[23px] px-2 rounded-[3px] bg-[#1A273A] border border-[#334B68] text-[11px] text-[#DCE8F5] hover:border-[#00B4D8] cursor-pointer"
        >
          全复位
        </button>
      </div>

      <div className="h-px bg-[#28384F]/80" />

      {/* Prop-specific controls */}
      <div className="max-h-[min(280px,calc(100vh-340px))] overflow-y-auto pr-0.5 space-y-1.5">
        {propsState.activeProp === 'outpost' && (
          <div className="space-y-1.5">
            <PropRangeNumberRow
              label="前哨血量"
              min={0}
              max={1000}
              step={10}
              value={activeOutpost.hp}
              onChange={(hp) => updateOutpost({ hp })}
            />
            <PropRangeValueRow
              label="旋转速度"
              min={0}
              max={5.0}
              step={0.1}
              value={activeOutpost.speedRadS}
              display={`${activeOutpost.speedRadS.toFixed(1)} r/s`}
              valueWidthClass="grid-cols-[62px_1fr_52px]"
              valueTextClass="text-[10.8px] text-[#7CE6FC]"
              onChange={(speedRadS) => updateOutpost({ speedRadS })}
            />
            <div className="grid grid-cols-[62px_1fr] items-center gap-1.5">
              <span className="text-[11px] text-[#B4C6DA]">旋转模式</span>
              <NativeSegmentedSelector<SpinDirMode>
                height={23}
                value={activeOutpost.spinDir}
                options={SPIN_OPTIONS}
                onChange={(spinDir) => updateOutpost({ spinDir })}
              />
            </div>
            <div className="grid grid-cols-[62px_1fr] items-center gap-1.5">
              <span className="text-[11px] text-[#B4C6DA]">灯条归属</span>
              <NativeSegmentedSelector<PropTeamSide>
                height={23}
                accentColor={activeOutpost.owner === 'red' ? SM_THEME.red : SM_THEME.blue}
                value={activeOutpost.owner}
                options={[
                  { value: 'red', label: '红方灯条' },
                  { value: 'blue', label: '蓝方灯条' },
                ]}
                onChange={(owner) => updateOutpost({ owner })}
              />
            </div>
            <div className="grid grid-cols-2 gap-1.5 pt-0.5">
              <button
                type="button"
                onClick={() => {
                  updateOutpost({ hp: 0 });
                  onDispatchReferee('destroy-outpost', teamSide === 'blue' ? 2 : 1, 0);
                }}
                className="py-1 rounded-[3px] bg-[#2D141B] border border-[#E63946]/70 text-[11px] font-semibold text-[#FF9BA4] hover:brightness-115 cursor-pointer"
              >
                摧毁前哨 (0 HP)
              </button>
              <button
                type="button"
                onClick={() => updateOutpost({ hp: 1000 })}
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
              onChange={(hp) => updateBase({ hp })}
            />
            <PropRangeValueRow
              label="护甲展开"
              min={0}
              max={100}
              step={1}
              value={activeBase.openingPct}
              display={`${activeBase.openingPct}%`}
              onChange={(openingPct) => updateBase({ openingPct })}
            />
            <PropRangeValueRow
              label="冠盖升降"
              min={-280}
              max={280}
              step={5}
              value={activeBase.crownOffsetMm}
              display={`${activeBase.crownOffsetMm}mm`}
              onChange={(crownOffsetMm) => updateBase({ crownOffsetMm })}
            />
            <TacticalToggleSwitch
              title="基地虚拟护盾"
              compact
              checked={activeBase.shieldOn}
              onChange={(shieldOn) => {
                updateBase({ shieldOn });
                onDispatchReferee('set-base-shield', teamSide === 'blue' ? 2 : 1, shieldOn ? 1 : 0);
              }}
            />
          </div>
        )}

        {propsState.activeProp === 'energy' && (
          <div className="space-y-1.5">
            <div className="grid grid-cols-[62px_1fr] items-center gap-1.5">
              <span className="text-[11px] text-[#B4C6DA]">符文模式</span>
              <NativeSegmentedSelector<string>
                height={23}
                value={propsState.energy.isLarge ? 'large' : 'small'}
                options={[
                  { value: 'small', label: '小能量机关' },
                  { value: 'large', label: '大能量机关' },
                ]}
                onChange={(v) =>
                  onCommitProps((p) => ({ ...p, energy: { ...p.energy, isLarge: v === 'large' } }))
                }
              />
            </div>

            <div className="grid grid-cols-[62px_1fr] items-center gap-1.5">
              <span className="text-[11px] text-[#B4C6DA]">旋转控制</span>
              <NativeSegmentedSelector<SpinDirMode>
                height={23}
                value={propsState.energy.spinDir}
                options={SPIN_OPTIONS}
                onChange={(spinDir) =>
                  onCommitProps((p) => ({ ...p, energy: { ...p.energy, spinDir } }))
                }
              />
            </div>

            <EnergyBladeGrid
              team={propsState.energy.team}
              blades={propsState.energy.blades}
              onCycleBlade={(idx) =>
                onCommitProps((p) => ({
                  ...p,
                  energy: { ...p.energy, blades: cycleRuneBladeState(p.energy.blades, idx) },
                }))
              }
              onLockAll={() =>
                onCommitProps((p) => ({
                  ...p,
                  energy: {
                    ...p.energy,
                    blades: ['locked', 'locked', 'locked', 'locked', 'locked'],
                  },
                }))
              }
            />
          </div>
        )}

        {propsState.activeProp === 'core' && (
          <div className="space-y-1">
            <div className="grid grid-cols-[62px_1fr] items-center gap-1.5">
              <span className="text-[11px] text-[#B4C6DA]">兑矿难度</span>
              <NativeSegmentedSelector<1 | 2 | 3 | 4>
                height={23}
                value={propsState.core.difficulty}
                options={[
                  { value: 1, label: 'Lv.1' },
                  { value: 2, label: 'Lv.2' },
                  { value: 3, label: 'Lv.3' },
                  { value: 4, label: 'Lv.4' },
                ]}
                onChange={(difficulty) =>
                  onCommitProps((p) => ({ ...p, core: { ...p.core, difficulty } }))
                }
              />
            </div>

            <div className="space-y-0.5 pt-0.5">
              {CORE_SLIDER_DEFS.map((sl) => (
                <div key={sl.key} className="grid grid-cols-[84px_1fr_48px] items-center gap-1.5">
                  <span className="text-[10.8px] text-[#B4C6DA] truncate">{sl.label}</span>
                  <input
                    type="range"
                    min={sl.min}
                    max={sl.max}
                    step={1}
                    value={activeCore[sl.key]}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      onCommitProps((p) => ({
                        ...p,
                        core: {
                          ...p.core,
                          [teamSide]: { ...p.core[teamSide], [sl.key]: v },
                        },
                      }));
                    }}
                    className="accent-[#00B4D8]"
                  />
                  <span className="text-right font-mono text-[10.5px] text-[#7CE6FC]">
                    {activeCore[sl.key]}
                    {sl.unit}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {propsState.activeProp === 'station' && (
          <div className="space-y-1.5">
            <PropRangeValueRow
              label="闸门开合"
              min={0}
              max={100}
              step={1}
              value={activeDoorPct}
              display={`${activeDoorPct}%`}
              accentClass="accent-[#F4C461]"
              valueTextClass="text-[11px] text-[#F4C461]"
              onChange={(pct) =>
                onCommitProps((p) => ({
                  ...p,
                  station:
                    teamSide === 'red'
                      ? { ...p.station, redDoorPct: pct }
                      : { ...p.station, blueDoorPct: pct },
                }))
              }
            />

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
                onChange={(dartTarget) =>
                  onCommitProps((p) => ({ ...p, station: { ...p.station, dartTarget } }))
                }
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
