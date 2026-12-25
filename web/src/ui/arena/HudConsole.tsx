import React, { useState } from 'react';
import { MatchStage, type RenderPropState } from '@/contracts';
import { useAppStore } from '@/store';
import {
  NativeSegmentedSelector,
  SM_THEME,
  TacticalToggleSwitch,
} from './arenaTheme';

export type PropTabId = 'outpost' | 'base' | 'energy' | 'core' | 'station';
export type PropTeamSide = 'red' | 'blue';
export type SpinDirMode = 'stop' | 'ccw' | 'cw';
export type VerdictChoice = 'red-win' | 'blue-win' | 'draw';
export type RuneBladeState = 'off' | 'lit' | 'locked';

export interface TechCoreJointsState {
  turnDeg: number;
  shoulderDeg: number;
  elbowDeg: number;
  wristDeg: number;
  yawDeg: number;
  spinDeg: number;
  rollDeg: number;
  liftMm: number;
  pitchDeg: number;
}

export interface PropsConsoleState {
  activeProp: PropTabId;
  team: PropTeamSide;
  outpost: {
    red: { hp: number; speedRadS: number; spinDir: SpinDirMode; owner: PropTeamSide };
    blue: { hp: number; speedRadS: number; spinDir: SpinDirMode; owner: PropTeamSide };
  };
  base: {
    red: { hp: number; openingPct: number; crownOffsetMm: number; shieldOn: boolean };
    blue: { hp: number; openingPct: number; crownOffsetMm: number; shieldOn: boolean };
  };
  energy: {
    team: PropTeamSide;
    isLarge: boolean;
    spinDir: SpinDirMode;
    blades: [RuneBladeState, RuneBladeState, RuneBladeState, RuneBladeState, RuneBladeState];
  };
  core: {
    difficulty: 1 | 2 | 3 | 4;
    autoDemo: boolean;
    red: TechCoreJointsState;
    blue: TechCoreJointsState;
  };
  station: {
    redDoorPct: number;
    blueDoorPct: number;
    dartTarget: 'outpost' | 'base-fixed' | 'base-random';
    launchCount: number;
  };
}

export const PROP_TABS: ReadonlyArray<{ value: PropTabId; label: string }> = [
  { value: 'outpost', label: '前哨站' },
  { value: 'base', label: '基地' },
  { value: 'energy', label: '能量机关' },
  { value: 'core', label: '科技核心' },
  { value: 'station', label: '飞镖站' },
];

export interface RefereeGridActionDef {
  id: string;
  label: string;
  command: string;
  tone: 'emerald' | 'light' | 'slate' | 'amber' | 'red';
}

export const REFEREE_GRID_ACTIONS: ReadonlyArray<RefereeGridActionDef> = [
  { id: 'prep', label: '进入准备阶段', command: 'start', tone: 'emerald' },
  { id: 'self-check', label: '15s 自检', command: 'self-check', tone: 'light' },
  { id: 'countdown-5s', label: '5s 倒计时', command: 'countdown-5s', tone: 'light' },
  { id: 'pause-resume', label: '官方暂停', command: 'pause-toggle', tone: 'slate' },
  { id: 'reset', label: '重置比赛', command: 'reset', tone: 'light' },
  { id: 'verdict', label: '判定胜负', command: 'verdict-menu', tone: 'slate' },
  { id: 'yellow-both', label: '双方黄牌', command: 'yellow-both', tone: 'amber' },
  { id: 'eject-all', label: '罚下所有', command: 'eject-all', tone: 'red' },
  { id: 'revive-all', label: '复活所有', command: 'revive-all', tone: 'light' },
];

export function createDefaultCoreJoints(): TechCoreJointsState {
  return {
    turnDeg: 0,
    shoulderDeg: 0,
    elbowDeg: 0,
    wristDeg: 0,
    yawDeg: 0,
    spinDeg: 0,
    rollDeg: 0,
    liftMm: 0,
    pitchDeg: 45,
  };
}

