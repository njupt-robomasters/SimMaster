import React, { useCallback, useEffect, useState } from 'react';
import { MatchStage, type RenderPropState } from '@/contracts';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import type { ArenaPropCommand, WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import {
  PROP_TAB_LABELS,
  createInitialPropsConsoleState,
  syncPropsConsoleFromSnapshot,
  type PropTabId,
  type PropTeamSide,
  type PropsConsoleState,
  type VerdictChoice,
} from './console/propsConsoleState';
import { RefereeActionGrid } from './console/RefereeActionGrid';
import { ArenaPropsDebugger } from './console/ArenaPropsDebugger';

export {
  CORE_POSE_SLIDER_DEFS,
  CORE_SLIDER_DEFS,
  PROP_TABS,
  PROP_TAB_LABELS,
  buildPropStatePatch,
  createDefaultCoreJoints,
  createDefaultCorePoseMeta,
  createInitialPropsConsoleState,
  cycleRuneBladeState,
  masksToRuneBlades,
  resetActivePropState,
  runeBladesToMasks,
  syncPropsConsoleFromSnapshot,
  type EnergyDemoState,
  type PropTabId,
  type PropTeamSide,
  type PropsConsoleState,
  type RuneBladeState,
  type SpinDirMode,
  type TechCoreJointsState,
  type TechCorePoseState,
  type VerdictChoice,
} from './console/propsConsoleState';
export {
  REFEREE_GRID_ACTIONS,
  type RefereeGridActionDef,
} from './console/RefereeActionGrid';

export interface HudConsoleProps {
  defaultCollapsed?: boolean;
  defaultTab?: 'referee' | 'props';
  defaultVerdictOpen?: boolean;
  session?: WebLocalSession;
  onRefereeCommand?: (action: string, targetId?: number, value?: number) => void;
  onPropsPatch?: (patch: Partial<RenderPropState>, state: PropsConsoleState) => void;
  onLocateProp?: (prop: PropTabId, team: PropTeamSide) => void;
  onLaunchDart?: (team: PropTeamSide, target: PropsConsoleState['station']['dartTarget']) => void;
  className?: string;
}

/**
 * Collapsible 400px bottom-right arena console anchored above the minimap (matching 400px minimap width):
 * - Referee tab: 3×3 tactical command grid and 3-way verdict submenu
 * - Props tab: 1:1 Native 5-prop debugger (outpost, base, power rune, tech core, dart station)
 */
export function HudConsole({
  defaultCollapsed = false,
  defaultTab = 'referee',
  defaultVerdictOpen = false,
  session,
  onRefereeCommand,
  onPropsPatch,
  onLocateProp,
  onLaunchDart,
  className = '',
}: HudConsoleProps) {
  const activeSession = session ?? simMasterRuntime.session;
  const matchSnapshot = useAppStore((s) => s.matchSnapshot);
  const pushToast = useAppStore((s) => s.pushToast);

  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [tab, setTab] = useState<'referee' | 'props'>(defaultTab);
  const [verdictMenuOpen, setVerdictMenuOpen] = useState(defaultVerdictOpen);
  const [propsState, setPropsState] = useState<PropsConsoleState>(() => {
    const base = createInitialPropsConsoleState();
    try {
      return syncPropsConsoleFromSnapshot(base, activeSession.getArenaPropUiSnapshot());
    } catch {
      return base;
    }
  });

  useEffect(() => {
    setPropsState((prev) =>
      syncPropsConsoleFromSnapshot(prev, activeSession.getArenaPropUiSnapshot()),
    );
    return activeSession.subscribeArenaProps((snap) => {
      setPropsState((prev) => syncPropsConsoleFromSnapshot(prev, snap));
    });
  }, [activeSession]);

  // Keep HP sliders in sync when Referee / MatchSnapshot updates (e.g. battle damage or scoreboard edits)
  useEffect(() => {
    if (!matchSnapshot) return;
    setPropsState((prev) =>
      syncPropsConsoleFromSnapshot(prev, activeSession.getArenaPropUiSnapshot()),
    );
  }, [
    activeSession,
    matchSnapshot?.redBaseHp,
    matchSnapshot?.blueBaseHp,
    matchSnapshot?.redOutpostHp,
    matchSnapshot?.blueOutpostHp,
    matchSnapshot?.resetSequence,
    matchSnapshot?.stage,
  ]);

  const dispatchRef = (action: string, targetId?: number, value?: number, toastLabel?: string) => {
    if (action === 'verdict-menu') {
      setVerdictMenuOpen((v) => !v);
      return;
    }
    const robots = matchSnapshot?.robots ?? [];
    if (action === 'yellow-both' && robots.length > 0) {
      for (const r of robots) onRefereeCommand?.('yellow-card', r.robotId);
      if (toastLabel) pushToast('info', `裁判指令：${toastLabel}`);
      return;
    }
    if (action === 'eject-all' && robots.length > 0) {
      for (const r of robots) onRefereeCommand?.('red-card', r.robotId);
      if (toastLabel) pushToast('info', `裁判指令：${toastLabel}`);
      return;
    }
    if (action === 'revive-all' && robots.length > 0) {
      for (const r of robots) onRefereeCommand?.('revive', r.robotId);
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
    if (toastLabel) pushToast('info', `裁判指令：${toastLabel}`);
  };

  const handlePropCommand = useCallback(
    (cmd: ArenaPropCommand) => {
      const uiSnap = activeSession.applyPropCommand(cmd);
      setPropsState((prev) => {
        const next = syncPropsConsoleFromSnapshot(prev, uiSnap);
        // Sync updated Referee MatchSnapshot to store when HP was committed
        if (
          (cmd.type === 'setBaseHp' && cmd.commit) ||
          (cmd.type === 'setOutpostHp' && cmd.commit) ||
          cmd.type === 'resetDevice' ||
          cmd.type === 'resetAll'
        ) {
          useAppStore.getState().setMatchSnapshot(activeSession.getLatestMatchSnapshot());
        }
        // Only notify external `onPropsPatch` listener when a custom non-runtime callback is injected
        if (onPropsPatch && session) {
          onPropsPatch(activeSession.getLatestRenderFrame().props, next);
        }
        return next;
      });
    },
    [activeSession, onPropsPatch, session],
  );

  const handleSelectTeam = useCallback(
    (team: PropTeamSide) => {
      setPropsState((prev) => {
        const updated = { ...prev, team, energy: { ...prev.energy, team } };
        return syncPropsConsoleFromSnapshot(updated, activeSession.getArenaPropUiSnapshot());
      });
    },
    [activeSession],
  );

  const handleVerdictChoice = (choice: VerdictChoice) => {
    const winnerCode = choice === 'red-win' ? 1 : choice === 'blue-win' ? 2 : 0;
    const label =
      choice === 'red-win' ? '判红方胜利' : choice === 'blue-win' ? '判蓝方胜利' : '判双方平局';
    setVerdictMenuOpen(false);
    dispatchRef('abort', undefined, winnerCode, label);
  };

  const handleResetActiveProp = () => {
    handlePropCommand({
      type: 'resetDevice',
      device: propsState.activeProp,
      team: propsState.team,
    });
    pushToast(
      'info',
      `已复位${propsState.team === 'red' ? '红方' : '蓝方'}${PROP_TAB_LABELS[propsState.activeProp]}`,
    );
  };

  const handleResetAllProps = () => {
    handlePropCommand({ type: 'resetAll' });
    pushToast('info', '已复位全部场地道具');
  };

  const handleLocateProp = () => {
    if (onLocateProp) {
      onLocateProp(propsState.activeProp, propsState.team);
    } else {
      activeSession.locatePropCamera(propsState.activeProp, propsState.team);
      useAppStore.getState().setCameraMode(5);
      pushToast(
        'info',
        `视角已定位：${propsState.team === 'red' ? '红方' : '蓝方'}${PROP_TAB_LABELS[propsState.activeProp]}`,
      );
    }
  };

  const handleLaunchDart = () => {
    const teamSide = propsState.team;
    const target = propsState.station.dartTarget;
    setPropsState((prev) => ({
      ...prev,
      station: { ...prev.station, launchCount: prev.station.launchCount + 1 },
    }));
    if (onLaunchDart) {
      onLaunchDart(teamSide, target);
    } else {
      activeSession.launchDartTest(teamSide, target);
      useAppStore.getState().setMatchSnapshot(activeSession.getLatestMatchSnapshot());
      pushToast(
        'warning',
        `已触发${teamSide === 'red' ? '红方' : '蓝方'}飞镖发射测试（第 ${propsState.station.launchCount + 1} 发）`,
      );
    }
  };

  const manualOverride = propsState.manualOverrideMask !== 0;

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

  return (
    <div
      className={`w-[400px] max-w-[95vw] rounded-[4px] bg-[rgba(20,26,35,0.92)] border border-[#3E5066] px-[9px] py-[6px] select-none ${className}`}
      style={{
        boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.06), 0 8px 26px rgba(0, 0, 0, 0.62)',
      }}
      data-hud-console
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setTab('referee')}
            className={`px-3 py-[4px] rounded-[3px] text-[12.2px] font-bold cursor-pointer transition-colors ${
              tab === 'referee'
                ? 'bg-[#55B59C] text-white border border-[#66C4AC]'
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
            <span className="ml-1 text-[10.8px] font-semibold text-[#FFD79A]">已手动接管道具</span>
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

      {tab === 'referee' ? (
        <RefereeActionGrid
          matchStage={matchSnapshot?.stage}
          verdictMenuOpen={verdictMenuOpen}
          onDispatch={dispatchRef}
          onVerdictChoice={handleVerdictChoice}
        />
      ) : (
        <ArenaPropsDebugger
          propsState={propsState}
          onSelectPropTab={(activeProp) => setPropsState((prev) => ({ ...prev, activeProp }))}
          onSelectTeam={handleSelectTeam}
          onPropCommand={handlePropCommand}
          onSetDartTarget={(dartTarget) =>
            setPropsState((prev) => ({ ...prev, station: { ...prev.station, dartTarget } }))
          }
          onLocateProp={handleLocateProp}
          onResetActiveProp={handleResetActiveProp}
          onResetAllProps={handleResetAllProps}
          onLaunchDart={handleLaunchDart}
        />
      )}
    </div>
  );
}
