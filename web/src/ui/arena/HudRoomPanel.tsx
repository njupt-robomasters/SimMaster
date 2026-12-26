import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  ArenaId,
  FormationSlotKey,
  FormationTeam,
  LobbyRules,
  MatchStartingFormations,
  PeerConnectionPath,
  PlayerIdentityRecord,
  RoomMemberView,
  TeamSide,
  TeamStartingFormation,
} from '@/contracts';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import type { TopologyGraphSnapshot } from '@/net/mesh';
import type { WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import { ArenaChamferFrame, SM_THEME, useHudScale } from './arenaTheme';
import { buildRoomTopologyModel, formatSeatBadge, type MeshEdgeHint } from './room/meshTopologyAdapter';
import { RoomCapsuleTrigger } from './room/RoomCapsuleTrigger';
import { RoomFairnessSection } from './room/RoomFairnessSection';
import { RoomFormationSection, resolveFormationPermissions } from './room/RoomFormationSection';
import { RoomMembersAndAdminsSection } from './room/RoomMembersAndAdminsSection';
import { RoomMultiplayerSection } from './room/RoomMultiplayerSection';
import {
  RoomMeshStatusCard,
  RoomMigrationBanner,
  RoomPopoverHeader,
  deriveHostMigrationStatus,
  type HostMigrationStatus,
  type RoomPanelTabId,
} from './room/RoomPanelChrome';
import { useRoomPopoverBehavior } from './room/useRoomPopoverBehavior';
import { MeshTopologyWindow } from './room/MeshTopologyWindow';

export {
  MeshTopologyWindow,
  RoomFairnessSection,
  RoomFormationSection,
  RoomMembersAndAdminsSection,
  buildRoomTopologyModel,
  deriveHostMigrationStatus,
  resolveFormationPermissions,
};
export type { HostMigrationStatus, RoomPanelTabId };

export function getDefaultLobbyRulesForMode(arenaId: ArenaId, isMultiplayer: boolean): LobbyRules {
  const solo = !isMultiplayer;
  const minimapVisibility = solo
    ? 2
    : arenaId === 'rmuc2027_7v7' || arenaId === 'lab_flat'
      ? 1
      : 0;
  return {
    allowDirectControl: true,
    allowExtraCameras: solo,
    allowManualSentryControl: solo,
    allowRobotUpright: solo,
    allowDebugMode: false,
    minimapVisibility,
    allowOverheadHealthBars: solo,
    showEnemyInfo: solo,
    allowReturnToSpawn: solo,
    followHostRobotParams: !solo,
  };
}

export interface HudRoomPanelProps {
  hostMigration?: HostMigrationStatus;
  localConnectionPath?: PeerConnectionPath;
  session?: WebLocalSession;
  onFormationChange?: (team: FormationTeam, formation: TeamStartingFormation) => void;
  onToggleAdmin?: (peerId: string, nextAdmin: boolean) => void;
  onTransferHost?: (peerId: string) => void;
  topologyOverride?: TopologyGraphSnapshot | null;
  meshLinks?: readonly MeshEdgeHint[];
  defaultExpanded?: boolean;
  defaultTab?: RoomPanelTabId;
  defaultTopologyOpen?: boolean;
  inline?: boolean;
  className?: string;
}

/**
 * Top-left native-parity Room, Fairness, Admin Management & Mesh Topology control hub.
 * Popover portals to `document.body` at `z-[45]`; standalone `MeshTopologyWindow` portals at `z-[46]`,
 * staying above HUD overlays (`z-20`/`z-30`) and strictly below blocking modals (`z-50`/`z-[60]`).
 */
export function HudRoomPanel({
  hostMigration: hostMigrationProp,
  localConnectionPath = 'local-host',
  session: sessionProp,
  onFormationChange,
  onToggleAdmin,
  onTransferHost,
  topologyOverride,
  meshLinks,
  defaultExpanded = false,
  defaultTab = 'members',
  defaultTopologyOpen = false,
  inline = false,
  className = '',
}: HudRoomPanelProps) {
  const activeSession = sessionProp ?? simMasterRuntime.session;
  const scale = useHudScale();
  const triggerRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const currentRoom = useAppStore((s) => s.currentRoom), roomMembers = useAppStore((s) => s.roomMembers);
  const hostMigrationSnap = useAppStore((s) => s.hostMigration), arenaId = useAppStore((s) => s.arenaId);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId), identity = useAppStore((s) => s.identity);
  const lobbyRules = useAppStore((s) => s.lobbyRules), capabilities = useAppStore((s) => s.capabilities);
  const selectedTeam = useAppStore((s) => s.selectedTeam), selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const commands = useAppStore((s) => s.commands), setArenaId = useAppStore((s) => s.setArenaId);
  const setCurrentRoom = useAppStore((s) => s.setCurrentRoom), setRoomMembers = useAppStore((s) => s.setRoomMembers);
  const patchLobbyRules = useAppStore((s) => s.patchLobbyRules), pushToast = useAppStore((s) => s.pushToast);
  const blockingModalOpen = useAppStore(
    (s) => s.openOverlays.playerSettings || s.openOverlays.settings || s.openOverlays.identityModal
  );

  const [expanded, setExpanded] = useState(defaultExpanded), [activeTab, setActiveTab] = useState<RoomPanelTabId>(defaultTab);
  const [topologyOpen, setTopologyOpen] = useState(defaultTopologyOpen), [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(null), [hoveredPeerId, setHoveredPeerId] = useState<string | null>(null);
  const [remarkDraft, setRemarkDraft] = useState(() => identity?.displayName ?? '');
  const [formations, setFormations] = useState<MatchStartingFormations>(() => activeSession.getStartingFormations());
  const [enablingMultiplayer, setEnablingMultiplayer] = useState(false), [confirmLeaveSolo, setConfirmLeaveSolo] = useState(false);
  const [mpAccess, setMpAccess] = useState(() => {
    const snap = simMasterRuntime?.multiplayer?.getSnapshot?.();
    return { allowJoin: snap?.allowJoin ?? true, publicVisible: snap?.publicVisible ?? true };
  });

  const anchorPos = useRoomPopoverBehavior({
    expanded, setExpanded, topologyOpen, blockingModalOpen, triggerRef, popoverRef,
  });

  useEffect(() => {
    setFormations(activeSession.getStartingFormations());
    return activeSession.subscribeFormations(setFormations);
  }, [activeSession]);

  useEffect(() => {
    const mp = simMasterRuntime?.multiplayer;
    if (!mp) return;
    const snap = mp.getSnapshot?.();
    if (snap) setMpAccess({ allowJoin: snap.allowJoin, publicVisible: snap.publicVisible });
    return mp.subscribe?.((s) => setMpAccess({ allowJoin: s.allowJoin, publicVisible: s.publicVisible }));
  }, []);

  useEffect(() => {
    if (!currentRoom && confirmLeaveSolo) setConfirmLeaveSolo(false);
    if (!currentRoom && topologyOpen) setTopologyOpen(false);
  }, [currentRoom, confirmLeaveSolo, topologyOpen]);

  useEffect(() => {
    if (identity?.displayName) setRemarkDraft(identity.displayName);
  }, [identity?.displayName]);

  const effectiveMembers = useMemo<RoomMemberView[]>(() => {
    if (roomMembers.length > 0) return roomMembers;
    return [{
      peerId: 'local-self',
      publicPlayerId: identity?.publicPlayerId ?? 'solo-local',
      displayName: identity?.displayName ?? (remarkDraft.trim() || '本地操作手'),
      role: selectedTeam === 'spectator' ? 1 : 0,
      robotId: selectedTeam === 'spectator' ? 0 : selectedRobotId,
      profileId: selectedProfileId,
      isReady: true, isOwner: true, isAdmin: true, isOnline: true,
      isVerifiedIdentity: Boolean(identity),
      connectionPath: localConnectionPath, rttMs: 0,
      hasLocalEngine: capabilities.localEngineConnected,
    }];
  }, [roomMembers, identity, remarkDraft, selectedTeam, selectedRobotId, selectedProfileId, localConnectionPath, capabilities.localEngineConnected]);

  const selfMember = useMemo(() => {
    if (identity) {
      const byId = effectiveMembers.find((m) => m.publicPlayerId === identity.publicPlayerId);
      if (byId) return byId;
    }
    return effectiveMembers.find((m) => m.peerId === 'local-self')
      ?? effectiveMembers.find((m) => m.connectionPath === 'local-host')
      ?? effectiveMembers[0];
  }, [effectiveMembers, identity]);
  const selfPeerId = selfMember?.peerId ?? 'local-self';

  const migration = useMemo(
    () => hostMigrationProp ?? deriveHostMigrationStatus(effectiveMembers, currentRoom, hostMigrationSnap),
    [hostMigrationProp, effectiveMembers, currentRoom, hostMigrationSnap]
  );

  const actingHostPeerId = useMemo(() => {
    if (hostMigrationSnap?.actingHostPeerId) return hostMigrationSnap.actingHostPeerId;
    if (migration.isMigrated && migration.actingHostName) {
      return effectiveMembers.find((m) => m.displayName === migration.actingHostName)?.peerId ?? null;
    }
    return effectiveMembers.find((m) => m.isActingHost)?.peerId ?? null;
  }, [hostMigrationSnap?.actingHostPeerId, migration, effectiveMembers]);

  const topologyModel = useMemo(
    () => buildRoomTopologyModel({
      members: effectiveMembers, selfPeerId, actingHostPeerId, topologyOverride, meshLinks,
      unreachablePeerIds: hostMigrationSnap?.unreachablePeerIds,
    }),
    [effectiveMembers, selfPeerId, actingHostPeerId, topologyOverride, meshLinks, hostMigrationSnap?.unreachablePeerIds]
  );

  const playerCount = effectiveMembers.filter((m) => m.role === 0).length;
  const specCount = effectiveMembers.filter((m) => m.role !== 0).length;
  const isLocalActingHost = Boolean(
    currentRoom &&
    actingHostPeerId === selfPeerId &&
    (migration.isMigrated || !selfMember?.isOwner)
  );
  const isLocalHost = Boolean(!currentRoom || (selfMember?.isOwner && !isLocalActingHost));
  const isLocalAdmin = Boolean(selfMember?.isAdmin);
  const canManageRoom = isLocalHost || isLocalActingHost || isLocalAdmin;
  const roleBadgeText = !currentRoom ? '单机' : isLocalActingHost ? '代理房主' : isLocalHost ? '房主' : isLocalAdmin ? '管理员' : '成员';
  const viewerTeam: TeamSide = currentRoom
    ? (selfMember && selfMember.role === 0 && selfMember.robotId > 0
      ? (selfMember.robotId >= 100 ? 'blue' : 'red')
      : 'spectator')
    : selectedTeam;
  const formationPerms = useMemo(
    () => resolveFormationPermissions({ canManageRoom, viewerTeam }),
    [canManageRoom, viewerTeam]
  );

  const copyValue = async (val: string, key: string, label: string) => {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(val);
      setCopiedKey(key);
      pushToast('success', `已复制${label}`);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
    } catch {
      pushToast('info', `${label}: ${val}`);
    }
  };

  const syncRulesToCommands = (nextRules: LobbyRules) => {
    void commands.updateLobbyRules?.(nextRules);
    const ext = commands as { updateRoomRules?: (r: LobbyRules) => Promise<void> | void };
    void ext.updateRoomRules?.(nextRules);
  };

  const applyRulePatch = (patch: Partial<LobbyRules>) => {
    if (!canManageRoom) return;
    const nextRules: LobbyRules = { ...lobbyRules, ...patch };
    patchLobbyRules(patch);
    syncRulesToCommands(nextRules);
  };

  const handleArenaChange = (nextArenaId: ArenaId) => {
    if (!canManageRoom || nextArenaId === arenaId) return;
    const st = useAppStore.getState();
    const isMultiplayer = Boolean(currentRoom);
    const nextRules = getDefaultLobbyRulesForMode(nextArenaId, isMultiplayer);
    setArenaId(nextArenaId);
    if (currentRoom) {
      const nextFormat =
        nextArenaId === 'rmuc2027_7v7' ? '7V7' : nextArenaId === 'rmul2027_3v3' ? '3V3' : nextArenaId === 'rmul2027_1v1' ? '1V1' : 'LAB';
      setCurrentRoom({ ...currentRoom, arenaId: nextArenaId, format: nextFormat });
      simMasterRuntime?.multiplayer?.updateArena?.(nextArenaId);
    }
    st.setLobbyRules(nextRules);
    syncRulesToCommands(nextRules);

    if (st.screen === 'arena') {
      if (commands.startSoloSession) {
        void commands.startSoloSession({
          arenaId: nextArenaId,
          venueId: st.venueId,
          profileId: st.selectedProfileId,
          robotId: 0,
          team: 'spectator',
          controlSource: st.controlSource,
        });
      } else {
        st.setSelectedTeam('spectator');
        st.setSelectedRobotId(0);
        st.setCameraMode(3);
        void activeSession.startArena(nextArenaId, st.venueId, st.selectedProfileId, 0, 3).then(() => {
          const latestStore = useAppStore.getState();
          latestStore.setMatchSnapshot(activeSession.getLatestMatchSnapshot());
          latestStore.setPerfStats(activeSession.getPerformanceStats());
        });
      }
    }
  };

  const syncFormationsToRoom = (nextAll: MatchStartingFormations) => {
    if (!currentRoom) return;
    syncRulesToCommands({ ...lobbyRules, startingFormations: nextAll } as LobbyRules);
  };

  const handleAssignFormationSlot = (team: FormationTeam, slot: FormationSlotKey, robotId: number) => {
    if (team === 'red' && !formationPerms.canEditRed) return;
    if (team === 'blue' && !formationPerms.canEditBlue) return;
    const nextTeam = activeSession.setFormationSlot(team, slot, robotId);
    onFormationChange?.(team, nextTeam);
    syncFormationsToRoom(activeSession.getStartingFormations());
  };

  const handleResetFormations = (team?: FormationTeam) => {
    if (!formationPerms.canResetAny) return;
    if (team === 'red' && !formationPerms.canEditRed) return;
    if (team === 'blue' && !formationPerms.canEditBlue) return;
    const targetTeam = team ?? (formationPerms.canEditRed && formationPerms.canEditBlue ? undefined : formationPerms.canEditRed ? 'red' : 'blue');
    const nextAll = activeSession.resetTeamFormation(targetTeam);
    if (!targetTeam || targetTeam === 'red') onFormationChange?.('red', nextAll.red);
    if (!targetTeam || targetTeam === 'blue') onFormationChange?.('blue', nextAll.blue);
    syncFormationsToRoom(nextAll);
    pushToast('info', '已恢复默认出生阵型排布');
  };

  const handleToggleAdmin = (peerId: string, nextAdmin: boolean) => {
    if (!(isLocalHost || isLocalActingHost)) return;
    const target = effectiveMembers.find((m) => m.peerId === peerId);
    if (!target || target.isOwner || target.peerId === selfPeerId) return;
    if (roomMembers.length > 0) setRoomMembers(roomMembers.map((m) => (m.peerId === peerId ? { ...m, isAdmin: nextAdmin } : m)));
    simMasterRuntime?.multiplayer?.setMemberAdmin?.(peerId, nextAdmin);
    onToggleAdmin?.(peerId, nextAdmin);
    syncRulesToCommands({ ...lobbyRules });
    pushToast('info', nextAdmin ? `已将 ${target.displayName} 设为管理员` : `已撤销 ${target.displayName} 管理员权限`);
  };

  const handleTransferHost = (peerId: string) => {
    if (!(isLocalHost || isLocalActingHost)) return;
    const target = effectiveMembers.find((m) => m.peerId === peerId);
    if (!target || !target.isOnline || target.peerId === selfPeerId) return;
    if (roomMembers.length > 0) {
      setRoomMembers(roomMembers.map((m) =>
        m.peerId === peerId ? { ...m, isOwner: true, isActingHost: true, isAdmin: true }
          : (m.isOwner || m.peerId === selfPeerId) ? { ...m, isOwner: false, isActingHost: false, isAdmin: true }
            : { ...m, isOwner: false, isActingHost: false }
      ));
    }
    if (currentRoom) setCurrentRoom({ ...currentRoom, hostName: target.displayName });
    simMasterRuntime?.multiplayer?.transferHost?.(peerId);
    onTransferHost?.(peerId);
    syncRulesToCommands({ ...lobbyRules });
    pushToast('success', `已将房主权限移交至 ${target.displayName}`);
  };

  const handleKickMember = (peerId: string) => {
    const target = effectiveMembers.find((m) => m.peerId === peerId);
    const targetIsHostOrActing = Boolean(target && (target.isOwner || target.isActingHost || target.peerId === actingHostPeerId));
    if (!target || targetIsHostOrActing || target.peerId === selfPeerId) return;
    if (!(isLocalHost || isLocalActingHost) && (!isLocalAdmin || target.isAdmin)) return;
    void commands.kickMember?.(peerId);
    if (roomMembers.length > 0) setRoomMembers(roomMembers.filter((m) => m.peerId !== peerId));
    if (selectedPeerId === peerId) setSelectedPeerId(null);
    pushToast('info', `已将 ${target.displayName} 移出房间`);
  };

  const handleKickBatch = (spectatorsOnly: boolean) => {
    if (!canManageRoom) return;
    const targets = effectiveMembers.filter(
      (m) => !m.isOwner && !m.isActingHost && m.peerId !== actingHostPeerId && !m.isAdmin && m.peerId !== selfPeerId && (!spectatorsOnly || m.role !== 0),
    );
    if (targets.length === 0) return;
    for (const t of targets) void commands.kickMember?.(t.peerId);
    const ids = new Set(targets.map((t) => t.peerId));
    if (roomMembers.length > 0) setRoomMembers(roomMembers.filter((m) => !ids.has(m.peerId)));
    pushToast('info', spectatorsOnly ? `已移出 ${targets.length} 名观众` : `已移出 ${targets.length} 名普通成员`);
  };

  const handleRevokeAllAdmins = () => {
    if (!(isLocalHost || isLocalActingHost)) return;
    const isProtected = (m: RoomMemberView) => m.isOwner || m.peerId === selfPeerId || m.peerId === actingHostPeerId;
    const admins = effectiveMembers.filter((m) => m.isAdmin && !isProtected(m));
    if (admins.length === 0) return;
    if (roomMembers.length > 0) setRoomMembers(roomMembers.map((m) => (isProtected(m) ? m : { ...m, isAdmin: false })));
    simMasterRuntime?.multiplayer?.revokeAllAdmins?.();
    for (const adm of admins) onToggleAdmin?.(adm.peerId, false);
    syncRulesToCommands({ ...lobbyRules });
    pushToast('info', `已撤销 ${admins.length} 名管理员权限`);
  };

  const handleSaveRemark = () => {
    const nextName = remarkDraft.trim();
    if (!nextName) return;
    void commands.renameIdentity?.(nextName);
    if (roomMembers.length > 0) setRoomMembers(roomMembers.map((m) => (m.peerId === selfPeerId ? { ...m, displayName: nextName } : m)));
    pushToast('success', `已更新昵称：${nextName}`);
  };

  const handleCopyShareCode = async () => {
    if (!currentRoom?.roomCode) return;
    const fromCmd = await Promise.resolve(commands.copyRoomShareCode?.());
    const shareCode = typeof fromCmd === 'string' && fromCmd.trim() ? fromCmd.trim() : `SMROOM-${currentRoom.roomCode}`;
    await copyValue(shareCode, 'share', '房间分享码');
  };

  const otherOnlineCount = effectiveMembers.filter((m) => m.isOnline && m.peerId !== selfPeerId).length;
  const startHostedRoom = useCallback(async (idRecord: PlayerIdentityRecord) => {
    const st = useAppStore.getState();
    setEnablingMultiplayer(true);
    try {
      await st.commands.createRoom?.({
        roomName: `${idRecord.displayName}的房间`,
        arenaId: st.arenaId,
        venueId: st.venueId,
        rules: st.lobbyRules,
        preserveArenaSession: true,
      });
    } finally {
      setEnablingMultiplayer(false);
    }
  }, []);

  const executeReturnToSolo = async () => {
    setConfirmLeaveSolo(false);
    try {
      const mp = simMasterRuntime?.multiplayer;
      if (isLocalHost) await mp?.closeRoom?.();
      else await mp?.leaveRoom?.();
    } catch { /* fallback to solo cleanly */ }
    setCurrentRoom(null);
    setRoomMembers([]);
    pushToast('info', '已关闭联机，切回单机模式');
  };

  const handleToggleMultiplayer = (nextEnabled: boolean) => {
    if (nextEnabled) {
      if (currentRoom || enablingMultiplayer) return;
      if (identity) void startHostedRoom(identity);
      else useAppStore.getState().requestIdentityThen((created) => startHostedRoom(created));
      return;
    }
    if (!currentRoom || !(isLocalHost || isLocalActingHost)) return;
    if (otherOnlineCount > 0) { setConfirmLeaveSolo(true); return; }
    void executeReturnToSolo();
  };

  const handleUpdateRoomAccess = (patch: { allowJoin?: boolean; publicVisible?: boolean }) => {
    if (!(isLocalHost || isLocalActingHost)) return;
    const next = simMasterRuntime?.multiplayer?.setRoomAccess?.(patch);
    if (next) { setMpAccess(next); return; }
    setMpAccess((prev) => {
      const allowJoin = patch.allowJoin ?? prev.allowJoin;
      return { allowJoin, publicVisible: allowJoin ? (patch.publicVisible ?? prev.publicVisible) : false };
    });
  };

  const seatSummary = formatSeatBadge(selectedTeam === 'spectator' ? 0 : selectedRobotId, selectedTeam === 'spectator' ? 1 : 0).full;
  const capsuleTitle = currentRoom ? currentRoom.roomName : `单机 · ${seatSummary}`;
  const roomCode = currentRoom?.roomCode;
  const containerStyle: React.CSSProperties = inline
    ? {}
    : { position: 'fixed', top: 8, left: 12, zIndex: 35, transform: `scale(${scale})`, transformOrigin: 'top left' };

  const popoverContent = expanded ? (
    <div ref={popoverRef} data-room-popover className="fixed z-[45] pointer-events-auto select-none"
      style={{ top: anchorPos.top, left: anchorPos.left, width: 460, maxWidth: 'calc(100vw - 24px)', maxHeight: 'calc(100vh - 92px)' }}>
      <ArenaChamferFrame cutSize={10} accentEdge="top" accentColor={migration.isMigrated ? SM_THEME.amber : SM_THEME.blue} showBrackets className="w-full flex flex-col p-[13px]" style={{ maxHeight: 'calc(100vh - 92px)' }}>
        <RoomPopoverHeader
          activeTab={activeTab} onTabChange={setActiveTab} roomCode={currentRoom ? roomCode : undefined} copiedKey={copiedKey}
          onCopyCode={() => { if (roomCode) void copyValue(roomCode, 'code', '房间号'); }}
          onCopyShareCode={() => void handleCopyShareCode()} onClose={() => setExpanded(false)}
        />
        <RoomMigrationBanner migration={migration} />
        <div className="flex-1 min-h-0 overflow-y-auto pr-0.5 [scrollbar-width:thin]">
          {activeTab === 'members' ? (
            <div className="space-y-2">
              <RoomMembersAndAdminsSection
                members={effectiveMembers} selfPeerId={selfPeerId} actingHostPeerId={actingHostPeerId}
                isLocalHost={isLocalHost || isLocalActingHost} isLocalAdmin={isLocalAdmin}
                showAuthoritySection={Boolean(currentRoom)}
                linkBadges={topologyModel.linkBadges} remarkDraft={remarkDraft}
                onRemarkDraftChange={setRemarkDraft} onSaveRemark={handleSaveRemark}
                selectedPeerId={selectedPeerId} hoveredPeerId={hoveredPeerId}
                onSelectPeer={setSelectedPeerId} onHoverPeer={setHoveredPeerId}
                onToggleAdmin={handleToggleAdmin} onTransferHost={handleTransferHost} onKickMember={handleKickMember}
                onKickRegularMembers={() => handleKickBatch(false)} onKickSpectators={() => handleKickBatch(true)} onRevokeAllAdmins={handleRevokeAllAdmins}
              />
              {currentRoom && <RoomMeshStatusCard summary={topologyModel.summary} topologyOpen={topologyOpen} onToggleTopology={() => setTopologyOpen((v) => !v)} />}
            </div>
          ) : activeTab === 'settings' ? (
            <div className="space-y-2.5">
              <RoomMultiplayerSection
                currentRoom={currentRoom} canControlSession={isLocalHost || isLocalActingHost} enablingMultiplayer={enablingMultiplayer}
                allowJoin={mpAccess.allowJoin} publicVisible={mpAccess.publicVisible} otherOnlineCount={otherOnlineCount}
                confirmLeaveSolo={confirmLeaveSolo} copiedKey={copiedKey}
                onToggleMultiplayer={handleToggleMultiplayer} onConfirmLeaveSolo={() => void executeReturnToSolo()}
                onCancelLeaveSolo={() => setConfirmLeaveSolo(false)} onUpdateRoomAccess={handleUpdateRoomAccess}
                onCopyCode={() => { if (roomCode) void copyValue(roomCode, 'code', '房间号'); }} onCopyShareCode={() => void handleCopyShareCode()}
              />
              <RoomFairnessSection arenaId={arenaId} rules={lobbyRules} canManageRoom={canManageRoom} onArenaChange={handleArenaChange} onRulePatch={applyRulePatch} />
            </div>
          ) : (
            <RoomFormationSection
              formations={formations} canManageRoom={canManageRoom} viewerTeam={viewerTeam}
              onAssignSlot={handleAssignFormationSlot} onResetDefault={handleResetFormations}
            />
          )}
        </div>
      </ArenaChamferFrame>
    </div>
  ) : null;

  return (
    <div ref={triggerRef} style={containerStyle} className={`pointer-events-none flex flex-col items-start gap-1.5 select-none ${className}`} data-hud-room-panel>
      <RoomCapsuleTrigger
        expanded={expanded} isMigrated={migration.isMigrated} hasRoom={Boolean(currentRoom)}
        capsuleTitle={capsuleTitle} roomCode={roomCode} copiedKey={copiedKey}
        playerCount={playerCount} specCount={specCount} roleBadgeText={roleBadgeText}
        onToggle={() => setExpanded((v) => !v)} onCopyCode={() => { if (roomCode) void copyValue(roomCode, 'capsule', '房间号'); }}
      />
      {popoverContent && (typeof document !== 'undefined' && document.body ? createPortal(popoverContent, document.body) : popoverContent)}
      <MeshTopologyWindow
        open={Boolean(currentRoom) && topologyOpen} model={topologyModel}
        selectedPeerId={selectedPeerId} hoveredPeerId={hoveredPeerId}
        onSelectPeer={setSelectedPeerId} onHoverPeer={setHoveredPeerId}
        onClose={() => setTopologyOpen(false)}
      />
    </div>
  );
}