export function createInitialPropsConsoleState(): PropsConsoleState {
  return {
    activeProp: 'outpost',
    team: 'red',
    outpost: {
      red: { hp: 1000, speedRadS: 2.51, spinDir: 'cw', owner: 'red' },
      blue: { hp: 1000, speedRadS: 2.51, spinDir: 'cw', owner: 'blue' },
    },
    base: {
      red: { hp: 10000, openingPct: 0, crownOffsetMm: 0, shieldOn: false },
      blue: { hp: 10000, openingPct: 0, crownOffsetMm: 0, shieldOn: false },
    },
    energy: {
      team: 'red',
      isLarge: false,
      spinDir: 'cw',
      blades: ['lit', 'off', 'off', 'off', 'off'],
    },
    core: {
      difficulty: 1,
      autoDemo: false,
      red: createDefaultCoreJoints(),
      blue: createDefaultCoreJoints(),
    },
    station: {
      redDoorPct: 0,
      blueDoorPct: 0,
      dartTarget: 'outpost',
      launchCount: 0,
    },
  };
}

/**
 * Cycles a Power Rune blade between off -> lit -> locked -> off.
 */
export function cycleRuneBladeState(
  blades: PropsConsoleState['energy']['blades'],
  index: number
): PropsConsoleState['energy']['blades'] {
  const next = [...blades] as PropsConsoleState['energy']['blades'];
  if (index < 0 || index >= 5) return next;
  const cur = next[index];
  next[index] = cur === 'off' ? 'lit' : cur === 'lit' ? 'locked' : 'off';
  return next;
}

/**
 * Maps `PropsConsoleState` into a partial `RenderPropState` for immediate 3D prop sync & verification.
 */
export function buildPropStatePatch(state: PropsConsoleState): Partial<RenderPropState> {
  let litMask = 0;
  let lockedMask = 0;
  let lockedCount = 0;
  state.energy.blades.forEach((b, idx) => {
    if (b === 'lit') litMask |= 1 << idx;
    if (b === 'locked') {
      litMask |= 1 << idx;
      lockedMask |= 1 << idx;
      lockedCount += 1;
    }
  });

  return {
    redOutpostHp: state.outpost.red.hp,
    blueOutpostHp: state.outpost.blue.hp,
    redOutpostOwner: state.outpost.red.owner,
    blueOutpostOwner: state.outpost.blue.owner,
    redBaseHp: state.base.red.hp,
    blueBaseHp: state.base.blue.hp,
    redBaseOpening: state.base.red.openingPct / 100,
    blueBaseOpening: state.base.blue.openingPct / 100,
    redBaseCrownOffsetMm: state.base.red.crownOffsetMm,
    blueBaseCrownOffsetMm: state.base.blue.crownOffsetMm,
    powerRuneTeam: state.energy.team,
    powerRuneLargeMode: state.energy.isLarge,
    powerRuneLitMask: litMask,
    powerRuneLockedMask: lockedMask,
    powerRuneProgress: lockedCount,
    stationDoorOpenRed: state.station.redDoorPct / 100,
    stationDoorOpenBlue: state.station.blueDoorPct / 100,
    redCoreTurnDeg: state.core.red.turnDeg,
    blueCoreTurnDeg: state.core.blue.turnDeg,
    redCoreJoints: {
      shoulder: state.core.red.shoulderDeg,
      elbow: state.core.red.elbowDeg,
      wrist: state.core.red.wristDeg,
      yaw: state.core.red.yawDeg,
      spin: state.core.red.spinDeg,
      roll: state.core.red.rollDeg,
      lift: state.core.red.liftMm,
      pitch: state.core.red.pitchDeg,
    },
    blueCoreJoints: {
      shoulder: state.core.blue.shoulderDeg,
      elbow: state.core.blue.elbowDeg,
      wrist: state.core.blue.wristDeg,
      yaw: state.core.blue.yawDeg,
      spin: state.core.blue.spinDeg,
      roll: state.core.blue.rollDeg,
      lift: state.core.blue.liftMm,
      pitch: state.core.blue.pitchDeg,
    },
  };
}

export interface HudConsoleProps {
  defaultCollapsed?: boolean;
  defaultTab?: 'referee' | 'props';
  defaultVerdictOpen?: boolean;
  onRefereeCommand?: (action: string, targetId?: number, value?: number) => void;
  onPropsPatch?: (patch: Partial<RenderPropState>, state: PropsConsoleState) => void;
  onLocateProp?: (prop: PropTabId, team: PropTeamSide) => void;
  onLaunchDart?: (team: PropTeamSide, target: PropsConsoleState['station']['dartTarget']) => void;
  className?: string;
}

