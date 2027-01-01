import { MatchStage, type MatchSnapshot } from '@/contracts';
import type { ArenaHudMemberInfo, ArenaHudRootProps } from '../hudTypes';
import type { RosterSlotMeta } from '../hudUtils';
import type { AnchorPos } from './scoreboardHelpers';
import {
  RoundEditorPopup,
  ValueEditorPopup,
  type RoundEditorState,
  type ValueEditorState,
} from './ScoreboardInlineEditors';
import {
  RobotPrecisionRefereeMenu,
  type RobotContextMenuState,
} from './RobotPrecisionRefereeMenu';
import { RobotHoverPopup } from './RobotHoverPopup';

export type { RoundEditorState, ValueEditorState } from './ScoreboardInlineEditors';
export type { RobotContextMenuState } from './RobotPrecisionRefereeMenu';

export interface HoverPopoverState {
  meta: RosterSlotMeta;
  pos: AnchorPos;
}

export interface ScoreboardPopoversProps {
  snapshot: MatchSnapshot;
  membersByRobotId?: ReadonlyMap<number, ArenaHudMemberInfo>;
  canManageRoom?: boolean;
  /** Private combat telemetry gate: true ONLY for Solo, Host/ActingHost/Admin, or Spectator. */
  canInspectTelemetry?: boolean;
  /** Alias for `canInspectTelemetry` kept for backwards compatibility with callers/tests. */
  canInspectRobotHover?: boolean;
  localRobotId?: number | null;
  hoverInfo: HoverPopoverState | null;
  ctxMenu: RobotContextMenuState | null;
  valEditor: ValueEditorState | null;
  roundEditor: RoundEditorState | null;
  onHoverPopupEnter?: () => void;
  onHoverPopupLeave?: () => void;
  onCloseCtxMenu: () => void;
  onCloseValEditor: () => void;
  onCloseRoundEditor: () => void;
  onValDraftChange: (draft: string) => void;
  onCommitValEditor: (closeAfter: boolean, overrideVal?: number) => void;
  onRoundEditorChange: (updater: (prev: RoundEditorState | null) => RoundEditorState | null) => void;
  onCommitRoundEditor: () => void;
  onRefereeAction?: (action: string, targetRobotId?: number, value?: number) => void;
  onMemberAction?: ArenaHudRootProps['onMemberAction'];
}

/** Renders the active scoreboard popover (hover detail, Host/Admin precision referee menu, value editor, or round editor). */
export function ScoreboardPopovers({
  snapshot,
  membersByRobotId,
  canManageRoom = true,
  canInspectTelemetry,
  canInspectRobotHover,
  localRobotId = null,
  hoverInfo,
  ctxMenu,
  valEditor,
  roundEditor,
  onHoverPopupEnter,
  onHoverPopupLeave,
  onCloseCtxMenu,
  onCloseValEditor,
  onCloseRoundEditor,
  onValDraftChange,
  onCommitValEditor,
  onRoundEditorChange,
  onCommitRoundEditor,
  onRefereeAction,
  onMemberAction,
}: ScoreboardPopoversProps) {
  const resolvedCanInspectTelemetry =
    canInspectTelemetry ??
    canInspectRobotHover ??
    (canManageRoom || localRobotId === null || localRobotId <= 0);
  const hoveredUnit = hoverInfo
    ? snapshot.robots.find((r) => r.robotId === hoverInfo.meta.robotId)
    : undefined;
  const hoveredMember = hoverInfo ? membersByRobotId?.get(hoverInfo.meta.robotId) : undefined;

  const ctxUnit = ctxMenu
    ? snapshot.robots.find((r) => r.robotId === ctxMenu.meta.robotId)
    : undefined;
  const ctxMember = ctxMenu ? membersByRobotId?.get(ctxMenu.meta.robotId) : undefined;

  return (
    <>
      {hoverInfo && !ctxMenu && !valEditor && !roundEditor && (
        <RobotHoverPopup
          hoverInfo={hoverInfo}
          unit={hoveredUnit}
          member={hoveredMember}
          localRobotId={localRobotId}
          canInspectTelemetry={resolvedCanInspectTelemetry}
          onMouseEnter={onHoverPopupEnter}
          onMouseLeave={onHoverPopupLeave}
        />
      )}

      {ctxMenu && (canManageRoom || (snapshot.stage === MatchStage.NotStarted && localRobotId === ctxMenu.meta.robotId)) && (
        <RobotPrecisionRefereeMenu
          key={ctxMenu.meta.robotId}
          ctxMenu={ctxMenu}
          canManageRoom={canManageRoom}
          unit={ctxUnit}
          member={ctxMember}
          localRobotId={localRobotId}
          onClose={onCloseCtxMenu}
          onRefereeAction={onRefereeAction}
          onMemberAction={onMemberAction}
        />
      )}

      {valEditor && canManageRoom && (
        <ValueEditorPopup
          snapshot={snapshot}
          valEditor={valEditor}
          onClose={onCloseValEditor}
          onDraftChange={onValDraftChange}
          onCommit={onCommitValEditor}
        />
      )}

      {roundEditor && canManageRoom && (
        <RoundEditorPopup
          roundEditor={roundEditor}
          onClose={onCloseRoundEditor}
          onChange={onRoundEditorChange}
          onCommit={onCommitRoundEditor}
        />
      )}
    </>
  );
}
