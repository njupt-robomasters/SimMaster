import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Settings } from 'lucide-react';
import { useDefaultNickname } from '@/ui/common/identityActions';
import { formatRefereeRobotLabel, useI18n } from '@/i18n';
import {
  DEFAULT_BLUE_3V3_FORMATION, DEFAULT_RED_3V3_FORMATION,
  assign3v3FormationSlotWithSwap,
  assignFormationSlotWithSwap,
  canReceiveHostTransfer,
  createDefaultTeamFormation,
  formations3v3Equal,
  getDefaultLobbyRulesForMode,
  resolveTeam3v3Formation,
  type ArenaId, type CameraMode, type Formation3v3SlotKey, type FormationSlotKey, type FormationTeam,
  type LobbyRules, type MatchStartingFormations, type PlayerIdentityRecord, type RoomMemberView,
  type TeamSide, type TeamStartingFormation,
} from '@/contracts';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { preferredRoomName } from '@/app/roomNamePreferences';
import { formatMultiplayerErrorToast } from '@/app/runtime/RuntimeCommandRegistrar';
import type { UnifiedMultiplayerManager } from '@/net';
import { isRobotSeatAvailableInArena } from '@/net/sync/ArenaMapCodec';
import type { WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import { ArenaChamferFrame, SM_THEME, useHudScale } from './arenaTheme';
import { formatSeatBadge } from './room/roomMemberLinks';
import { isRoomMemberSpectator, selectRemovableRegularUids, selectRevocableAdminUids } from './room/roomMemberHelpers';
import { copyRoomText } from './room/roomClipboard';
import { HandheldRoom } from './room/HandheldRoom';
import { RoomCapsuleTrigger, type RoomCapsuleConnectionStatus } from './room/RoomCapsuleTrigger';
import { RoomFairnessSection } from './room/RoomFairnessSection';
import { RoomFormationSection, resolveFormationPermissions } from './room/RoomFormationSection';
import { RoomMembersAndAdminsSection } from './room/RoomMembersAndAdminsSection';
import { RoomMultiplayerSection } from './room/RoomMultiplayerSection';
import { GuestConnectionBanner, RoomPopoverHeader, type RoomPanelTabId } from './room/RoomPanelChrome';
import { useRoomPopoverBehavior } from './room/useRoomPopoverBehavior';

export { RoomFairnessSection, RoomFormationSection, getDefaultLobbyRulesForMode, resolveFormationPermissions };
export type { RoomPanelTabId };

export interface HudRoomPanelProps {
  session?: WebLocalSession;
  multiplayer?: UnifiedMultiplayerManager;
  onFormationChange?: (team: FormationTeam, formation: TeamStartingFormation) => void;
  onToggleAdmin?: (uid: string, nextAdmin: boolean) => void;
  onTransferHost?: (uid: string) => void;
  defaultExpanded?: boolean;
  defaultTab?: RoomPanelTabId;
  inline?: boolean;
  onDrawerClose?: () => void;
  competitionBlocked?: boolean;
  className?: string;
}

export function HudRoomPanel({
  session: sessionProp,
  multiplayer: multiplayerProp,
  onFormationChange,
  onToggleAdmin,
  onTransferHost,
  defaultExpanded = false,
  defaultTab = 'members',
  inline = false, onDrawerClose,
  competitionBlocked = false,
  className = '',
}: HudRoomPanelProps) {
  const { language, t } = useI18n();
  const defaultNickname = useDefaultNickname();
  const settingsLabel = t('web.roomPanel.roomSettings');
  const activeSession = sessionProp ?? simMasterRuntime.session;
  const activeMultiplayer = multiplayerProp ?? simMasterRuntime.multiplayer;
  const scale = useHudScale();
  const triggerRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const currentRoom = useAppStore((s) => s.currentRoom), roomMembers = useAppStore((s) => s.roomMembers);
  const hostUid = useAppStore((s) => s.hostUid), ownerUid = useAppStore((s) => s.ownerUid);
  const arenaId = useAppStore((s) => s.arenaId);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId), identity = useAppStore((s) => s.identity);
  const lobbyRules = useAppStore((s) => s.lobbyRules), capabilities = useAppStore((s) => s.capabilities);
  const selectedTeam = useAppStore((s) => s.selectedTeam), selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const commands = useAppStore((s) => s.commands), setArenaId = useAppStore((s) => s.setArenaId);
  const setCurrentRoom = useAppStore((s) => s.setCurrentRoom);
  const patchLobbyRules = useAppStore((s) => s.patchLobbyRules), pushToast = useAppStore((s) => s.pushToast);
  const blockingModalOpen = useAppStore(
    (s) => s.openOverlays.playerSettings || s.openOverlays.settings || s.openOverlays.identityModal
  );

  const [expanded, setExpanded] = useState(defaultExpanded);
  const [selectedTab, setActiveTab] = useState<RoomPanelTabId>(competitionBlocked ? 'settings' : defaultTab);
  useEffect(() => {
    if (competitionBlocked) setActiveTab('settings');
  }, [competitionBlocked]);
  const [remarkDraft, setRemarkDraft] = useState(() => identity?.displayName ?? '');
  const [enablingMultiplayer, setEnablingMultiplayer] = useState(false), [confirmLeaveSolo, setConfirmLeaveSolo] = useState(false);

  const selfUid = identity?.publicPlayerId ?? 'local-self';
  const selfMember = roomMembers.find(m => m.uid === selfUid && m.isVerifiedIdentity && m.isOnline);
  const isGuestPendingConnection = Boolean(currentRoom && !selfMember);
  const isPanelOpen = expanded || Boolean(onDrawerClose);

  const [formations, setFormations] = useState<MatchStartingFormations>(() => activeSession.getStartingFormations());
  const [mpAccess, setMpAccess] = useState(() => activeMultiplayer.getSnapshot());
  const anchorPos = useRoomPopoverBehavior({
    expanded: !onDrawerClose && expanded, setExpanded, blockingModalOpen, triggerRef, popoverRef, hudScale: scale,
  });

  // Subscribe to formation & multiplayer snapshots ONLY when expanded/drawer-open (or guest connecting).
  useEffect(() => {
    if (!isPanelOpen) return;
    setFormations(activeSession.getStartingFormations());
    return activeSession.subscribeFormations(setFormations);
  }, [activeSession, isPanelOpen]);

  useEffect(() => {
    if (!isPanelOpen && !isGuestPendingConnection) return;
    setMpAccess(activeMultiplayer.getSnapshot());
    return activeMultiplayer.subscribe(setMpAccess);
  }, [activeMultiplayer, isPanelOpen, isGuestPendingConnection]);
  useEffect(() => {
    if (!currentRoom && confirmLeaveSolo) setConfirmLeaveSolo(false);
  }, [currentRoom, confirmLeaveSolo]);

  useEffect(() => {
    if (identity?.displayName) setRemarkDraft(identity.displayName);
  }, [identity?.displayName]);

  const isLocalHost = !currentRoom || Boolean(selfMember && selfUid === hostUid);
  const isLocalActingHost = isLocalHost && !!ownerUid && ownerUid !== hostUid;
  const isLocalAdmin = Boolean(selfMember?.isAdmin);
  const canManageRoom = isLocalHost || isLocalAdmin;
  const settingsOnly = competitionBlocked && !canManageRoom;
  const activeTab = settingsOnly ? 'settings' : selectedTab;
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  useEffect(() => setCopiedKey(null), [expanded, activeTab, currentRoom?.roomCode]);
  const effectiveMembers = useMemo<RoomMemberView[]>(() => {
    if (roomMembers.length) return roomMembers;
    // An unconfirmed join never grants room or admin permissions.
    return [{
      uid: selfUid,
      displayName: identity?.displayName ?? (remarkDraft.trim() || defaultNickname),
      role: selectedTeam === 'spectator' ? 1 : 0,
      robotId: selectedTeam === 'spectator' ? 0 : selectedRobotId,
      profileId: selectedProfileId,
      isReady: !currentRoom, isAdmin: false, isOnline: !currentRoom,
      isVerifiedIdentity: !currentRoom && !!identity, joinSeq: 0,
      connectionPath: currentRoom ? 'connecting' : 'local-host', rttMs: -1,
      hasLocalEngine: capabilities.localEngineConnected,
    }];
  }, [
    roomMembers, currentRoom, selfUid, identity, remarkDraft, defaultNickname,
    selectedTeam, selectedRobotId, selectedProfileId, capabilities.localEngineConnected,
  ]);
  const specCount = effectiveMembers.filter(isRoomMemberSpectator).length;
  const playerCount = effectiveMembers.length - specCount;
  const capsuleConnectionStatus: RoomCapsuleConnectionStatus = !currentRoom
    ? 'solo'
    : isGuestPendingConnection
      ? (mpAccess.status === 'error' ? 'error' : 'connecting')
      : 'connected';
  const roleBadgeText = !currentRoom
    ? t('web.roomPanel.roleSolo')
    : isGuestPendingConnection
      ? (mpAccess.status === 'error' ? t('web.roomPanel.roleDisconnected') : t('web.roomPanel.roleConnecting'))
      : isLocalActingHost
        ? t('web.roomPanel.roleActingHost')
        : isLocalHost
          ? t('web.roomPanel.roleHost')
          : isLocalAdmin
            ? t('web.roomPanel.roleAdmin')
            : t('web.roomPanel.roleMember');
  const viewerTeam: TeamSide = currentRoom
    ? (selfMember && selfMember.role === 0 && selfMember.robotId > 0
      ? (selfMember.robotId >= 100 ? 'blue' : 'red')
      : 'spectator')
    : selectedTeam;
  const formationPerms = resolveFormationPermissions({ canManageRoom, viewerTeam });

  const copyValue = async (val: string, key: string, label: string, toastMessage?: string) => {
    try {
      await copyRoomText(val);
      setCopiedKey(key);
      pushToast('success', toastMessage ?? t('web.common.copiedNamed', label), undefined, `room:copy:${key}`);
    } catch {
      pushToast('info', t('web.common.namedValue', label, val), undefined, `room:copy:${key}`);
    }
  };

  const applyRulePatch = (patch: Partial<LobbyRules>) => {
    if (!canManageRoom) return;
    // In a room, only the confirmed host update may change the local rules.
    if (currentRoom && (multiplayerProp || !commands.updateLobbyRules)) {
      activeMultiplayer.applyLobbyRules(patch);
      return;
    }
    if (!currentRoom) patchLobbyRules(patch);
    if (!currentRoom && patch.allowManualSentryControl === false && !commands.updateLobbyRules) {
      const st = useAppStore.getState();
      if (st.selectedTeam !== 'spectator' && st.selectedRobotId > 0 && st.selectedRobotId % 100 === 7) {
        st.pushToast('warning', t('web.roomPanel.sentryManualDisabled'), 3200, 'room:sentry-manual-disabled');
        if (st.commands.selectSeat) void st.commands.selectSeat(0, 1);
        else {
          st.setPlayerSelection({ team: 'spectator', robotId: 0 });
          st.setCameraMode(3);
        }
      }
    }
    void commands.updateLobbyRules?.({ ...lobbyRules, ...patch });
  };

  const handleArenaChange = (nextArenaId: ArenaId) => {
    if (!canManageRoom || nextArenaId === arenaId) return;
    const st = useAppStore.getState();
    const nextRules = getDefaultLobbyRulesForMode(nextArenaId, !!currentRoom);

    if (currentRoom) {
      activeMultiplayer.updateArena(nextArenaId, undefined, nextRules);
      return;
    }

    if (st.screen !== 'arena') setArenaId(nextArenaId);
    st.setLobbyRules(nextRules);
    void commands.updateLobbyRules?.(nextRules);

    if (st.screen === 'arena') {
      const canPreserveSeat =
        st.selectedTeam !== 'spectator' &&
        st.selectedRobotId > 0 &&
        isRobotSeatAvailableInArena(nextArenaId, st.selectedRobotId, nextRules);
      const nextTeam: TeamSide = canPreserveSeat ? st.selectedTeam : 'spectator';
      const nextRobotId = canPreserveSeat ? st.selectedRobotId : 0;
      const nextCamMode: CameraMode = canPreserveSeat
        ? (st.cameraMode === 3 ? 1 : st.cameraMode)
        : 3;

      if (commands.startSoloSession) {
        void commands.startSoloSession({
          arenaId: nextArenaId,
          venueId: st.venueId,
          profileId: st.selectedProfileId,
          robotId: nextRobotId,
          team: nextTeam,
          controlSource: st.controlSource,
          initialCameraMode: nextCamMode,
        });
      } else {
        st.setPlayerSelection({ arenaId: nextArenaId, team: nextTeam, robotId: nextRobotId });
        st.setCameraMode(nextCamMode);
        void activeSession
          .startArena(nextArenaId, st.venueId, st.selectedProfileId, nextRobotId, nextCamMode)
          .then(() => {
            const latestStore = useAppStore.getState();
            latestStore.setMatchSnapshot(activeSession.getLatestMatchSnapshot());
            latestStore.setPerfStats(activeSession.getPerformanceStats());
          });
      }
    }
  };

  const handleAssignFormationSlot = (team: FormationTeam, slot: FormationSlotKey, robotId: number) => {
    if (team && !(team === 'red' ? formationPerms.canEditRed : formationPerms.canEditBlue)) return;
    if (currentRoom) {
      const nextTeam = assignFormationSlotWithSwap(formations[team], slot, robotId);
      const nextAll: MatchStartingFormations = { ...formations, [team]: nextTeam };
      activeMultiplayer.updateStartingFormations(nextAll, team);
      onFormationChange?.(team, nextTeam);
      return;
    }
    const nextTeam = activeSession.setFormationSlot(team, slot, robotId);
    onFormationChange?.(team, nextTeam);
  };

  const handleAssign3v3FormationSlot = (team: FormationTeam, slot: Formation3v3SlotKey, robotId: number) => {
    if (team && !(team === 'red' ? formationPerms.canEditRed : formationPerms.canEditBlue)) return;
    if (currentRoom) {
      const current3v3 = resolveTeam3v3Formation(formations, team);
      const nextTeam3v3 = assign3v3FormationSlotWithSwap(current3v3, slot, robotId);
      const default3v3 = team === 'red' ? DEFAULT_RED_3V3_FORMATION : DEFAULT_BLUE_3V3_FORMATION;
      const key = team === 'red' ? 'red3v3' : 'blue3v3';
      const nextAll: MatchStartingFormations = { ...formations };
      if (formations3v3Equal(nextTeam3v3, default3v3)) {
        delete nextAll[key];
      } else {
        nextAll[key] = nextTeam3v3;
      }
      activeMultiplayer.updateStartingFormations(nextAll, team);
      return;
    }
    activeSession.set3v3FormationSlot(team, slot, robotId);
  };

  const handleResetFormations = (team?: FormationTeam) => {
    if (!formationPerms.canResetAny) return;
    if (team && !(team === 'red' ? formationPerms.canEditRed : formationPerms.canEditBlue)) return;
    const targetTeam = team ?? (formationPerms.canEditRed && formationPerms.canEditBlue ? undefined : formationPerms.canEditRed ? 'red' : 'blue');
    if (currentRoom) {
      let nextAll: MatchStartingFormations;
      if (arenaId === 'rmul2027_3v3') {
        nextAll = { ...formations };
        if (!targetTeam || targetTeam === 'red') delete nextAll.red3v3;
        if (!targetTeam || targetTeam === 'blue') delete nextAll.blue3v3;
      } else {
        nextAll = targetTeam
          ? { ...formations, [targetTeam]: createDefaultTeamFormation(targetTeam) }
          : {
              ...formations,
              red: createDefaultTeamFormation('red'),
              blue: createDefaultTeamFormation('blue'),
            };
      }
      activeMultiplayer.updateStartingFormations(nextAll, targetTeam);
      if (arenaId !== 'rmul2027_3v3') {
        if (!targetTeam || targetTeam === 'red') onFormationChange?.('red', nextAll.red);
        if (!targetTeam || targetTeam === 'blue') onFormationChange?.('blue', nextAll.blue);
      }
      pushToast('info', t('web.roomPanel.formationResetToast'), undefined, 'room:formation');
      return;
    }
    const nextAll = activeSession.resetTeamFormation(targetTeam, arenaId);
    if (arenaId !== 'rmul2027_3v3') {
      if (!targetTeam || targetTeam === 'red') onFormationChange?.('red', nextAll.red);
      if (!targetTeam || targetTeam === 'blue') onFormationChange?.('blue', nextAll.blue);
    }
    pushToast('info', t('web.roomPanel.formationResetToast'), undefined, 'room:formation');
  };

  const handleToggleAdmin = (uid: string, nextAdmin: boolean) => {
    if (!isLocalHost || uid === selfUid) return;
    void commands.setMemberAdmin?.(uid, nextAdmin);
    onToggleAdmin?.(uid, nextAdmin);
  };

  const handleTransferHost = (uid: string) => {
    const target = roomMembers.find(m => m.uid === uid);
    if (!isLocalHost || !target || !canReceiveHostTransfer(target, selfUid)) return;
    if (commands.transferHost?.(uid)) onTransferHost?.(uid);
  };

  const handleKickMember = (uid: string) => {
    const target = roomMembers.find(m => m.uid === uid);
    if (!target?.isVerifiedIdentity || uid === selfUid || uid === hostUid || uid === ownerUid) return;
    if (isLocalHost || (isLocalAdmin && !target.isAdmin)) void commands.kickMember?.(uid);
  };

  const handleKickBatch = (spectatorsOnly: boolean) => {
    if (!canManageRoom) return;
    const uids = selectRemovableRegularUids(roomMembers, { selfUid, hostUid, ownerUid }, spectatorsOnly);
    for (const uid of uids) void commands.kickMember?.(uid);
  };

  const handleRevokeAllAdmins = () => {
    if (!isLocalHost) return;
    const uids = selectRevocableAdminUids(roomMembers, { selfUid, hostUid, ownerUid });
    if (!commands.revokeAllAdmins?.()) return;
    for (const uid of uids) onToggleAdmin?.(uid, false);
  };

  const handleSaveRemark = () => {
    const name = remarkDraft.trim().slice(0, 32);
    if (name) void commands.renameIdentity?.(name);
  };

  const otherOnlineCount = roomMembers.filter(m => m.isOnline && m.uid !== selfUid).length;
  const startHostedRoom = useCallback(async (idRecord: PlayerIdentityRecord, roomName?: string) => {
    const st = useAppStore.getState();
    const nextRules = getDefaultLobbyRulesForMode(st.arenaId, true);
    st.setLobbyRules(nextRules);
    setEnablingMultiplayer(true);
    try {
      await st.commands.createRoom?.({
        roomName: preferredRoomName(idRecord.displayName, roomName),
        arenaId: st.arenaId,
        venueId: st.venueId,
        rules: nextRules,
        preserveArenaSession: true,
      });
    } finally {
      setEnablingMultiplayer(false);
    }
  }, []);

  const executeReturnToSolo = async () => {
    setConfirmLeaveSolo(false);
    if (!isLocalHost) return;
    await activeMultiplayer.closeRoom();
    const st = useAppStore.getState();
    const soloRules = getDefaultLobbyRulesForMode(st.arenaId, false);
    setCurrentRoom(null);
    st.setLobbyRules(soloRules);
    void commands.updateLobbyRules?.(soloRules);
    pushToast('info', t('web.roomPanel.returnedToSoloToast'));
  };

  const handleToggleMultiplayer = (nextEnabled: boolean, roomName?: string) => {
    if (nextEnabled) {
      if (currentRoom || enablingMultiplayer) return;
      if (identity) void startHostedRoom(identity, roomName);
      else useAppStore.getState().requestIdentityThen((created) => startHostedRoom(created, roomName));
      return;
    }
    if (!currentRoom || !isLocalHost) return;
    if (otherOnlineCount > 0) { setConfirmLeaveSolo(true); return; }
    void executeReturnToSolo();
  };

  const handleUpdateRoomAccess = (patch: { allowJoin?: boolean; publicVisible?: boolean }) => {
    if (!isLocalHost) return;
    activeMultiplayer.setRoomAccess(patch);
  };

  const seat = formatSeatBadge(selectedRobotId, selectedTeam === 'spectator' ? 1 : 0, t);
  const capsuleTitle = currentRoom ? currentRoom.roomName
    : seat.team === 'spectator' ? t('hud.SoloSpectator')
    : t('web.roomPanel.soloSeatTitle', language === 'en-US' ? formatRefereeRobotLabel(selectedRobotId, true) : seat.full);
  const roomCode = currentRoom?.roomCode;
  const containerStyle: React.CSSProperties = inline ? {}
    : { position: 'fixed', top: 8, left: 12, zIndex: 35, transform: `scale(${scale})`, transformOrigin: 'top left' };

  const splitSettings = activeTab === 'settings' && (Boolean(onDrawerClose) || (competitionBlocked && anchorPos.splitSettings));
  const body = expanded || onDrawerClose ? (
    <>
      {(!onDrawerClose || !settingsOnly) && <RoomPopoverHeader
        activeTab={activeTab} onTabChange={setActiveTab}
        settingsTitle={settingsOnly ? settingsLabel : undefined}
        onClose={onDrawerClose ? undefined : () => setExpanded(false)}
      />}
      {!settingsOnly && isGuestPendingConnection && (
        <GuestConnectionBanner
          error={mpAccess.status === 'error'
            ? formatMultiplayerErrorToast(mpAccess.lastError || t('web.roomPanel.hostConnectFallback'), language).message : null}
          onRetry={() => void activeMultiplayer.retryRoomConnection()}
        />
      )}
      <div key={activeTab} data-room-panel-scroll className="flex-1 min-h-0 overflow-auto overscroll-contain pr-0.5 [scrollbar-width:thin]">
        {activeTab === 'members' ? (
          <div className="space-y-2">
            <RoomMembersAndAdminsSection
              handheld={Boolean(onDrawerClose)} members={effectiveMembers} selfUid={selfUid} hostUid={hostUid} ownerUid={ownerUid}
              isLocalHost={isLocalHost} isLocalAdmin={isLocalAdmin}
              showAuthoritySection={Boolean(currentRoom)}
              remarkDraft={remarkDraft}
              onRemarkDraftChange={setRemarkDraft} onSaveRemark={handleSaveRemark}
              onToggleAdmin={handleToggleAdmin} onTransferHost={handleTransferHost} onKickMember={handleKickMember}
              onCopyMemberUid={(memberUid, uid) => { void copyValue(uid, `uid:${memberUid}`, t('web.roomPanel.playerUid'), t('web.roomPanel.playerUidCopied')); }}
              copiedKey={copiedKey}
              onKickRegularMembers={() => handleKickBatch(false)} onKickSpectators={() => handleKickBatch(true)} onRevokeAllAdmins={handleRevokeAllAdmins}
            />
          </div>
        ) : activeTab === 'settings' ? (
          <div data-room-settings-grid className={splitSettings ? 'grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] items-start gap-2.5' : 'space-y-2.5'}>
            <RoomMultiplayerSection
              currentRoom={currentRoom} canControlSession={isLocalHost} enablingMultiplayer={enablingMultiplayer}
              allowJoin={mpAccess.allowJoin} publicVisible={mpAccess.publicVisible} otherOnlineCount={otherOnlineCount}
              confirmLeaveSolo={confirmLeaveSolo}
              onToggleMultiplayer={handleToggleMultiplayer} onConfirmLeaveSolo={() => void executeReturnToSolo()}
              onRenameRoom={(name) => isLocalHost && !activeMultiplayer.isMutationFrozen() && activeMultiplayer.renameRoom(name)}
              onCancelLeaveSolo={() => setConfirmLeaveSolo(false)} onUpdateRoomAccess={handleUpdateRoomAccess}
              onSavePassword={async (password) => {
                if (!isLocalHost || activeMultiplayer.isMutationFrozen()) return false;
                activeMultiplayer.setRoomAccess({ password });
                return true;
              }}
            />
            <RoomFairnessSection arenaId={arenaId} rules={lobbyRules} canManageRoom={canManageRoom} onArenaChange={handleArenaChange} onRulePatch={applyRulePatch} />
          </div>
        ) : (
          <RoomFormationSection
            arenaId={arenaId} formations={formations} canManageRoom={canManageRoom} viewerTeam={viewerTeam}
            onAssignSlot={handleAssignFormationSlot} onAssign3v3Slot={handleAssign3v3FormationSlot}
            onResetDefault={handleResetFormations}
          />
        )}
      </div>
    </>
  ) : null;
  if (onDrawerClose) return (
    <HandheldRoom title={settingsOnly ? settingsLabel : capsuleTitle} roomCode={roomCode} copied={copiedKey === 'capsule'}
      onCopy={() => { if (roomCode) void copyValue(roomCode, 'capsule', t('web.roomPanel.roomCodeLabel')); }} onClose={onDrawerClose}>
      {body}
    </HandheldRoom>
  );

  const { top, left, maxWidth, maxHeight } = anchorPos;
  const popoverContent = expanded ? (
    <div ref={popoverRef} data-room-popover className="fixed z-[48] pointer-events-auto select-none"
      style={{ top, left, width: splitSettings ? 800 : 460, maxWidth, maxHeight }}>
      <ArenaChamferFrame cutSize={10} accentEdge="top" accentColor={SM_THEME.blue} showBrackets className="w-full flex flex-col p-[13px]" style={{ maxHeight }}>
        {body}
      </ArenaChamferFrame>
    </div>
  ) : null;

  return (
    <div ref={triggerRef} style={containerStyle} className={`pointer-events-none flex flex-col items-start gap-1.5 select-none ${className}`} data-hud-room-panel>
      {competitionBlocked ? (
        <button
          type="button" data-room-capsule-trigger aria-expanded={expanded}
          onClick={() => {
            if (!expanded) setActiveTab('settings');
            setExpanded(!expanded);
          }}
          className="pointer-events-auto flex h-9 cursor-pointer items-center gap-2 rounded-md border border-sky-400/30 bg-slate-950/80 px-3 text-xs font-semibold text-slate-100 hover:border-sky-400 hover:text-white"
        >
          <Settings size={15} />{settingsLabel}
        </button>
      ) : (
        <RoomCapsuleTrigger
          expanded={expanded} canManageRoom={canManageRoom} hasRoom={Boolean(currentRoom)}
          connectionStatus={capsuleConnectionStatus}
          capsuleTitle={capsuleTitle} roomCode={roomCode} copiedKey={copiedKey}
          playerCount={playerCount} specCount={specCount} roleBadgeText={roleBadgeText}
          onToggle={() => setExpanded((v) => !v)} onCopyCode={() => { if (roomCode) void copyValue(roomCode, 'capsule', t('web.roomPanel.roomCodeLabel')); }}
        />
      )}
      {popoverContent && (typeof document !== 'undefined' && document.body ? createPortal(popoverContent, document.body) : popoverContent)}
    </div>
  );
}