const BUTTON_TONE_STYLES: Record<RefereeGridActionDef['tone'], React.CSSProperties> = {
  emerald: { backgroundColor: '#2E7D63', color: '#FFFFFF', border: '1px solid #3C9A7B' },
  light: { backgroundColor: '#DDE4EC', color: '#151922', border: '1px solid #C8D2DE' },
  slate: { backgroundColor: '#3A424E', color: '#F0F4F8', border: '1px solid #525C6B' },
  amber: { backgroundColor: '#6E5422', color: '#E8C37D', border: '1px solid #8F6A2E' },
  red: { backgroundColor: '#C8322E', color: '#FFFFFF', border: '1px solid #DF4944' },
};

const CORE_SLIDER_DEFS: ReadonlyArray<{
  key: keyof TechCoreJointsState;
  label: string;
  min: number;
  max: number;
  unit: string;
}> = [
  { key: 'turnDeg', label: 'Turn 旋转', min: -180, max: 180, unit: '°' },
  { key: 'shoulderDeg', label: 'Shoulder 肩', min: -90, max: 90, unit: '°' },
  { key: 'elbowDeg', label: 'Elbow 肘', min: -120, max: 120, unit: '°' },
  { key: 'wristDeg', label: 'Wrist 腕', min: -90, max: 90, unit: '°' },
  { key: 'yawDeg', label: 'Yaw 偏航', min: -90, max: 90, unit: '°' },
  { key: 'spinDeg', label: 'Spin 自转', min: -180, max: 180, unit: '°' },
  { key: 'rollDeg', label: 'Roll 翻滚', min: -45, max: 45, unit: '°' },
  { key: 'liftMm', label: 'Lift 升降', min: 0, max: 300, unit: 'mm' },
  { key: 'pitchDeg', label: 'Pitch 俯仰', min: 0, max: 90, unit: '°' },
];

/**
 * Exact 1:1 port of native `HudConsole.axaml` (`04`, `13-native-console-props.png`):
 * 418px collapsible bottom-right console anchored directly ABOVE the 396×226 Minimap:
 * - Tab 0 (`裁判操作`): 3×3 tactical grid + 3-way Verdict dropdown (`判红胜 / 判蓝胜 / 判平局` + `立即判罚`)
 * - Tab 1 (`场地道具`): 5-prop debugger (`前哨站 | 基地 | 能量机关 | 科技核心 | 飞镖站`) + Red/Blue/Locate/Reset/6-DOF Core
 * - Right-edge `«` collapse/restore tab!
 */
