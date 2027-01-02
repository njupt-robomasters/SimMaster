import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MatchStage, type MatchSnapshot } from '@/contracts';
import { isTextEntryTarget } from '@/ui/common/isTextEntryTarget';
import type { ArenaHudRootProps, ScoreboardEditTarget } from '../../hudTypes';
import { computeScoreboardEditBounds, getRosterForArena, type RosterSlotMeta } from '../../hudUtils';
import { HOVER_POPUP_WIDTH } from '../RobotHoverPopup';
import { computeAnchoredPos, ROBOT_MENU_WIDTH } from '../scoreboardHelpers';
import type {
  HoverPopoverState,
  RobotContextMenuState,
  RoundEditorState,
  ValueEditorState,
} from '../ScoreboardPopovers';

const HOVER_LEAVE_DELAY_MS = 180;

interface ScoreboardAccess {
  canManageRoom: boolean;
  localRobotId?: number | null;
  canInspectTelemetry: boolean;
  controlsOnly: boolean;
  hudScale: number;
}

type ScoreboardActions = Pick<ArenaHudRootProps, 'onAttachRobot' | 'onRefereeAction' | 'onScoreEdit'>;

export function useScoreboardPopovers(
  snapshot: MatchSnapshot,
  { canManageRoom, canInspectTelemetry, controlsOnly, hudScale, localRobotId }: ScoreboardAccess,
  { onAttachRobot, onRefereeAction: dispatchReferee, onScoreEdit }: ScoreboardActions,
) {
  const [hoverInfo, setHoverInfo] = useState<HoverPopoverState | null>(null);
  const [ctxMenu, setCtxMenu] = useState<RobotContextMenuState | null>(null);
  const [valEditor, setValEditor] = useState<ValueEditorState | null>(null);
  const [roundEditor, setRoundEditor] = useState<RoundEditorState | null>(null);

  // Both rosters use the same data attribute. A mask or viewport change can move an open target.
  const barRef = useRef<HTMLDivElement>(null);
  const menuRobotId = ctxMenu?.meta.robotId;
  useLayoutEffect(() => {
    if (menuRobotId === undefined) return;
    const button = barRef.current?.querySelector(`[data-roster-card="${menuRobotId}"]`);
    if (!button) return;
    const update = () => {
      const pos = computeAnchoredPos(button.getBoundingClientRect(), ROBOT_MENU_WIDTH);
      setCtxMenu((menu) => menu && (menu.pos.left !== pos.left || menu.pos.top !== pos.top) ? { ...menu, pos } : menu);
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [menuRobotId, controlsOnly, hudScale]);

  const hoverCloseTimerRef = useRef<number | null>(null);

  const cancelHoverCloseTimer = useCallback(() => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const closeAllFloating = useCallback(() => {
    cancelHoverCloseTimer();
    setHoverInfo(null);
    setCtxMenu(null);
    setValEditor(null);
    setRoundEditor(null);
  }, [cancelHoverCloseTimer]);

  useEffect(() => () => cancelHoverCloseTimer(), [cancelHoverCloseTimer]);

  const hasFloatingOpenRef = useRef(false);
  hasFloatingOpenRef.current = Boolean(ctxMenu || valEditor || roundEditor);
  const onAttachRobotRef = useRef(onAttachRobot);
  onAttachRobotRef.current = onAttachRobot;
  const editableSeat = !canManageRoom && snapshot.stage === MatchStage.NotStarted ? localRobotId : null;
  const editableSeatRef = useRef(editableSeat);
  editableSeatRef.current = editableSeat;
  const canManageRoomRef = useRef(canManageRoom);
  canManageRoomRef.current = canManageRoom;
  const canInspectTelemetryRef = useRef(canInspectTelemetry);
  canInspectTelemetryRef.current = canInspectTelemetry;

  useEffect(() => {
    closeAllFloating();
  }, [snapshot.arenaId, snapshot.resetSequence, canManageRoom, editableSeat, closeAllFloating]);

  useEffect(() => {
    if (!controlsOnly) return;
    cancelHoverCloseTimer();
    setHoverInfo(null);
  }, [controlsOnly, cancelHoverCloseTimer]);

  useEffect(() => {
    if (!ctxMenu && !valEditor && !roundEditor) return;
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' && e.code !== 'Escape') return;
      const targetEl = e.target instanceof Element ? e.target : null;
      if (isTextEntryTarget(e.target) && targetEl?.closest('[data-robot-context-menu]')) {
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      closeAllFloating();
    };
    const onPointerDownCapture = (e: PointerEvent) => {
      const target = e.target;
      const el =
        target instanceof Element
          ? target
          : target instanceof Node
            ? target.parentElement
            : null;
      if (
        el?.closest('[data-robot-context-menu], [data-value-editor-popup], [data-round-editor-popup], [data-uid-popover-floating]')
      ) {
        return;
      }
      closeAllFloating();
    };
    window.addEventListener('keydown', onKeyCapture, true);
    window.addEventListener('pointerdown', onPointerDownCapture, true);
    return () => {
      window.removeEventListener('keydown', onKeyCapture, true);
      window.removeEventListener('pointerdown', onPointerDownCapture, true);
    };
  }, [ctxMenu, valEditor, roundEditor, closeAllFloating]);

  // RTF and pose changes should not rebuild the SVG plates. Resolve edit bounds on click.
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const openValueEditorAt = useCallback((target: ScoreboardEditTarget, rect: DOMRect) => {
    if (!canManageRoomRef.current) return;
    const snapshot = snapshotRef.current;
    closeAllFloating();
    if (target === 'rounds') {
      setRoundEditor({
        pos: computeAnchoredPos(rect, 252),
        curDraft: String(Math.max(1, snapshot.currentRound)),
        totDraft: String(Math.max(1, snapshot.totalRounds)),
      });
      return;
    }
    const bounds = computeScoreboardEditBounds(target, snapshot);
    setValEditor({
      target,
      pos: computeAnchoredPos(rect, 236),
      draft: String(bounds.current),
    });
  }, [closeAllFloating]);

  const commitValueEditor = (closeAfter: boolean, overrideVal?: number) => {
    if (!valEditor) return;
    const bounds = computeScoreboardEditBounds(valEditor.target, snapshot);
    const parsed = overrideVal ?? Number.parseInt(valEditor.draft.trim(), 10);
    const clamped = Number.isFinite(parsed)
      ? Math.max(bounds.min, Math.min(bounds.max, parsed))
      : bounds.current;
    setValEditor((prev) => (prev ? { ...prev, draft: String(clamped) } : null));
    // The primary bar represents a different referee field on each arena.
    // Both the scoreboard and the masked referee shortcuts share this editor.
    const { target } = valEditor;
    const primary = target === 'red-base-hp' || target === 'blue-base-hp';
    const red = target === 'red-base-hp';
    if (primary && snapshot.arenaId === 'rmul2027_1v1') {
      const [{ robotId }] = getRosterForArena(snapshot.arenaId, red ? 'red' : 'blue');
      dispatchReferee?.('set-robot-hp', robotId, clamped);
    } else {
      const field = primary && snapshot.arenaId === 'rmul2027_3v3' ? (red ? 'red-control' : 'blue-control') : target;
      if (onScoreEdit) onScoreEdit(field, clamped);
      else if (field === 'red-gold') dispatchReferee?.('add-gold', 1, clamped - snapshot.redGold);
      else if (field === 'blue-gold') dispatchReferee?.('add-gold', 2, clamped - snapshot.blueGold);
      else dispatchReferee?.(`set-${field}`, undefined, clamped);
    }
    if (closeAfter) setValEditor(null);
  };

  const commitRoundEditor = () => {
    if (!roundEditor) return;
    const parsedTot = Number.parseInt(roundEditor.totDraft.trim(), 10);
    const tot = Math.max(
      1,
      Math.min(99, Number.isFinite(parsedTot) ? parsedTot : Math.max(1, snapshot.totalRounds)),
    );
    const parsedCur = Number.parseInt(roundEditor.curDraft.trim(), 10);
    const cur = Math.max(
      1,
      Math.min(tot, Number.isFinite(parsedCur) ? parsedCur : Math.max(1, snapshot.currentRound)),
    );
    onScoreEdit?.('rounds', cur, tot);
    if (!onScoreEdit) dispatchReferee?.('set-rounds', cur, tot);
    setRoundEditor(null);
  };

  const handleRosterClick = useCallback(
    (robotId: number) => {
      closeAllFloating();
      onAttachRobotRef.current?.(robotId);
    },
    [closeAllFloating],
  );

  const handleRosterHoverStart = useCallback(
    (meta: RosterSlotMeta, rect: DOMRect) => {
      if (hasFloatingOpenRef.current) return;
      cancelHoverCloseTimer();
      const estHeight = canInspectTelemetryRef.current ? 224 : 164;
      setHoverInfo({ meta, pos: computeAnchoredPos(rect, HOVER_POPUP_WIDTH, estHeight) });
    },
    [cancelHoverCloseTimer],
  );

  const scheduleHoverClose = useCallback((robotId?: number) => {
    cancelHoverCloseTimer();
    hoverCloseTimerRef.current = window.setTimeout(() => {
      setHoverInfo((prev) => (robotId === undefined || prev?.meta.robotId === robotId ? null : prev));
      hoverCloseTimerRef.current = null;
    }, HOVER_LEAVE_DELAY_MS);
  }, [cancelHoverCloseTimer]);
  const handleHoverPopupLeave = useCallback(() => scheduleHoverClose(), [scheduleHoverClose]);

  const handleRosterRightClick = useCallback(
    (meta: RosterSlotMeta, rect: DOMRect) => {
      if (!canManageRoomRef.current && editableSeatRef.current !== meta.robotId) return;
      closeAllFloating();
      setCtxMenu({ meta, pos: computeAnchoredPos(rect, ROBOT_MENU_WIDTH) });
    },
    [closeAllFloating],
  );

  return {
    barRef,
    ctxMenu,
    openValueEditorAt,
    roster: {
      onClick: handleRosterClick,
      onHoverStart: handleRosterHoverStart,
      onHoverEnd: scheduleHoverClose,
      onRightClick: handleRosterRightClick,
    },
    popovers: {
      hoverInfo: controlsOnly ? null : hoverInfo,
      valEditor,
      roundEditor,
      onHoverPopupEnter: cancelHoverCloseTimer,
      onHoverPopupLeave: handleHoverPopupLeave,
      onCloseCtxMenu: () => setCtxMenu(null),
      onCloseValEditor: () => setValEditor(null),
      onCloseRoundEditor: () => setRoundEditor(null),
      onValDraftChange: (draft: string) => setValEditor((prev) => (prev ? { ...prev, draft } : null)),
      onCommitValEditor: commitValueEditor,
      onRoundEditorChange: setRoundEditor,
      onCommitRoundEditor: commitRoundEditor,
    },
  };
}
