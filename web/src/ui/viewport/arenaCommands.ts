import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { patchUserPreferences } from '@/app/UserPreferencesStore';
import { isVt13RemoteEligible } from '@/app/runtime/EngineInput';
import type { PlayerActionKind } from '@/contracts';
import { createLanguageTranslator } from '@/i18n';
import { formatRefereeNotice } from '@/i18n/formatRefereeNotice';
import type { RobotParameters } from '@/sim/types';
import { useAppStore } from '@/store';
import type { HudMemberAction, ScoreboardEditTarget } from '@/ui/hud/hudTypes';

export function updateDirectParams(patch: Partial<RobotParameters>) {
  if (patch.autoAimMode !== undefined) {
    patchUserPreferences({ directControlParams: { autoAimMode: patch.autoAimMode } });
  }
  const { updateRobotParams } = useAppStore.getState().commands;
  if (updateRobotParams) void updateRobotParams(patch);
  else simMasterRuntime.session.setRobotParameters(patch);
}

export function toggleArenaVt13() {
  const st = useAppStore.getState();
  if (isVt13RemoteEligible(st)) {
    st.toggleOverlay('vt13');
  } else if (st.openOverlays.vt13) {
    st.closeOverlay('vt13');
  }
}

export function toggleArenaSettings() {
  useAppStore.getState().toggleOverlay('settings');
}

export function handlePlayerAction(action: PlayerActionKind, amount?: number) {
  const st = useAppStore.getState();
  if (st.commands.sendPlayerAction) {
    st.commands.sendPlayerAction(action, amount);
  } else {
    simMasterRuntime.session.sendPlayerAction(action, amount);
    st.setMatchSnapshot(simMasterRuntime.session.getLatestMatchSnapshot());
  }
  if (action === 'upright-robot' && st.lobbyRules.allowRobotUpright) {
    const t = createLanguageTranslator(st.language);
    useAppStore.getState().pushToast('success', t('web.arenaCmd.uprightSuccess'), 2200, 'player:upright');
  }
}

export function handleToggleAimbotPreview() {
  const st = useAppStore.getState();
  const t = createLanguageTranslator(st.language);
  const cur = st.renderQuality.previewAimbotCamera;
  st.patchRenderQuality({ previewAimbotCamera: !cur });
  st.pushToast(
    'info',
    !cur ? t('web.arenaCmd.aimbotPreviewOn') : t('web.arenaCmd.aimbotPreviewOff'),
    2400,
    'camera:aimbot-preview',
  );
}

export function handleScoreEdit(target: ScoreboardEditTarget, value: number, extra?: number) {
  const st = useAppStore.getState();
  if (st.commands.editScoreboardField) {
    st.commands.editScoreboardField(target, value, extra);
    return;
  }
  if (target === 'rounds') {
    handleRefereeAction('set-rounds', value, extra);
  } else if (target === 'red-gold') {
    handleRefereeAction('add-gold', 1, value - (st.matchSnapshot?.redGold ?? 0));
  } else if (target === 'blue-gold') {
    handleRefereeAction('add-gold', 2, value - (st.matchSnapshot?.blueGold ?? 0));
  } else {
    handleRefereeAction(`set-${target}`, undefined, value);
  }
}

export function handleMemberAction(action: HudMemberAction, robotId: number, uid?: string) {
  const { commands, roomMembers, hostUid, ownerUid, identity } = useAppStore.getState();
  const member = roomMembers.find((m) => m.isOnline && m.uid === uid && m.role === 0 && m.robotId === robotId);
  const selfUid = identity?.publicPlayerId;
  if (!member || member.uid === hostUid || member.uid === selfUid || !selfUid) return;
  if (action === 'kick') {
    if (member.uid === ownerUid) return;
    if (hostUid === selfUid || (!member.isAdmin && roomMembers.some((m) => m.uid === selfUid && m.isAdmin))) {
      void commands.kickMember?.(member.uid);
    }
  } else if (hostUid === selfUid) {
    if (action === 'transfer-host') commands.transferHost?.(member.uid);
    else void commands.setMemberAdmin?.(member.uid, !member.isAdmin);
  }
}

export function handleRefereeAction(...args: [action: string, target?: number, value?: number]) {
  const st = useAppStore.getState();
  if (st.commands.applyRefereeCommand) {
    st.commands.applyRefereeCommand(...args);
    return;
  }
  simMasterRuntime.session.applyRefereeCommand(...args);
  const latest = simMasterRuntime.session.getLatestMatchSnapshot();
  st.setMatchSnapshot(latest);
  const [action, target, value] = args;
  const notice = formatRefereeNotice(action, target, value, { snapshot: latest, language: st.language });
  if (notice) st.pushToast(notice.kind, notice.message, notice.durationMs ?? 3000, notice.dedupeKey);
}

export function handleSelectPracticeRune(large: boolean) {
  const st = useAppStore.getState();
  const t = createLanguageTranslator(st.language);
  if (st.commands.selectPracticeRune) {
    st.commands.selectPracticeRune(large);
  } else {
    simMasterRuntime.session.selectPracticeRune(large);
  }
  st.pushToast(
    'info',
    large ? t('web.arenaCmd.practiceLargeRune') : t('web.arenaCmd.practiceSmallRune'),
    2400,
    'referee:practice-rune',
  );
}

export function handleRematch(canManageRoom: boolean, closeSupply: () => void) {
  const st = useAppStore.getState();
  if (st.currentRoom && !canManageRoom) {
    const t = createLanguageTranslator(st.language);
    st.pushToast('warning', t('web.arenaCmd.hostOnlyReset'));
    return;
  }
  handleRefereeAction('reset');
  closeSupply();
}

export function clearCustomUi() {
  simMasterRuntime.session.clearMcuCustomUiGraphics?.();
  useAppStore.getState().setMatchSnapshot(simMasterRuntime.session.getLatestMatchSnapshot());
  simMasterRuntime.engineBridge?.sendMcuClearCustomUi?.();
}