export function HudConsole({
  defaultCollapsed = false,
  defaultTab = 'referee',
  defaultVerdictOpen = false,
  onRefereeCommand,
  onPropsPatch,
  onLocateProp,
  onLaunchDart,
  className = '',
}: HudConsoleProps) {
  const matchSnapshot = useAppStore((s) => s.matchSnapshot);
  const pushToast = useAppStore((s) => s.pushToast);

  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [tab, setTab] = useState<'referee' | 'props'>(defaultTab);
  const [verdictMenuOpen, setVerdictMenuOpen] = useState(defaultVerdictOpen);
  const [propsState, setPropsState] = useState<PropsConsoleState>(createInitialPropsConsoleState);
  const [manualOverride, setManualOverride] = useState(false);

  const dispatchRef = (action: string, targetId?: number, value?: number, toastLabel?: string) => {
    if (action === 'verdict-menu') {
      setVerdictMenuOpen((v) => !v);
      return;
    }
    const robots = matchSnapshot?.robots ?? [];
    if (action === 'yellow-both' && robots.length > 0) {
      for (const r of robots) {
        onRefereeCommand?.('yellow-card', r.robotId);
      }
      if (toastLabel) pushToast('info', `裁判指令：${toastLabel}`);
      return;
    }
    if (action === 'eject-all' && robots.length > 0) {
      for (const r of robots) {
        onRefereeCommand?.('red-card', r.robotId);
      }
      if (toastLabel) pushToast('info', `裁判指令：${toastLabel}`);
      return;
    }
    if (action === 'revive-all' && robots.length > 0) {
      for (const r of robots) {
        onRefereeCommand?.('revive', r.robotId);
      }
      if (toastLabel) pushToast('info', `裁判指令：${toastLabel}`);
      return;
    }
    const resolvedAction =
      action === 'pause-toggle'
        ? matchSnapshot?.stage === MatchStage.Paused
          ? 'resume'
          : 'pause'
        : action;
    onRefereeCommand?.(resolvedAction, targetId, value);
    if (toastLabel) {
      pushToast('info', `裁判指令：${toastLabel}`);
    }
  };

  const commitProps = (updater: (prev: PropsConsoleState) => PropsConsoleState, markOverride = true) => {
    setPropsState((prev) => {
      const next = updater(prev);
      if (markOverride) setManualOverride(true);
      onPropsPatch?.(buildPropStatePatch(next), next);
      return next;
    });
  };

  const handleVerdictChoice = (choice: VerdictChoice) => {
    const winnerCode = choice === 'red-win' ? 1 : choice === 'blue-win' ? 2 : 0;
    const label =
      choice === 'red-win' ? '判红方胜利' : choice === 'blue-win' ? '判蓝方胜利' : '判双方平局';
    setVerdictMenuOpen(false);
    dispatchRef('abort', undefined, winnerCode, label);
  };

  const handleResetActiveProp = () => {
    const defaults = createInitialPropsConsoleState();
    const t = propsState.team;
    commitProps((prev) => {
      switch (prev.activeProp) {
        case 'outpost':
          return { ...prev, outpost: { ...prev.outpost, [t]: defaults.outpost[t] } };
        case 'base':
          return { ...prev, base: { ...prev.base, [t]: defaults.base[t] } };
        case 'energy':
          return { ...prev, energy: defaults.energy };
        case 'core':
          return { ...prev, core: { ...prev.core, [t]: createDefaultCoreJoints() } };
        case 'station':
          return {
            ...prev,
            station:
              t === 'red'
                ? { ...prev.station, redDoorPct: 0 }
                : { ...prev.station, blueDoorPct: 0 },
          };
      }
    });
    pushToast('info', '已复位当前场地道具');
  };

  const handleResetAllProps = () => {
    const defaults = createInitialPropsConsoleState();
    setManualOverride(false);
    setPropsState(defaults);
    onPropsPatch?.(buildPropStatePatch(defaults), defaults);
    pushToast('info', '已复位全部场地道具');
  };

  if (collapsed) {
    return (
      <div className={`flex justify-end ${className}`} data-hud-console-collapsed>
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          className="px-3 py-1.5 rounded-[4px] bg-[rgba(24,29,37,0.89)] border border-[#4B5B70] text-[12.5px] font-semibold text-[#DAE2EC] hover:border-[#00B4D8] hover:text-white cursor-pointer flex items-center gap-1.5 shadow-lg"
          title="展开裁判与场地道具控制台"
        >
          <span className="text-[#7CE6FC] font-bold">«</span>
          <span>裁判 / 道具</span>
        </button>
      </div>
    );
  }

  const teamSide = propsState.team;
  const activeOutpost = propsState.outpost[teamSide];
  const activeBase = propsState.base[teamSide];
  const activeCore = propsState.core[teamSide];
  const activeDoorPct =
    teamSide === 'red' ? propsState.station.redDoorPct : propsState.station.blueDoorPct;

  return (
    <div
      className={`w-[418px] max-w-[95vw] rounded-[4px] bg-[rgba(20,26,35,0.92)] border border-[#3E5066] px-[9px] py-[6px] select-none ${className}`}
      style={{
        boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.06), 0 8px 26px rgba(0, 0, 0, 0.62)',
      }}
      data-hud-console
    >
      {/* Top Header Tabs + Collapse Button */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setTab('referee')}
            className={`px-3 py-[4px] rounded-[3px] text-[12.2px] font-bold cursor-pointer transition-colors ${
              tab === 'referee'
                ? 'bg-[#2E7D63] text-white border border-[#3C9A7B]'
                : 'bg-[#2B3340] text-[#C4D1E0] border border-[#444F60] hover:text-white'
            }`}
          >
            裁判操作
          </button>
          <button
            type="button"
            onClick={() => setTab('props')}
            className={`px-3 py-[4px] rounded-[3px] text-[12.2px] font-bold cursor-pointer transition-colors ${
              tab === 'props'
                ? 'bg-[#C77B24] text-white border border-[#E59B43]'
                : 'bg-[#2B3340] text-[#C4D1E0] border border-[#444F60] hover:text-white'
            }`}
          >
            场地道具
          </button>
          {manualOverride && tab === 'props' && (
            <span className="ml-1 text-[10.8px] font-semibold text-[#FFD79A]">手动覆盖</span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setCollapsed(true)}
          className="px-1.5 py-0.5 text-[11.5px] text-[#A5B8CD] hover:text-white cursor-pointer"
          title="收起到右侧边缘"
        >
          收起 ▾
        </button>
      </div>

      {/* TAB 0: 裁判操作 (Exact 1:1 native 3×3 grid + collapsible 3-way JudgeResultMenu) */}
      {tab === 'referee' && (
        <div className="mt-[7px] space-y-[5px]">
          {/* Row 1 & Row 2 (6 buttons) */}
          <div className="grid grid-cols-3 gap-[5px]">
            {REFEREE_GRID_ACTIONS.slice(0, 6).map((btn) => {
              const dynamicLabel =
                btn.id === 'pause-resume'
                  ? matchSnapshot?.stage === MatchStage.Paused
                    ? '恢复比赛'
                    : btn.label
                  : btn.id === 'verdict'
                    ? `${btn.label} ${verdictMenuOpen ? '▴' : '▾'}`
                    : btn.label;
              return (
                <button
                  key={btn.id}
                  type="button"
                  onClick={() => dispatchRef(btn.command, undefined, undefined, dynamicLabel)}
                  className="py-[6px] px-1.5 rounded-[3px] text-[12px] leading-tight font-bold cursor-pointer hover:brightness-110 active:brightness-95 transition whitespace-nowrap"
                  style={BUTTON_TONE_STYLES[btn.tone]}
                >
                  {dynamicLabel}
                </button>
              );
            })}
          </div>

          {/* Native Collapsible 3-Way Verdict Submenu (hidden by default for compact 3-row fit) */}
          {verdictMenuOpen && (
            <div
              className="grid grid-cols-3 gap-[5px] p-[5px] rounded-[3px] bg-[rgba(30,35,43,0.95)] border border-[#4C5564]"
              data-verdict-menu
            >
              <button
                type="button"
                onClick={() => handleVerdictChoice('red-win')}
                className="py-[5px] px-1 rounded-[2px] bg-[#2B313B] border border-[#4C5564] border-l-[3px] border-l-[#D9424A] text-[11.8px] font-semibold text-[#F2F5F8] hover:brightness-120 cursor-pointer"
              >
                判红胜
              </button>
              <button
                type="button"
                onClick={() => handleVerdictChoice('blue-win')}
                className="py-[5px] px-1 rounded-[2px] bg-[#2B313B] border border-[#4C5564] border-l-[3px] border-l-[#2EA4E8] text-[11.8px] font-semibold text-[#F2F5F8] hover:brightness-120 cursor-pointer"
              >
                判蓝胜
              </button>
              <button
                type="button"
                onClick={() => handleVerdictChoice('draw')}
                className="py-[5px] px-1 rounded-[2px] bg-[#2B313B] border border-[#4C5564] border-l-[3px] border-l-[#D49A3E] text-[11.8px] font-semibold text-[#F2F5F8] hover:brightness-120 cursor-pointer"
              >
                判平局
              </button>
            </div>
          )}

          {/* Row 3 (3 buttons) */}
          <div className="grid grid-cols-3 gap-[5px]">
            {REFEREE_GRID_ACTIONS.slice(6, 9).map((btn) => (
              <button
                key={btn.id}
                type="button"
                onClick={() => dispatchRef(btn.command, undefined, undefined, btn.label)}
                className="py-[6px] px-1.5 rounded-[3px] text-[12px] leading-tight font-bold cursor-pointer hover:brightness-110 active:brightness-95 transition whitespace-nowrap"
                style={BUTTON_TONE_STYLES[btn.tone]}
              >
                {btn.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* TAB 1: 场地道具 (Compact 5-Prop Debugger aligned with native proportions) */}
      {tab === 'props' && (
        <div className="mt-1.5 space-y-1.5 text-xs">
          {/* 5-Prop Selector */}
          <NativeSegmentedSelector<PropTabId>
            height={24}
            accentColor={SM_THEME.amber}
            value={propsState.activeProp}
            options={PROP_TABS}
            onChange={(activeProp) =>
              setPropsState((prev) => ({ ...prev, activeProp }))
            }
          />

          {/* Team Selector + Locate + Reset + Reset All */}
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
                commitProps(
                  (prev) => ({
                    ...prev,
                    team,
                    energy: { ...prev.energy, team },
                  }),
                  false
                )
              }
            />
            <button
              type="button"
              onClick={() => {
                onLocateProp?.(propsState.activeProp, teamSide);
                pushToast('info', `视角定位：${teamSide === 'red' ? '红方' : '蓝方'}道具`);
              }}
              className="h-[23px] px-2 rounded-[3px] bg-[#183046] border border-[#00B4D8]/80 text-[11px] font-semibold text-[#7CE6FC] hover:brightness-115 cursor-pointer"
            >
              定位
            </button>
            <button
              type="button"
              onClick={handleResetActiveProp}
              className="h-[23px] px-2 rounded-[3px] bg-[#1A273A] border border-[#334B68] text-[11px] text-[#DCE8F5] hover:border-[#00B4D8] cursor-pointer"
            >
              复位
            </button>
            <button
              type="button"
              onClick={handleResetAllProps}
              className="h-[23px] px-2 rounded-[3px] bg-[#1A273A] border border-[#334B68] text-[11px] text-[#DCE8F5] hover:border-[#00B4D8] cursor-pointer"
            >
              全复位
            </button>
          </div>

          <div className="h-px bg-[#28384F]/80" />

          {/* Prop Specific Controls */}
          <div className="max-h-[min(280px,calc(100vh-340px))] overflow-y-auto pr-0.5 space-y-1.5">
            {/* 1. 前哨站 */}
            {propsState.activeProp === 'outpost' && (
              <div className="space-y-1.5">
                <div className="grid grid-cols-[62px_1fr_58px] items-center gap-1.5">
                  <span className="text-[11px] text-[#B4C6DA]">前哨血量</span>
                  <input
                    type="range"
                    min={0}
                    max={1000}
                    step={10}
                    value={activeOutpost.hp}
                    onChange={(e) => {
                      const hp = Number(e.target.value);
                      commitProps((p) => ({
                        ...p,
                        outpost: { ...p.outpost, [teamSide]: { ...p.outpost[teamSide], hp } },
                      }));
                    }}
                    className="accent-[#00B4D8]"
                  />
                  <input
                    type="number"
                    min={0}
                    max={1000}
                    value={activeOutpost.hp}
                    onChange={(e) => {
                      const hp = Math.max(0, Math.min(1000, Number(e.target.value) || 0));
                      commitProps((p) => ({
                        ...p,
                        outpost: { ...p.outpost, [teamSide]: { ...p.outpost[teamSide], hp } },
                      }));
                    }}
                    className="h-[22px] px-1.5 rounded-[2px] bg-[#090F18] border border-[#2D425C] text-right font-mono text-[11px] text-[#F1F6FC]"
                  />
                </div>

                <div className="grid grid-cols-[62px_1fr_52px] items-center gap-1.5">
                  <span className="text-[11px] text-[#B4C6DA]">旋转速度</span>
                  <input
                    type="range"
                    min={0}
                    max={5.0}
                    step={0.1}
                    value={activeOutpost.speedRadS}
                    onChange={(e) => {
                      const speedRadS = Number(e.target.value);
                      commitProps((p) => ({
                        ...p,
                        outpost: {
                          ...p.outpost,
                          [teamSide]: { ...p.outpost[teamSide], speedRadS },
                        },
                      }));
                    }}
                    className="accent-[#00B4D8]"
                  />
                  <span className="text-right font-mono text-[10.8px] text-[#7CE6FC]">
                    {activeOutpost.speedRadS.toFixed(1)} r/s
                  </span>
                </div>

                <div className="grid grid-cols-[62px_1fr] items-center gap-1.5">
                  <span className="text-[11px] text-[#B4C6DA]">旋转模式</span>
                  <NativeSegmentedSelector<SpinDirMode>
                    height={23}
                    value={activeOutpost.spinDir}
                    options={[
                      { value: 'stop', label: '停转' },
                      { value: 'ccw', label: '逆时针' },
                      { value: 'cw', label: '顺时针' },
                    ]}
                    onChange={(spinDir) =>
                      commitProps((p) => ({
                        ...p,
                        outpost: {
                          ...p.outpost,
                          [teamSide]: { ...p.outpost[teamSide], spinDir },
                        },
                      }))
                    }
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
                    onChange={(owner) =>
                      commitProps((p) => ({
                        ...p,
                        outpost: { ...p.outpost, [teamSide]: { ...p.outpost[teamSide], owner } },
                      }))
                    }
                  />
                </div>

                <div className="grid grid-cols-2 gap-1.5 pt-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      commitProps((p) => ({
                        ...p,
                        outpost: { ...p.outpost, [teamSide]: { ...p.outpost[teamSide], hp: 0 } },
                      }));
                      dispatchRef('destroy-outpost', teamSide === 'blue' ? 2 : 1, 0);
                    }}
                    className="py-1 rounded-[3px] bg-[#2D141B] border border-[#E63946]/70 text-[11px] font-semibold text-[#FF9BA4] hover:brightness-115 cursor-pointer"
                  >
                    摧毁前哨 (0 HP)
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      commitProps((p) => ({
                        ...p,
                        outpost: {
                          ...p.outpost,
                          [teamSide]: { ...p.outpost[teamSide], hp: 1000 },
                        },
                      }))
                    }
                    className="py-1 rounded-[3px] bg-[#143629] border border-[#2ECC71]/70 text-[11px] font-semibold text-[#A7F3C9] hover:brightness-115 cursor-pointer"
                  >
                    满血恢复 (1000)
                  </button>
                </div>
              </div>
            )}

            {/* 2. 基地 */}
            {propsState.activeProp === 'base' && (
              <div className="space-y-1.5">
                <div className="grid grid-cols-[62px_1fr_58px] items-center gap-1.5">
                  <span className="text-[11px] text-[#B4C6DA]">基地血量</span>
                  <input
                    type="range"
                    min={0}
                    max={10000}
                    step={100}
                    value={activeBase.hp}
                    onChange={(e) => {
                      const hp = Number(e.target.value);
                      commitProps((p) => ({
                        ...p,
                        base: { ...p.base, [teamSide]: { ...p.base[teamSide], hp } },
                      }));
                    }}
                    className="accent-[#00B4D8]"
                  />
                  <input
                    type="number"
                    min={0}
                    max={10000}
                    value={activeBase.hp}
                    onChange={(e) => {
                      const hp = Math.max(0, Math.min(10000, Number(e.target.value) || 0));
                      commitProps((p) => ({
                        ...p,
                        base: { ...p.base, [teamSide]: { ...p.base[teamSide], hp } },
                      }));
                    }}
                    className="h-[22px] px-1.5 rounded-[2px] bg-[#090F18] border border-[#2D425C] text-right font-mono text-[11px] text-[#F1F6FC]"
                  />
                </div>

                <div className="grid grid-cols-[62px_1fr_50px] items-center gap-1.5">
                  <span className="text-[11px] text-[#B4C6DA]">护甲展开</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={activeBase.openingPct}
                    onChange={(e) => {
                      const openingPct = Number(e.target.value);
                      commitProps((p) => ({
                        ...p,
                        base: { ...p.base, [teamSide]: { ...p.base[teamSide], openingPct } },
                      }));
                    }}
                    className="accent-[#00B4D8]"
                  />
                  <span className="text-right font-mono text-[11px] text-[#7CE6FC]">
                    {activeBase.openingPct}%
                  </span>
                </div>

                <div className="grid grid-cols-[62px_1fr_50px] items-center gap-1.5">
                  <span className="text-[11px] text-[#B4C6DA]">冠盖升降</span>
                  <input
                    type="range"
                    min={-280}
                    max={280}
                    step={5}
                    value={activeBase.crownOffsetMm}
                    onChange={(e) => {
                      const crownOffsetMm = Number(e.target.value);
                      commitProps((p) => ({
                        ...p,
                        base: {
                          ...p.base,
                          [teamSide]: { ...p.base[teamSide], crownOffsetMm },
                        },
                      }));
                    }}
                    className="accent-[#00B4D8]"
                  />
                  <span className="text-right font-mono text-[11px] text-[#7CE6FC]">
                    {activeBase.crownOffsetMm}mm
                  </span>
                </div>

                <TacticalToggleSwitch
                  title="基地虚拟护盾"
                  compact
                  checked={activeBase.shieldOn}
                  onChange={(shieldOn) => {
                    commitProps((p) => ({
                      ...p,
                      base: { ...p.base, [teamSide]: { ...p.base[teamSide], shieldOn } },
                    }));
                    dispatchRef('set-base-shield', teamSide === 'blue' ? 2 : 1, shieldOn ? 1 : 0);
                  }}
                />
              </div>
            )}

            {/* 3. 能量机关 */}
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
                      commitProps((p) => ({
                        ...p,
                        energy: { ...p.energy, isLarge: v === 'large' },
                      }))
                    }
                  />
                </div>

                <div className="grid grid-cols-[62px_1fr] items-center gap-1.5">
                  <span className="text-[11px] text-[#B4C6DA]">旋转控制</span>
                  <NativeSegmentedSelector<SpinDirMode>
                    height={23}
                    value={propsState.energy.spinDir}
                    options={[
                      { value: 'stop', label: '停转' },
                      { value: 'ccw', label: '逆时针' },
                      { value: 'cw', label: '顺时针' },
                    ]}
                    onChange={(spinDir) =>
                      commitProps((p) => ({
                        ...p,
                        energy: { ...p.energy, spinDir },
                      }))
                    }
                  />
                </div>

                {/* 5-Blade Lit & Lock Test Controls */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10.8px] text-[#B4C6DA]">
                    <span>扇叶点亮 / 锁定</span>
                    <button
                      type="button"
                      onClick={() =>
                        commitProps((p) => ({
                          ...p,
                          energy: {
                            ...p.energy,
                            blades: ['locked', 'locked', 'locked', 'locked', 'locked'],
                          },
                        }))
                      }
                      className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer"
                    >
                      全锁定
                    </button>
                  </div>
                  <div className="grid grid-cols-5 gap-1">
                    {propsState.energy.blades.map((bState, idx) => {
                      const activeColor =
                        propsState.energy.team === 'red' ? SM_THEME.red : SM_THEME.blue;
                      const style: React.CSSProperties =
                        bState === 'locked'
                          ? {
                              backgroundColor: `${activeColor}44`,
                              borderColor: activeColor,
                              color: '#FFFFFF',
                            }
                          : bState === 'lit'
                            ? {
                                backgroundColor: 'rgba(244, 162, 97, 0.25)',
                                borderColor: SM_THEME.amber,
                                color: '#FFE0B5',
                              }
                            : {
                                backgroundColor: '#101824',
                                borderColor: '#2E435E',
                                color: '#8FA5BF',
                              };
                      return (
                        <button
                          key={idx}
                          type="button"
                          onClick={() =>
                            commitProps((p) => ({
                              ...p,
                              energy: {
                                ...p.energy,
                                blades: cycleRuneBladeState(p.energy.blades, idx),
                              },
                            }))
                          }
                          className="py-1 rounded-[3px] border text-[10.5px] font-semibold cursor-pointer transition"
                          style={style}
                        >
                          <div>叶{idx + 1}</div>
                          <div className="text-[9.5px] font-mono opacity-90">
                            {bState === 'locked' ? '已锁' : bState === 'lit' ? '点亮' : '熄灭'}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            {/* 4. 科技核心 (Complete 6-DOF Arm & Core Joint Sliders) */}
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
                      commitProps((p) => ({ ...p, core: { ...p.core, difficulty } }))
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
                          commitProps((p) => ({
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

            {/* 5. 飞镖站 */}
            {propsState.activeProp === 'station' && (
              <div className="space-y-1.5">
                <div className="grid grid-cols-[62px_1fr_50px] items-center gap-1.5">
                  <span className="text-[11px] text-[#B4C6DA]">闸门开合</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={activeDoorPct}
                    onChange={(e) => {
                      const pct = Number(e.target.value);
                      commitProps((p) => ({
                        ...p,
                        station:
                          teamSide === 'red'
                            ? { ...p.station, redDoorPct: pct }
                            : { ...p.station, blueDoorPct: pct },
                      }));
                    }}
                    className="accent-[#F4C461]"
                  />
                  <span className="text-right font-mono text-[11px] text-[#F4C461]">
                    {activeDoorPct}%
                  </span>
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
                    onChange={(dartTarget) =>
                      commitProps((p) => ({ ...p, station: { ...p.station, dartTarget } }))
                    }
                  />
                </div>

                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      commitProps((p) => ({
                        ...p,
                        station: {
                          ...p.station,
                          redDoorPct: teamSide === 'red' ? 100 : p.station.redDoorPct,
                          blueDoorPct: teamSide === 'blue' ? 100 : p.station.blueDoorPct,
                          launchCount: p.station.launchCount + 1,
                        },
                      }));
                      onLaunchDart?.(teamSide, propsState.station.dartTarget);
                      pushToast(
                        'warning',
                        `已触发${teamSide === 'red' ? '红方' : '蓝方'}飞镖发射测试（第 ${
                          propsState.station.launchCount + 1
                        } 发）`
                      );
                    }}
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
      )}
    </div>
  );
}
