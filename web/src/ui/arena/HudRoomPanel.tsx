import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Settings } from 'lucide-react';
import { formatRefereeRobotLabel, useI18n } from '@/i18n';
import {
  DEFAULT_BLUE_3V3_FORMATION,
  DEFAULT_RED_3V3_FORMATION,
  assign3v3FormationSlotWithSwap,
  assignFormationSlotWithSwap,
  canReceiveHostTransfer,
  createDefaultTeamFormation,
  formations3v3Equal,
  getDefaultLobbyRulesForMode,
  resolveTeam3v3Formation,
  type ArenaId,
  type CameraMode,
  type Formation3v3SlotKey,
  type FormationSlotKey,
  type FormationTeam,
  type LobbyRules,
  type MatchStartingFormations,
  type PeerConnectionPath,
  type PlayerIdentityRecord,
  type RoomMemberView,
  type TeamSide,
  type TeamStartingFormation,
} from '@/contracts';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { formatMultiplayerErrorToast } from '@/app/runtime/RuntimeCommandRegistrar';
import type { MultiplayerStatus, UnifiedMultiplayerManager } from '@/net';
import { isRobotSeatAvailableInArena } from '@/net/sync/ArenaMapCodec';
import type { TopologyGraphSnapshot } from '@/net/mesh';
import type { WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import { useNatReport } from '@/ui/common/useNatProbe';
import { ArenaChamferFrame, SM_THEME, useHudScale } from './arenaTheme';
import {
  buildRoomTopologyModel,
  formatSeatBadge,
  resolveSelfRoomMember,
  type MeshEdgeHint,
} from './room/meshTopologyAdapter';
import { copyRoomText } from './room/roomClipboard';
import { RoomCapsuleTrigger } from './room/RoomCapsuleTrigger';
import { RoomFairnessSection } from './room/RoomFairnessSection';
import { RoomFormationSection, resolveFormationPermissions } from './room/RoomFormationSection';
import {
  RoomMembersAndAdminsSection,
  formatMemberDisplayUid,
  isProtectedRoomAuthority,
  isRoomMemberSpectator,
  partitionAndSortRoomMembers,
  selectRemovableRegularMemberPeerIds,
  selectRemovableRegularSpectatorPeerIds,
  selectRevocableAdminPeerIds,
  sortRoomMembers,
} from './room/RoomMembersAndAdminsSection';
import { RoomMultiplayerSection } from './room/RoomMultiplayerSection';
import {
  RoomMeshStatusCard,
  RoomMigrationBanner,
  RoomPopoverHeader,
  deriveHostMigrationStatus,
  formatMeshStatusOneLine,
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
  formatMemberDisplayUid,
  formatMeshStatusOneLine,
  getDefaultLobbyRulesForMode,
  isRoomMemberSpectator,
  partitionAndSortRoomMembers,
  resolveFormationPermissions,
  selectRemovableRegularMemberPeerIds,
  selectRemovableRegularSpectatorPeerIds,
  selectRevocableAdminPeerIds,
  sortRoomMembers,
};
export type { HostMigrationStatus, RoomPanelTabId };

export interface HudRoomPanelProps {
  hostMigration?: HostMigrationStatus;
  localConnectionPath?: PeerConnectionPath;
  session?: WebLocalSession;
  multiplayer?: UnifiedMultiplayerManager;
  onFormationChange?: (team: FormationTeam, formation: TeamStartingFormation) => void;
  onToggleAdmin?: (peerId: string, nextAdmin: boolean) => void;
  onTransferHost?: (peerId: string) => void;
  topologyOverride?: TopologyGraphSnapshot | null;
  meshLinks?: readonly MeshEdgeHint[];
  defaultExpanded?: boolean;
  defaultTab?: RoomPanelTabId;
  defaultTopologyOpen?: boolean;
  inline?: boolean;
  settingsOnly?: boolean;
  className?: string;
}

/**
 * Top-left native-parity Room, Fairness, Admin Management & Mesh Topology control hub.
 * Popover portals to `document.body` at `z-[45]`; the members tab’s `MeshTopologyWindow` portals at `z-[46]`,
 * staying above HUD overlays (`z-20`/`z-30`) and strictly below blocking modals (`z-50`/`z-[60]`).
 */
export function HudRoomPanel({
  hostMigration: hostMigrationProp,
  localConnectionPath: connectionPathOverride,
  session: sessionProp,
  multiplayer: multiplayerProp,
  onFormationChange,
  onToggleAdmin,
  onTransferHost,
  topologyOverride,
  meshLinks,
  defaultExpanded = false,
  defaultTab = 'members',
  defaultTopologyOpen = false,
  inline = false,
  settingsOnly = false,
  className = '',
}: HudRoomPanelProps) {
  const { language, t } = useI18n();
  const settingsLabel = language === 'en-US' ? 'Room settings' : '房间设置';
  const activeSession = sessionProp ?? simMasterRuntime.session;
  const activeMultiplayer = multiplayerProp ?? simMasterRuntime?.multiplayer;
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

  const [expanded, setExpanded] = useState(defaultExpanded), [selectedTab, setActiveTab] = useState<RoomPanelTabId>(defaultTab);
  const activeTab = settingsOnly ? 'settings' : selectedTab;
  useEffect(() => {
    if (settingsOnly && expanded) setActiveTab('settings');
  }, [settingsOnly, expanded]);
  const [topologyOpen, setTopologyOpen] = useState(defaultTopologyOpen), [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(null), [hoveredPeerId, setHoveredPeerId] = useState<string | null>(null);
  const [remarkDraft, setRemarkDraft] = useState(() => identity?.displayName ?? '');
  const [formations, setFormations] = useState<MatchStartingFormations>(() => activeSession.getStartingFormations());
  const [enablingMultiplayer, setEnablingMultiplayer] = useState(false), [confirmLeaveSolo, setConfirmLeaveSolo] = useState(false);
  const [mpAccess, setMpAccess] = useState<{
    allowJoin: boolean;
    publicVisible: boolean;
    isHost: boolean;
    status: MultiplayerStatus;
    lastError: string | null;
    roomId: string | null;
    localConnectionPath: PeerConnectionPath;
  }>(() => {
    const snap = activeMultiplayer?.getSnapshot?.();
    return {
      allowJoin: snap?.allowJoin ?? true,
      publicVisible: snap?.publicVisible ?? true,
      isHost: snap?.isHost ?? false,
      status: snap?.status ?? 'idle',
      lastError: snap?.lastError ?? null,
      roomId: snap?.roomId ?? null,
      localConnectionPath: snap?.localConnectionPath ?? connectionPathOverride ?? 'local-host',
    };
  });

  const localConnectionPath = connectionPathOverride ?? mpAccess.localConnectionPath;
  const anchorPos = useRoomPopoverBehavior({
    expanded, setExpanded, topologyOpen, blockingModalOpen, triggerRef, popoverRef, hudScale: scale,
  });

  useEffect(() => {
    setFormations(activeSession.getStartingFormations());
    return activeSession.subscribeFormations(setFormations);
  }, [activeSession]);

  useEffect(() => {
    const mp = activeMultiplayer;
    if (!mp) return;
    const applySnap = (s: ReturnType<UnifiedMultiplayerManager['getSnapshot']> | undefined) => {
      if (!s) return;
      setMpAccess({
        allowJoin: s.allowJoin,
        publicVisible: s.publicVisible,
        isHost: s.isHost,
        status: s.status,
        lastError: s.lastError,
        roomId: s.roomId,
        localConnectionPath: s.localConnectionPath,
      });
    };
    applySnap(mp.getSnapshot?.());
    return mp.subscribe?.((s) => applySnap(s));
  }, [activeMultiplayer]);

  useEffect(() => {
    if (!currentRoom && confirmLeaveSolo) setConfirmLeaveSolo(false);
  }, [currentRoom, confirmLeaveSolo]);

  useEffect(() => {
    if (identity?.displayName) setRemarkDraft(identity.displayName);
  }, [identity?.displayName]);

  const activeMpSelfPeerId = activeMultiplayer?.getSelfPeerId?.();
  const hasLiveMpRoom = Boolean(mpAccess.roomId && mpAccess.status !== 'idle');
  const authoritativeMpIsHost = hasLiveMpRoom
    ? mpAccess.isHost
    : Boolean(
        identity?.publicPlayerId &&
          hostMigrationSnap &&
          hostMigrationSnap.authorityEpoch > 0 &&
          hostMigrationSnap.actingHostPublicId === identity.publicPlayerId,
      );
  const isGuestPendingConnection = Boolean(
    currentRoom && roomMembers.length === 0 && !authoritativeMpIsHost,
  );

  const effectiveMembers = useMemo<RoomMemberView[]>(() => {
    if (roomMembers.length > 0) return roomMembers;
    // When in a multiplayer room as a joining/unconnected guest, NEVER synthesize `isOwner: true`
    // or `isAdmin: true` — show a non-owner local connecting placeholder until Host confirms!
    if (currentRoom && !authoritativeMpIsHost) {
      return [{
        peerId: activeMpSelfPeerId && activeMpSelfPeerId !== 'local' ? activeMpSelfPeerId : 'local-self',
        publicPlayerId: identity?.publicPlayerId ?? '',
        displayName: identity?.displayName ?? (remarkDraft.trim() || '本地操作手'),
        role: selectedTeam === 'spectator' ? 1 : 0,
        robotId: selectedTeam === 'spectator' ? 0 : selectedRobotId,
        profileId: selectedProfileId,
        isReady: false,
        isOwner: false,
        isOriginalOwner: false,
        isActingHost: false,
        isAdmin: false,
        isOnline: true,
        isVerifiedIdentity: Boolean(identity),
        connectionPath: 'connecting',
        rttMs: -1,
        hasLocalEngine: capabilities.localEngineConnected,
      }];
    }
    return [{
      peerId: 'local-self',
      publicPlayerId: identity?.publicPlayerId ?? 'solo-local',
      displayName: identity?.displayName ?? (remarkDraft.trim() || '本地操作手'),
      role: selectedTeam === 'spectator' ? 1 : 0,
      robotId: selectedTeam === 'spectator' ? 0 : selectedRobotId,
      profileId: selectedProfileId,
      isReady: true, isOwner: true, isAdmin: true, isOnline: true,
      isVerifiedIdentity: Boolean(identity),
      connectionPath: currentRoom ? 'local-host' : localConnectionPath, rttMs: 0,
      hasLocalEngine: capabilities.localEngineConnected,
    }];
  }, [
    roomMembers, currentRoom, authoritativeMpIsHost, activeMpSelfPeerId,
    identity, remarkDraft, selectedTeam, selectedRobotId, selectedProfileId,
    localConnectionPath, capabilities.localEngineConnected,
  ]);

  const selfMember = useMemo<RoomMemberView | undefined>(() => {
    // SECURITY: in multiplayer (`roomMembers.length > 0`), NEVER fall back to `effectiveMembers[0]`
    // (which is typically the Host!) or `connectionPath === 'local-host'` when identity has not matched yet!
    if (roomMembers.length > 0) {
      return resolveSelfRoomMember(roomMembers, {
        localPublicPlayerId: identity?.publicPlayerId,
        activeMpSelfPeerId,
      });
    }
    return effectiveMembers[0];
  }, [roomMembers, effectiveMembers, identity?.publicPlayerId, activeMpSelfPeerId]);
  const selfPeerId = selfMember?.peerId ?? activeMpSelfPeerId ?? 'local-self';

  const natReport = useNatReport();
  const localNat = natReport?.probing && natReport.natType === 'unknown' ? undefined : natReport?.natType;
  const displayedMembers = useMemo(() => localNat && selfMember?.natType !== localNat
    ? effectiveMembers.map((m) => m.peerId === selfPeerId ? { ...m, natType: localNat } : m)
    : effectiveMembers, [effectiveMembers, selfPeerId, selfMember, localNat]);
  const showTopology = Boolean(currentRoom && expanded && activeTab === 'members' && !isGuestPendingConnection);
  useEffect(() => {
    if (showTopology) return;
    setTopologyOpen(false);
    setSelectedPeerId(null);
    setHoveredPeerId(null);
  }, [showTopology]);

  const migration = useMemo(
    () => {
      if (isGuestPendingConnection) {
        return {
          isMigrated: false,
          originalHostName: currentRoom?.hostName ?? null,
          originalHostOnline: true,
          actingHostName: null,
        };
      }
      return hostMigrationProp ?? deriveHostMigrationStatus(effectiveMembers, currentRoom, hostMigrationSnap);
    },
    [isGuestPendingConnection, hostMigrationProp, effectiveMembers, currentRoom, hostMigrationSnap]
  );

  const actingHostPeerId = useMemo(() => {
    if (isGuestPendingConnection) return null;
    if (hostMigrationSnap?.actingHostPeerId) return hostMigrationSnap.actingHostPeerId;
    if (migration.isMigrated && migration.actingHostName) {
      return effectiveMembers.find((m) => m.displayName === migration.actingHostName)?.peerId ?? null;
    }
    return effectiveMembers.find((m) => m.isActingHost)?.peerId ?? null;
  }, [isGuestPendingConnection, hostMigrationSnap?.actingHostPeerId, migration, effectiveMembers]);

  const liveOverlayTopology = activeMultiplayer?.getOverlayTopologySnapshot?.() ?? null;
  const liveOverlayRevisionKey = liveOverlayTopology
    ? `${liveOverlayTopology.selfId}:${liveOverlayTopology.revision}`
    : null;
  const liveOverlayRef = useRef(liveOverlayTopology);
  liveOverlayRef.current = liveOverlayTopology;

  const topologyModel = useMemo(() => {
    const liveSnap = liveOverlayRevisionKey ? liveOverlayRef.current : null;
    const effectiveTopologyOverride =
      topologyOverride !== undefined
        ? topologyOverride
        : liveSnap && liveSnap.selfId === selfPeerId && liveSnap.nodes.length > 1
          ? liveSnap
          : null;
    return buildRoomTopologyModel({
      members: displayedMembers, selfPeerId, actingHostPeerId,
      topologyOverride: effectiveTopologyOverride, meshLinks,
      unreachablePeerIds: hostMigrationSnap?.unreachablePeerIds,
      originalHostPublicId: migration.isMigrated ? hostMigrationSnap?.originalHostPublicId : null,
    });
  }, [
    displayedMembers, selfPeerId, actingHostPeerId, topologyOverride,
    liveOverlayRevisionKey, meshLinks, hostMigrationSnap?.unreachablePeerIds,
    migration.isMigrated, hostMigrationSnap?.originalHostPublicId,
  ]);

  const playerCount = effectiveMembers.filter((m) => !isRoomMemberSpectator(m)).length;
  const specCount = effectiveMembers.filter((m) => isRoomMemberSpectator(m)).length;
  const isLocalActingHost = Boolean(
    currentRoom &&
    !isGuestPendingConnection &&
    actingHostPeerId === selfPeerId &&
    (migration.isMigrated || !selfMember?.isOwner)
  );
  const isLocalHost = Boolean(!currentRoom || (!isGuestPendingConnection && selfMember?.isOwner && !isLocalActingHost));
  const isLocalAdmin = Boolean(!isGuestPendingConnection && selfMember?.isAdmin);
  const canManageRoom = isLocalHost || isLocalActingHost || isLocalAdmin;
  const roleBadgeText = !currentRoom
    ? '单机'
    : isGuestPendingConnection
      ? (mpAccess.status === 'error' ? '未连接' : '连接中…')
      : isLocalActingHost
        ? '代理房主'
        : isLocalHost
          ? '房主'
          : isLocalAdmin
            ? '管理员'
            : '成员';
  const viewerTeam: TeamSide = currentRoom
    ? (selfMember && selfMember.role === 0 && selfMember.robotId > 0
      ? (selfMember.robotId >= 100 ? 'blue' : 'red')
      : 'spectator')
    : selectedTeam;
  const formationPerms = useMemo(
    () => resolveFormationPermissions({ canManageRoom, viewerTeam }),
    [canManageRoom, viewerTeam]
  );

  const copyValue = async (val: string, key: string, label: string, toastMessage?: string) => {
    try {
      await copyRoomText(val);
      setCopiedKey(key);
      pushToast('success', toastMessage ?? `已复制${label}`, 2200, `room:copy:${key}`);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
    } catch {
      pushToast('info', `${label}：${val}`, 3200, `room:copy:${key}`);
    }
  };

  const isLiveMultiplayerRoom = () => {
    const mpSnap = activeMultiplayer?.getSnapshot?.();
    return Boolean(currentRoom && mpSnap?.roomId && mpSnap.status !== 'idle');
  };

  const syncRulesToCommands = (nextRules: LobbyRules) => {
    void commands.updateLobbyRules?.(nextRules);
    const ext = commands as { updateRoomRules?: (r: LobbyRules) => Promise<void> | void };
    void ext.updateRoomRules?.(nextRules);
  };

  const applyRulePatch = (patch: Partial<LobbyRules>) => {
    if (!canManageRoom) return;
    const nextRules: LobbyRules = { ...lobbyRules, ...patch };
    if (isLiveMultiplayerRoom()) {
      // STRICT HOST AUTHORITY: dispatch intent ONLY without local mutation before Host confirms!
      if (!multiplayerProp && commands.updateLobbyRules) {
        syncRulesToCommands(nextRules);
      } else {
        activeMultiplayer?.applyLobbyRules?.(patch);
      }
      return;
    }
    patchLobbyRules(patch);
    syncRulesToCommands(nextRules);
  };

  const handleArenaChange = (nextArenaId: ArenaId) => {
    if (!canManageRoom || nextArenaId === arenaId) return;
    const st = useAppStore.getState();
    const isMultiplayer = Boolean(currentRoom);
    const nextRules = getDefaultLobbyRulesForMode(nextArenaId, isMultiplayer);

    if (isLiveMultiplayerRoom()) {
      // STRICT HOST AUTHORITY: zero local setArenaId/setCurrentRoom/startSoloSession bypass!
      // Host applies atomically & broadcasts RoomMeta+checkpoint; non-host Admin sends UpdateConfig over Ch3.
      activeMultiplayer?.updateArena?.(nextArenaId, undefined, nextRules);
      return;
    }

    if (st.screen !== 'arena') setArenaId(nextArenaId);
    if (currentRoom) {
      const nextFormat =
        nextArenaId === 'rmuc2027_7v7' ? '7V7' : nextArenaId === 'rmul2027_3v3' ? '3V3' : nextArenaId === 'rmul2027_1v1' ? '1V1' : 'LAB';
      setCurrentRoom({ ...currentRoom, arenaId: nextArenaId, format: nextFormat });
      activeMultiplayer?.updateArena?.(nextArenaId, undefined, nextRules);
    }
    st.setLobbyRules(nextRules);
    syncRulesToCommands(nextRules);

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

  const syncFormationsToRoom = (nextAll: MatchStartingFormations) => {
    if (!currentRoom) return;
    syncRulesToCommands({ ...lobbyRules, startingFormations: nextAll } as LobbyRules);
  };

  const handleAssignFormationSlot = (team: FormationTeam, slot: FormationSlotKey, robotId: number) => {
    if (team === 'red' && !formationPerms.canEditRed) return;
    if (team === 'blue' && !formationPerms.canEditBlue) return;
    if (isLiveMultiplayerRoom()) {
      // STRICT HOST AUTHORITY: dispatch formation intent without bypassing Host!
      const nextTeam = assignFormationSlotWithSwap(formations[team], slot, robotId);
      const nextAll: MatchStartingFormations = { ...formations, [team]: nextTeam };
      activeMultiplayer?.updateStartingFormations?.(nextAll, team);
      onFormationChange?.(team, nextTeam);
      return;
    }
    const nextTeam = activeSession.setFormationSlot(team, slot, robotId);
    onFormationChange?.(team, nextTeam);
    syncFormationsToRoom(activeSession.getStartingFormations());
  };

  const handleAssign3v3FormationSlot = (team: FormationTeam, slot: Formation3v3SlotKey, robotId: number) => {
    if (team === 'red' && !formationPerms.canEditRed) return;
    if (team === 'blue' && !formationPerms.canEditBlue) return;
    if (isLiveMultiplayerRoom()) {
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
      activeMultiplayer?.updateStartingFormations?.(nextAll, team);
      return;
    }
    activeSession.set3v3FormationSlot(team, slot, robotId);
    syncFormationsToRoom(activeSession.getStartingFormations());
  };

  const handleResetFormations = (team?: FormationTeam) => {
    if (!formationPerms.canResetAny) return;
    if (team === 'red' && !formationPerms.canEditRed) return;
    if (team === 'blue' && !formationPerms.canEditBlue) return;
    const targetTeam = team ?? (formationPerms.canEditRed && formationPerms.canEditBlue ? undefined : formationPerms.canEditRed ? 'red' : 'blue');
    if (isLiveMultiplayerRoom()) {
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
      activeMultiplayer?.updateStartingFormations?.(nextAll, targetTeam);
      if (arenaId !== 'rmul2027_3v3') {
        if (!targetTeam || targetTeam === 'red') onFormationChange?.('red', nextAll.red);
        if (!targetTeam || targetTeam === 'blue') onFormationChange?.('blue', nextAll.blue);
      }
      pushToast('info', '已恢复默认出生排布', 2400, 'room:formation');
      return;
    }
    const nextAll = activeSession.resetTeamFormation(targetTeam, arenaId);
    if (arenaId !== 'rmul2027_3v3') {
      if (!targetTeam || targetTeam === 'red') onFormationChange?.('red', nextAll.red);
      if (!targetTeam || targetTeam === 'blue') onFormationChange?.('blue', nextAll.blue);
    }
    syncFormationsToRoom(nextAll);
    pushToast('info', '已恢复默认出生排布', 2400, 'room:formation');
  };

  const handleToggleAdmin = (peerId: string, nextAdmin: boolean) => {
    if (!(isLocalHost || isLocalActingHost)) return;
    const target = effectiveMembers.find((m) => m.peerId === peerId);
    const targetIsProtected = Boolean(target && isProtectedRoomAuthority(target, { actingHostPeerId }));
    const targetIsSelf = Boolean(
      target &&
        (target.peerId === selfPeerId ||
          (identity?.publicPlayerId && target.publicPlayerId === identity.publicPlayerId)),
    );
    if (!target || targetIsProtected || targetIsSelf) return;
    if (roomMembers.length > 0) setRoomMembers(roomMembers.map((m) => (m.peerId === peerId ? { ...m, isAdmin: nextAdmin } : m)));
    if (commands.setMemberAdmin) {
      void commands.setMemberAdmin(peerId, nextAdmin);
    } else {
      simMasterRuntime?.multiplayer?.setMemberAdmin?.(peerId, nextAdmin);
    }
    onToggleAdmin?.(peerId, nextAdmin);
    syncRulesToCommands({ ...lobbyRules });
    pushToast(
      'info',
      nextAdmin ? `已将 ${target.displayName} 设为管理员` : `已撤销 ${target.displayName} 管理员权限`,
      3000,
      `room:admin:${target.peerId}`,
    );
  };

  const handleTransferHost = (peerId: string) => {
    if (!currentRoom || !(isLocalHost || isLocalActingHost)) return;
    const target = effectiveMembers.find((m) => m.peerId === peerId);
    if (!target || !canReceiveHostTransfer(target, selfPeerId) || peerId === actingHostPeerId) return;
    const accepted = commands.transferHost ? commands.transferHost(peerId) : activeMultiplayer.transferHost(peerId);
    if (accepted) onTransferHost?.(peerId);
  };

  const handleKickMember = (peerId: string) => {
    const target = effectiveMembers.find((m) => m.peerId === peerId);
    const targetIsHostOrActing = Boolean(target && isProtectedRoomAuthority(target, { actingHostPeerId }));
    const targetIsSelf = Boolean(
      target &&
        (target.peerId === selfPeerId ||
          (identity?.publicPlayerId && target.publicPlayerId === identity.publicPlayerId)),
    );
    if (!target || targetIsHostOrActing || targetIsSelf) return;
    if (!(isLocalHost || isLocalActingHost) && (!isLocalAdmin || target.isAdmin)) return;
    if (commands.kickMember) {
      void commands.kickMember(peerId);
    } else {
      simMasterRuntime?.multiplayer?.kickMember?.(peerId);
    }
    if (roomMembers.length > 0) setRoomMembers(roomMembers.filter((m) => m.peerId !== peerId));
    if (selectedPeerId === peerId) setSelectedPeerId(null);
    pushToast('warning', `已将 ${target.displayName} 移出房间`, 3000, `room:kick:${peerId}`);
  };

  const handleKickBatch = (spectatorsOnly: boolean) => {
    if (!canManageRoom) return;
    const targetIds = spectatorsOnly
      ? selectRemovableRegularSpectatorPeerIds(effectiveMembers, { selfPeerId, actingHostPeerId })
      : selectRemovableRegularMemberPeerIds(effectiveMembers, { selfPeerId, actingHostPeerId });
    if (targetIds.length === 0) return;
    for (const peerId of targetIds) {
      if (commands.kickMember) void commands.kickMember(peerId);
      else simMasterRuntime?.multiplayer?.kickMember?.(peerId);
    }
    const ids = new Set(targetIds);
    if (roomMembers.length > 0) setRoomMembers(roomMembers.filter((m) => !ids.has(m.peerId)));
    if (selectedPeerId && ids.has(selectedPeerId)) setSelectedPeerId(null);
    pushToast(
      'warning',
      spectatorsOnly ? `已移除 ${targetIds.length} 名普通观众` : `已移除 ${targetIds.length} 名普通成员`,
      3000,
      'room:kick-batch',
    );
  };

  const handleRevokeAllAdmins = () => {
    if (!(isLocalHost || isLocalActingHost)) return;
    const targetIds = selectRevocableAdminPeerIds(effectiveMembers, { selfPeerId, actingHostPeerId });
    if (targetIds.length === 0) return;
    const targetSet = new Set(targetIds);
    if (roomMembers.length > 0) {
      setRoomMembers(roomMembers.map((m) => (targetSet.has(m.peerId) ? { ...m, isAdmin: false } : m)));
    }
    if (commands.revokeAllAdmins) {
      void commands.revokeAllAdmins();
    } else if (commands.setMemberAdmin) {
      for (const peerId of targetIds) void commands.setMemberAdmin(peerId, false);
    } else {
      simMasterRuntime?.multiplayer?.revokeAllAdmins?.();
    }
    for (const peerId of targetIds) onToggleAdmin?.(peerId, false);
    syncRulesToCommands({ ...lobbyRules });
    pushToast('warning', `已撤销 ${targetIds.length} 名管理员权限`, 3000, 'room:admin-revoke-all');
  };

  const handleSaveRemark = () => {
    const nextName = remarkDraft.trim();
    if (!nextName) return;
    void commands.renameIdentity?.(nextName);
    if (roomMembers.length > 0) setRoomMembers(roomMembers.map((m) => (m.peerId === selfPeerId ? { ...m, displayName: nextName } : m)));
    pushToast('success', `已更新昵称：${nextName}`, 2600, 'identity:nickname');
  };

  const otherOnlineCount = effectiveMembers.filter((m) => m.isOnline && m.peerId !== selfPeerId).length;
  const startHostedRoom = useCallback(async (idRecord: PlayerIdentityRecord) => {
    const st = useAppStore.getState();
    const nextRules = getDefaultLobbyRulesForMode(st.arenaId, true);
    st.setLobbyRules(nextRules);
    setEnablingMultiplayer(true);
    try {
      await st.commands.createRoom?.({
        roomName: `${idRecord.displayName}的房间`,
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
    try {
      const mp = activeMultiplayer;
      if (isLocalHost || isLocalActingHost) await mp?.closeRoom?.();
      else await mp?.leaveRoom?.();
    } catch { /* fallback to solo cleanly */ }
    const st = useAppStore.getState();
    const soloRules = getDefaultLobbyRulesForMode(st.arenaId, false);
    setCurrentRoom(null);
    setRoomMembers([]);
    st.setLobbyRules(soloRules);
    syncRulesToCommands(soloRules);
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
    const allowJoinChanging = patch.allowJoin !== undefined && patch.allowJoin !== mpAccess.allowJoin;
    if (isLiveMultiplayerRoom() && activeMultiplayer?.setRoomAccess) {
      const next = activeMultiplayer.setRoomAccess(patch);
      setMpAccess((prev) => ({ ...prev, ...next }));
      return;
    }
    const next = activeMultiplayer?.setRoomAccess?.(patch);
    if (next) {
      setMpAccess((prev) => ({ ...prev, ...next }));
    } else {
      setMpAccess((prev) => {
        const allowJoin = patch.allowJoin ?? prev.allowJoin;
        return { ...prev, allowJoin, publicVisible: allowJoin ? (patch.publicVisible ?? prev.publicVisible) : false };
      });
    }
    if (allowJoinChanging) {
      const st = useAppStore.getState();
      const nextRules = getDefaultLobbyRulesForMode(st.arenaId, Boolean(currentRoom));
      st.setLobbyRules(nextRules);
      syncRulesToCommands(nextRules);
    }
  };

  const seat = formatSeatBadge(selectedRobotId, selectedTeam === 'spectator' ? 1 : 0);
  const capsuleTitle = currentRoom ? currentRoom.roomName
    : seat.team === 'spectator' ? t('hud.SoloSpectator')
    : language === 'en-US' ? `Solo · ${formatRefereeRobotLabel(selectedRobotId, true)}`
    : `单机 · ${seat.full}`;
  const roomCode = currentRoom?.roomCode;
  const containerStyle: React.CSSProperties = inline
    ? {}
    : { position: 'fixed', top: 8, left: 12, zIndex: 35, transform: `scale(${scale})`, transformOrigin: 'top left' };

  const guestConnectionBanner = isGuestPendingConnection ? (() => {
    const isError = mpAccess.status === 'error';
    const errorDetail =
      isError && mpAccess.lastError
        ? formatMultiplayerErrorToast(mpAccess.lastError).message
        : isError
          ? '尚未连接到房主，请检查房间号与网络后重试'
          : '正在通过信令连接房主…';
    return (
      <div
        data-guest-connection-banner
        data-guest-connection-state={isError ? 'error' : 'joining'}
        className={`mb-2 px-2.5 py-2 rounded-md border flex items-center justify-between gap-2 text-[10.8px] shrink-0 ${
          isError
            ? 'bg-[#36151D]/90 border-[#E63946]/70 text-[#FFD0D5]'
            : 'bg-[#102438]/90 border-[#38BDF8]/55 text-[#CBEBFF]'
        }`}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`w-2 h-2 rounded-full shrink-0 ${
              isError ? 'bg-[#E63946]' : 'bg-[#38BDF8] animate-pulse'
            }`}
          />
          <span className="leading-snug">{errorDetail}</span>
        </div>
        {isError && (
          <button
            type="button"
            data-retry-join-btn
            onClick={() => {
              activeMultiplayer?.retryJoinConnection?.();
            }}
            className="px-2 py-1 rounded-[4px] border border-[#38BDF8]/75 bg-[#0E253B] text-[10.2px] font-bold text-[#7CE6FC] hover:border-[#7CE6FC] hover:text-white cursor-pointer shrink-0 whitespace-nowrap"
          >
            重试连接
          </button>
        )}
      </div>
    );
  })() : null;

  const popoverContent = expanded ? (
    <div ref={popoverRef} data-room-popover className="fixed z-[45] pointer-events-auto select-none"
      style={{ top: anchorPos.top, left: anchorPos.left, width: 460, maxWidth: 'calc(100vw - 24px)', maxHeight: 'calc(100vh - 92px)' }}>
      <ArenaChamferFrame cutSize={10} accentEdge="top" accentColor={SM_THEME.blue} showBrackets className="w-full flex flex-col p-[13px]" style={{ maxHeight: 'calc(100vh - 92px)' }}>
        <RoomPopoverHeader
          activeTab={activeTab} onTabChange={setActiveTab}
          settingsTitle={settingsOnly ? settingsLabel : undefined}
          onClose={() => setExpanded(false)}
        />
        {!settingsOnly && <RoomMigrationBanner migration={migration} />}
        {!settingsOnly && guestConnectionBanner}
        <div className="flex-1 min-h-0 overflow-y-auto pr-0.5 [scrollbar-width:thin]">
          {activeTab === 'members' ? (
            <div className="space-y-2">
              <RoomMembersAndAdminsSection
                members={displayedMembers} natSummary={topologyModel.natSummary} selfPeerId={selfPeerId} actingHostPeerId={actingHostPeerId}
                isMigrated={migration.isMigrated}
                isLocalHost={isLocalHost || isLocalActingHost} isLocalAdmin={isLocalAdmin}
                showAuthoritySection={Boolean(currentRoom)}
                linkBadges={topologyModel.linkBadges} remarkDraft={remarkDraft}
                onRemarkDraftChange={setRemarkDraft} onSaveRemark={handleSaveRemark}
                selectedPeerId={selectedPeerId} hoveredPeerId={hoveredPeerId}
                onSelectPeer={setSelectedPeerId} onHoverPeer={setHoveredPeerId}
                onToggleAdmin={handleToggleAdmin} onTransferHost={handleTransferHost} onKickMember={handleKickMember}
                onCopyMemberUid={(peerId, uid) => { void copyValue(uid, `uid:${peerId}`, '玩家 UID', `已复制玩家 UID：${uid}`); }}
                copiedKey={copiedKey}
                onKickRegularMembers={() => handleKickBatch(false)} onKickSpectators={() => handleKickBatch(true)} onRevokeAllAdmins={handleRevokeAllAdmins}
              />
              {showTopology && (
                <RoomMeshStatusCard summary={topologyModel.summary} topologyOpen={topologyOpen} onToggleTopology={() => setTopologyOpen((v) => !v)} />
              )}
            </div>
          ) : activeTab === 'settings' ? (
            <div className="space-y-2.5">
              <RoomMultiplayerSection
                currentRoom={currentRoom} canControlSession={isLocalHost || isLocalActingHost} enablingMultiplayer={enablingMultiplayer}
                allowJoin={mpAccess.allowJoin} publicVisible={mpAccess.publicVisible} otherOnlineCount={otherOnlineCount}
                confirmLeaveSolo={confirmLeaveSolo}
                onToggleMultiplayer={handleToggleMultiplayer} onConfirmLeaveSolo={() => void executeReturnToSolo()}
                onCancelLeaveSolo={() => setConfirmLeaveSolo(false)} onUpdateRoomAccess={handleUpdateRoomAccess}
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
      </ArenaChamferFrame>
    </div>
  ) : null;

  return (
    <div ref={triggerRef} style={containerStyle} className={`pointer-events-none flex flex-col items-start gap-1.5 select-none ${className}`} data-hud-room-panel>
      {settingsOnly ? (
        <button
          type="button" data-room-capsule-trigger aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="pointer-events-auto flex h-9 cursor-pointer items-center gap-2 rounded-md border border-sky-400/30 bg-slate-950/80 px-3 text-xs font-semibold text-slate-100 hover:border-sky-400 hover:text-white"
        >
          <Settings size={15} />{settingsLabel}
        </button>
      ) : (
        <RoomCapsuleTrigger
          expanded={expanded} canManageRoom={canManageRoom} hasRoom={Boolean(currentRoom)}
          capsuleTitle={capsuleTitle} roomCode={roomCode} copiedKey={copiedKey}
          playerCount={playerCount} specCount={specCount} roleBadgeText={roleBadgeText}
          onToggle={() => setExpanded((v) => !v)} onCopyCode={() => { if (roomCode) void copyValue(roomCode, 'capsule', '房间号'); }}
        />
      )}
      {popoverContent && (typeof document !== 'undefined' && document.body ? createPortal(popoverContent, document.body) : popoverContent)}
      <MeshTopologyWindow
        open={showTopology && topologyOpen} model={topologyModel}
        selectedPeerId={selectedPeerId} hoveredPeerId={hoveredPeerId}
        onSelectPeer={setSelectedPeerId} onHoverPeer={setHoveredPeerId}
        onClose={() => setTopologyOpen(false)}
      />
    </div>
  );
}
