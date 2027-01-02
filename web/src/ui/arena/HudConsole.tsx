import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { MatchStage, type RenderPropState } from '@/contracts';
import { useI18n } from '@/i18n';
import { publishHostMatchTickNow } from '@/app/runtime/commands/RefereeCommands';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { arenaPropCommandToProto, type ArenaPropCommand, type WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import {
  createInitialPropsConsoleState,
  getPropTabLabel,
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
  refereeOnly?: boolean;
  defaultTab?: 'referee' | 'props';
  defaultVerdictOpen?: boolean;
  session?: WebLocalSession;
  onRefereeCommand?: (action: string, targetId?: number, value?: number) => void;
  onPropsPatch?: (patch: Partial<RenderPropState>, state: PropsConsoleState) => void;
  onLocateProp?: (prop: PropTabId, team: PropTeamSide) => void;
  className?: string;
}

/**
 * Collapsible 400px bottom-right arena console anchored above the minimap (matching 400px minimap width):
 * - Referee tab: 3×3 tactical command grid and 3-way verdict submenu
 * - Props tab: 1:1 Native 5-prop debugger (outpost, base, power rune, tech core, dart station)
 */
export function HudConsole({
  defaultCollapsed = false,
  refereeOnly = false,
  defaultTab = 'referee',
  defaultVerdictOpen = false,
  session,
  onRefereeCommand,
  onPropsPatch,
  onLocateProp,
  className = '',
}: HudConsoleProps) {
  const { t } = useI18n();
  const activeSession = session ?? simMasterRuntime.session;
  const matchStage = useAppStore((s) => s.matchSnapshot?.stage);
  const hasProps = useAppStore((s) => !refereeOnly && s.arenaCatalog.find((arena) => arena.id === s.arenaId)?.format === '7V7');
  const pushToast = useAppStore((s) => s.pushToast);

  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [selectedTab, setTab] = useState(defaultTab);
  const tab = hasProps ? selectedTab : 'referee';
  const showProps = !collapsed && tab === 'props';
  const [verdictMenuOpen, setVerdictMenuOpen] = useState(defaultVerdictOpen);
  const [propsState, setPropsState] = useState<PropsConsoleState>(() => {
    const base = createInitialPropsConsoleState();
    try {
      if (showProps && typeof activeSession.getArenaPropUiSnapshot === 'function') {
        return syncPropsConsoleFromSnapshot(base, activeSession.getArenaPropUiSnapshot());
      }
      return base;
    } catch {
      return base;
    }
  });
  const propsStateRef = useRef(propsState);
  propsStateRef.current = propsState;

  useLayoutEffect(() => {
    if (!hasProps) {
      setTab('referee');
      return;
    }
    // Avoid projecting the full animated mechanism debugger for the default referee tab.
    // Read once before painting the revealed tab, then follow motion and HP edits.
    if (!showProps) return;
    const refresh = () => {
      const snap = activeSession.getArenaPropUiSnapshot?.();
      if (snap) setPropsState((prev) => syncPropsConsoleFromSnapshot(prev, snap));
    };
    refresh();
    const unsubscribe = activeSession.subscribeArenaProps?.((snap) => {
      setPropsState((prev) => syncPropsConsoleFromSnapshot(prev, snap));
    });
    const unsubscribeHp = useAppStore.subscribe(({ matchSnapshot: next }, { matchSnapshot: prev }) => {
      if (next && next !== prev && (next.redBaseHp !== prev?.redBaseHp || next.blueBaseHp !== prev?.blueBaseHp ||
          next.redOutpostHp !== prev?.redOutpostHp || next.blueOutpostHp !== prev?.blueOutpostHp ||
          next.resetSequence !== prev?.resetSequence || next.stage !== prev?.stage)) refresh();
    });
    return () => { unsubscribe?.(); unsubscribeHp(); };
  }, [activeSession, hasProps, showProps]);

  const dispatchRef = (action: string, targetId?: number, value?: number) => {
    if (action === 'verdict-menu') {
      setVerdictMenuOpen((v) => !v);
      return;
    }
    if (onRefereeCommand) {
      const resolvedAction =
        action === 'pause-toggle'
          ? matchStage === MatchStage.Paused
            ? 'resume'
            : 'pause'
          : action;
      onRefereeCommand(resolvedAction, targetId, value);
      return;
    }
    // Forward 'pause-toggle' directly so RefereeCommands resolves against the live session stage.
    useAppStore.getState().commands.applyRefereeCommand?.(action, targetId, value);
  };

  const handlePropCommand = useCallback(
    (cmd: ArenaPropCommand) => {
      const mp = !session ? simMasterRuntime?.multiplayer : undefined;
      const mpSnap = mp?.getSnapshot?.();
      const inLiveMp = Boolean(mpSnap?.roomCode && mpSnap.status !== 'idle');
      const protoProp = inLiveMp ? arenaPropCommandToProto(cmd) : null;

      if (inLiveMp && mp && !mpSnap?.isHost) {
        // Non-host Admin routes prop override over Ch3 to Acting Host without local bypass!
        if (protoProp) {
          mp.sendPropOverrideIntent(protoProp);
        }
        return;
      }

      const refereeMutated =
        (cmd.type === 'setBaseHp' && cmd.commit) ||
        (cmd.type === 'setOutpostHp' && cmd.commit) ||
        cmd.type === 'setEnergySpec' ||
        cmd.type === 'resetDevice' ||
        cmd.type === 'resetAll';

      const uiSnap = activeSession.applyPropCommand(cmd);
      const nextState = syncPropsConsoleFromSnapshot(propsStateRef.current, uiSnap);
      propsStateRef.current = nextState;
      setPropsState(nextState);
      // Sync updated Referee MatchSnapshot & external callbacks outside React state updaters.
      if (refereeMutated) {
        useAppStore.getState().setMatchSnapshot(activeSession.getLatestMatchSnapshot());
      }
      if (onPropsPatch && session) {
        onPropsPatch(activeSession.getLatestRenderFrame().props, nextState);
      }

      if (inLiveMp && mp && mpSnap?.isHost) {
        if (protoProp) {
          mp.publishAuthoritativePropOverride(protoProp);
        }
        if (refereeMutated) {
          publishHostMatchTickNow({ session: activeSession, multiplayer: mp });
        }
      }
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

  const handleSelectPropTab = useCallback((activeProp: PropTabId) => {
    setPropsState((prev) => {
      const next = prev.activeProp === activeProp ? prev : { ...prev, activeProp };
      propsStateRef.current = next;
      return next;
    });
  }, []);

  const handleVerdictChoice = (choice: VerdictChoice) => {
    const winnerCode = choice === 'red-win' ? 1 : choice === 'blue-win' ? 2 : 0;
    setVerdictMenuOpen(false);
    dispatchRef('abort', undefined, winnerCode);
  };

  const handleResetActiveProp = useCallback(() => {
    const cur = propsStateRef.current;
    handlePropCommand({
      type: 'resetDevice',
      device: cur.activeProp,
      team: cur.team,
    });
    const teamLabel = cur.team === 'red' ? t('web.team.red') : t('web.team.blue');
    pushToast(
      'info',
      t('web.props.resetToast', teamLabel, getPropTabLabel(cur.activeProp, t)),
      2400,
      'prop:reset',
    );
  }, [handlePropCommand, pushToast, t]);

  const handleResetAllProps = useCallback(() => {
    handlePropCommand({ type: 'resetAll' });
    pushToast('info', t('web.props.resetAllToast'), 2400, 'prop:reset');
  }, [handlePropCommand, pushToast, t]);

  const handleLocateProp = useCallback(() => {
    const cur = propsStateRef.current;
    if (onLocateProp) {
      onLocateProp(cur.activeProp, cur.team);
    } else {
      activeSession.locatePropCamera(cur.activeProp, cur.team);
      useAppStore.getState().setCameraMode(5);
      const teamLabel = cur.team === 'red' ? t('web.team.red') : t('web.team.blue');
      pushToast(
        'info',
        t('web.props.locateToast', teamLabel, getPropTabLabel(cur.activeProp, t)),
        2400,
        'prop:locate',
      );
    }
  }, [activeSession, onLocateProp, pushToast, t]);

  const manualOverride = propsState.manualOverrideMask !== 0;

  if (collapsed) {
    return (
      <div className={`flex justify-end ${className}`} data-hud-console-collapsed>
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          className="px-3 py-1.5 rounded-[4px] bg-[rgba(24,29,37,0.89)] border border-[#4B5B70] text-[12.5px] font-semibold text-[#DAE2EC] hover:border-[#00B4D8] hover:text-white cursor-pointer flex items-center gap-1.5 shadow-lg"
          title={hasProps ? t('web.console.expandBothTooltip') : t('web.console.expandRefTooltip')}
        >
          <span className="text-[#7CE6FC] font-bold">«</span>
          <span>{hasProps ? t('web.console.refAndProps') : t('web.console.refereeTab')}</span>
        </button>
      </div>
    );
  }

  return (
    <div
      className={`w-[400px] max-w-[95vw] rounded-[4px] bg-[rgba(24,29,37,0.93)] border border-[#4B5B70] px-[9px] py-[6px] select-none ${className}`}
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
            {t('web.console.refereeTab')}
          </button>
          {hasProps && (
            <button
              type="button"
              onClick={() => setTab('props')}
              className={`px-3 py-[4px] rounded-[3px] text-[12.2px] font-bold cursor-pointer transition-colors ${
                tab === 'props'
                  ? 'bg-[#D69848] text-[#141922] border border-[#E8AE60]'
                  : 'bg-[#2B3340] text-[#C4D1E0] border border-[#444F60] hover:text-white'
              }`}
            >
              {t('web.console.propsTab')}
            </button>
          )}
          {manualOverride && tab === 'props' && (
            <span className="ml-1 text-[10.8px] font-semibold text-[#FFD79A]">{t('web.console.manualOverride')}</span>
          )}
        </div>
        <button
          type="button"
          data-hud-console-collapse
          onClick={() => setCollapsed(true)}
          className="px-1.5 py-0.5 text-[11.5px] text-[#A5B8CD] hover:text-white cursor-pointer"
          title={t('web.console.collapseTooltip')}
        >
          {t('web.console.collapse')}
        </button>
      </div>

      {tab === 'referee' ? (
        <RefereeActionGrid
          matchStage={matchStage}
          verdictMenuOpen={verdictMenuOpen}
          onDispatch={dispatchRef}
          onVerdictChoice={handleVerdictChoice}
        />
      ) : (
        <ArenaPropsDebugger
          propsState={propsState}
          onSelectPropTab={handleSelectPropTab}
          onSelectTeam={handleSelectTeam}
          onPropCommand={handlePropCommand}
          onLocateProp={handleLocateProp}
          onResetActiveProp={handleResetActiveProp}
          onResetAllProps={handleResetAllProps}
        />
      )}
    </div>
  );
}
