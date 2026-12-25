import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Check, Copy, Network, Share2, X } from 'lucide-react';
import type {
  ArenaId,
  FormationSlotKey,
  FormationTeam,
  HostMigrationSnapshot,
  LobbyRules,
  MatchStartingFormations,
  PeerConnectionPath,
  RoomDirectoryEntry,
  RoomMemberView,
  TeamSide,
  TeamStartingFormation,
} from '@/contracts';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import type { TopologyGraphSnapshot } from '@/net/mesh';
import type { WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import { ArenaChamferFrame, SM_THEME, trBlChamferClipPath, useHudScale } from './arenaTheme';
import { buildRoomTopologyModel, formatSeatBadge, type MeshEdgeHint } from './room/meshTopologyAdapter';
import { RoomFairnessSection } from './room/RoomFairnessSection';
import { RoomFormationSection, resolveFormationPermissions } from './room/RoomFormationSection';
import { RoomMembersAndAdminsSection } from './room/RoomMembersAndAdminsSection';
import { MeshTopologyWindow } from './room/MeshTopologyWindow';

export {
  MeshTopologyWindow,
  RoomFairnessSection,
  RoomFormationSection,
  RoomMembersAndAdminsSection,
  buildRoomTopologyModel,
  resolveFormationPermissions,
};

export interface HostMigrationStatus {
  isMigrated: boolean;
  originalHostName: string | null;
  originalHostOnline: boolean;
  actingHostName: string | null;
  reason?: string;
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
  defaultTab?: 'members' | 'settings';
  defaultTopologyOpen?: boolean;
  inline?: boolean;
  className?: string;
}

/** Pure helper deriving Original-Host vs Acting-Host migration state from room members and migration snapshot. */
export function deriveHostMigrationStatus(
  members: readonly RoomMemberView[],
  currentRoom: RoomDirectoryEntry | null,
  hostMigrationSnap?: HostMigrationSnapshot | null,
): HostMigrationStatus {
  if (!currentRoom || members.length === 0) {
    return { isMigrated: false, originalHostName: currentRoom?.hostName ?? null, originalHostOnline: true, actingHostName: null };
  }
  if (
    hostMigrationSnap &&
    (hostMigrationSnap.status === 'migrated' ||
      hostMigrationSnap.status === 'degraded-partial-mesh' ||
      hostMigrationSnap.status === 'returning-to-owner') &&
    hostMigrationSnap.originalHostPublicId &&
    hostMigrationSnap.actingHostPublicId &&
    hostMigrationSnap.originalHostPublicId !== hostMigrationSnap.actingHostPublicId
  ) {
    const orig = members.find((m) => m.publicPlayerId === hostMigrationSnap.originalHostPublicId || m.isOriginalOwner);
    const acting = members.find((m) => m.peerId === hostMigrationSnap.actingHostPeerId || m.isActingHost) ?? null;
    return {
      isMigrated: true,
      originalHostName: orig?.displayName ?? currentRoom.hostName,
      originalHostOnline: Boolean(orig?.isOnline),
      actingHostName: acting?.displayName ?? hostMigrationSnap.actingHostPublicId,
      reason: hostMigrationSnap.lastEventMessage ?? '原房主暂时离线，已自动选举代理房主持有房间控制权',
    };
  }
  const owner = members.find((m) => m.isOriginalOwner) ?? members.find((m) => m.isOwner);
  if (owner && owner.isOnline) {
    return { isMigrated: false, originalHostName: owner.displayName, originalHostOnline: true, actingHostName: null };
  }
  const acting = members.find((m) => m.isOnline && m.isActingHost) ?? members.find((m) => m.isOnline && m.isAdmin) ?? members.find((m) => m.isOnline) ?? null;
  return {
    isMigrated: Boolean(owner && !owner.isOnline) || (!owner && Boolean(acting)),
    originalHostName: owner?.displayName ?? currentRoom.hostName,
    originalHostOnline: false,
    actingHostName: acting?.displayName ?? null,
    reason: '原房主暂时离线，已自动选举代理房主持有房间控制权',
  };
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

  const [expanded, setExpanded] = useState(defaultExpanded), [activeTab, setActiveTab] = useState<'members' | 'settings'>(defaultTab);
  const [topologyOpen, setTopologyOpen] = useState(defaultTopologyOpen), [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(null), [hoveredPeerId, setHoveredPeerId] = useState<string | null>(null);
  const [remarkDraft, setRemarkDraft] = useState(() => identity?.displayName ?? ''), [anchorPos, setAnchorPos] = useState({ top: 52, left: 12 });
  const [formations, setFormations] = useState<MatchStartingFormations>(() => activeSession.getStartingFormations());

  useEffect(() => {
    setFormations(activeSession.getStartingFormations());
    return activeSession.subscribeFormations(setFormations);
  }, [activeSession]);

  useEffect(() => {
    if (identity?.displayName) setRemarkDraft(identity.displayName);
  }, [identity?.displayName]);

  const updateAnchorPos = useCallback(() => {
    const el = triggerRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    setAnchorPos(rect.width > 0 || rect.height > 0
      ? { top: Math.max(8, Math.round(rect.bottom + 6)), left: Math.max(8, Math.round(rect.left)) }
      : { top: 52, left: 12 });
  }, []);

  useEffect(() => {
    if (!expanded) return;
    updateAnchorPos();
    window.addEventListener('resize', updateAnchorPos);
    window.addEventListener('scroll', updateAnchorPos, true);
    return () => { window.removeEventListener('resize', updateAnchorPos); window.removeEventListener('scroll', updateAnchorPos, true); };
  }, [expanded, updateAnchorPos]);

  useEffect(() => {
    if (blockingModalOpen && expanded) {
      setExpanded(false);
    }
  }, [blockingModalOpen, expanded]);

  useEffect(() => {
    if (!currentRoom && topologyOpen) {
      setTopologyOpen(false);
    }
  }, [currentRoom, topologyOpen]);

  useEffect(() => {
    if (!expanded) return;
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (!t || triggerRef.current?.contains(t) || popoverRef.current?.contains(t)) return;
      if (t instanceof Element && t.closest('[data-mesh-topology-window]')) return;
      setExpanded(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.key !== 'Escape' && e.code !== 'Escape') || topologyOpen || blockingModalOpen) return;
      if (
        typeof document !== 'undefined' &&
        document.querySelector(
          '[data-keybind-capturing="true"], [data-identity-modal], [data-settings-overlay], [data-player-settings-panel], [data-quick-graphics-popover], [data-quick-sim-popover], [data-quick-audio-popover], [data-mesh-topology-window]'
        )
      ) {
        return;
      }
      e.preventDefault(); e.stopImmediatePropagation(); e.stopPropagation(); setExpanded(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => { window.removeEventListener('pointerdown', onPointerDown); window.removeEventListener('keydown', onKeyDown, true); };
  }, [expanded, topologyOpen, blockingModalOpen]);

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
    if (!canManageRoom) return;
    setArenaId(nextArenaId);
    if (currentRoom) {
      const nextFormat =
        nextArenaId === 'rmuc2027_7v7' ? '7V7' : nextArenaId === 'rmul2027_3v3' ? '3V3' : nextArenaId === 'rmul2027_1v1' ? '1V1' : 'LAB';
      setCurrentRoom({ ...currentRoom, arenaId: nextArenaId, format: nextFormat });
      simMasterRuntime.multiplayer.updateArena(nextArenaId);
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
    for (const adm of admins) onToggleAdmin?.(adm.peerId, false);
    syncRulesToCommands({ ...lobbyRules });
    pushToast('info', `已撤销 ${admins.length} 名管理员权限`);
  };

  const handleSaveRemark = () => {
    const nextName = remarkDraft.trim();
    if (!nextName) return;
    void commands.renameIdentity?.(nextName);
    if (roomMembers.length > 0) setRoomMembers(roomMembers.map((m) => (m.peerId === selfPeerId ? { ...m, displayName: nextName } : m)));
    pushToast('success', `已更新显示名称：${nextName}`);
  };

  const handleCopyShareCode = async () => {
    if (!currentRoom?.roomCode) return;
    const fromCmd = await Promise.resolve(commands.copyRoomShareCode?.());
    const shareCode = typeof fromCmd === 'string' && fromCmd.trim() ? fromCmd.trim() : `SMROOM-${currentRoom.roomCode}`;
    await copyValue(shareCode, 'share', '房间分享码');
  };

  const seatSummary = formatSeatBadge(selectedTeam === 'spectator' ? 0 : selectedRobotId, selectedTeam === 'spectator' ? 1 : 0).full;
  const capsuleTitle = currentRoom ? currentRoom.roomName : `单机 · ${seatSummary}`;
  const roomCode = currentRoom?.roomCode;
  const containerStyle: React.CSSProperties = inline
    ? {}
    : { position: 'fixed', top: 8, left: 12, zIndex: 35, transform: `scale(${scale})`, transformOrigin: 'top left' };

  const popoverContent = expanded ? (
    <div
      ref={popoverRef}
      data-room-popover
      className="fixed z-[45] pointer-events-auto select-none"
      style={{ top: anchorPos.top, left: anchorPos.left, width: 432, maxWidth: 'calc(100vw - 24px)', maxHeight: 'calc(100vh - 92px)' }}
    >
      <ArenaChamferFrame cutSize={10} accentEdge="top" accentColor={migration.isMigrated ? SM_THEME.amber : SM_THEME.blue} showBrackets className="w-full flex flex-col p-[13px]" style={{ maxHeight: 'calc(100vh - 92px)' }}>
        <div className="flex items-center justify-between gap-1.5 pb-2 mb-2 border-b border-[#253852] shrink-0" data-room-header-row>
          <div className={`flex items-center gap-1.5 ${currentRoom ? 'shrink-0' : 'flex-1 grid grid-cols-2'}`}>
            {([['members', '房间成员'], ['settings', '房间设置']] as const).map(([tabId, label]) => (
              <button
                key={tabId}
                type="button"
                onClick={() => setActiveTab(tabId)}
                data-room-tab={tabId}
                className={`h-[28px] ${currentRoom ? 'px-2.5' : 'w-full'} rounded-[3px] text-[11.5px] font-bold whitespace-nowrap cursor-pointer transition-colors ${
                  activeTab === tabId ? 'bg-[#1D6F8A] border border-[#38C8E8] text-white' : 'bg-[#1A2434] border border-[#334864] text-[#C4D1E0] hover:text-white'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {currentRoom && roomCode && (
              <>
                <button type="button" onClick={() => void copyValue(roomCode, 'code', '房间号')} title="复制 6 位房间号"
                  className="inline-flex items-center gap-1 h-[26px] px-1.5 rounded-[3px] bg-[#102033] border border-[#2F4D70] font-mono text-[10.2px] text-[#F4C461] hover:border-[#00D4FF] whitespace-nowrap cursor-pointer">
                  <span>#{roomCode}</span>
                  {copiedKey === 'code' ? <Check className="w-2.5 h-2.5 text-[#36D97C]" /> : <Copy className="w-2.5 h-2.5" />}
                </button>
                <button type="button" onClick={() => void handleCopyShareCode()} title="复制房间分享码"
                  className="inline-flex items-center gap-1 h-[26px] px-1.5 rounded-[3px] bg-[#10253A] border border-[#2C5B7C] text-[10.2px] font-semibold text-[#7CE6FC] hover:border-[#00D4FF] whitespace-nowrap cursor-pointer">
                  <Share2 className="w-2.5 h-2.5" />
                  <span>{copiedKey === 'share' ? '已复制' : '复制分享码'}</span>
                </button>
              </>
            )}
            <button type="button" onClick={() => setExpanded(false)} className="p-1 text-[#95ABC6] hover:text-white cursor-pointer shrink-0" aria-label="关闭房间面板">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {migration.isMigrated && (
          <div className="mb-2 px-2.5 py-1.5 rounded-[3px] bg-[#3B2613]/90 border border-[#F4A261]/70 flex items-start gap-2 text-[10.6px] text-[#FFE0B5] shrink-0">
            <AlertTriangle className="w-3.5 h-3.5 text-[#F4A261] shrink-0 mt-0.5" />
            <div className="space-y-0.5 min-w-0">
              <div className="font-semibold">代理房主已接管：{migration.actingHostName ?? '选举中'}</div>
              <div className="text-[10px] text-[#F4C461]/90">原房主 {migration.originalHostName ?? '未知'} 离线，重连后自动恢复。</div>
            </div>
          </div>
        )}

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

              {/* Mesh Network Status & Topology Drawer — multiplayer ONLY, placed cleanly under members */}
              {currentRoom && (
                <div className="p-2 rounded-[4px] bg-[#0B1525]/95 border border-[#2A4768] flex items-center justify-between gap-2" data-mesh-status-card>
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-1.5">
                      <Network className="w-3.5 h-3.5 text-[#00D4FF] shrink-0" />
                      <span className="text-[11.2px] font-bold text-[#EEF5FC]">组网拓扑</span>
                      <span className="px-1.5 py-[0.5px] rounded-[2px] bg-[#13293F] border border-[#2F5B84] text-[9.6px] font-semibold text-[#7CE6FC]">{topologyModel.summary.modeLabel}</span>
                    </div>
                    <div className="flex items-center gap-2 font-mono text-[10px] text-[#A9C2DC] flex-wrap">
                      <span>节点 {topologyModel.summary.onlineNodes}/{topologyModel.summary.totalNodes}</span>
                      <span>直连 {topologyModel.summary.directCount}</span>
                      {topologyModel.summary.multiHopCount > 0 && <span>多跳 {topologyModel.summary.multiHopCount}</span>}
                      {topologyModel.summary.relayCount > 0 && <span>中继 {topologyModel.summary.relayCount}</span>}
                      {topologyModel.summary.avgRttMs !== null && <span className="text-[#34D399]">均 {topologyModel.summary.avgRttMs}ms</span>}
                    </div>
                  </div>
                  <button type="button" onClick={() => setTopologyOpen((v) => !v)} data-toggle-topology-btn
                    className={`px-2.5 py-1.5 rounded-[3px] text-[10.8px] font-bold border transition-colors cursor-pointer shrink-0 ${
                      topologyOpen ? 'bg-[#17465E] border-[#38D6FF] text-white' : 'bg-[#132A40] border-[#2E6B92] text-[#7CE6FC] hover:bg-[#193B57] hover:text-white'
                    }`}>
                    {topologyOpen ? '收起拓扑图' : '展开拓扑图'}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-2.5">
              <RoomFairnessSection arenaId={arenaId} rules={lobbyRules} canManageRoom={canManageRoom} onArenaChange={handleArenaChange} onRulePatch={applyRulePatch} />
              <RoomFormationSection
                formations={formations}
                canManageRoom={canManageRoom}
                viewerTeam={viewerTeam}
                onAssignSlot={handleAssignFormationSlot}
                onResetDefault={handleResetFormations}
              />
            </div>
          )}
        </div>
      </ArenaChamferFrame>
    </div>
  ) : null;

  return (
    <div ref={triggerRef} style={containerStyle} className={`pointer-events-none flex flex-col items-start gap-1.5 select-none ${className}`} data-hud-room-panel>
      <div
        role="button" tabIndex={0} onClick={() => setExpanded((v) => !v)}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setExpanded((v) => !v); } }}
        className="pointer-events-auto min-w-[172px] px-2.5 py-[5px] flex items-center justify-between gap-2.5 cursor-pointer transition-colors"
        style={{
          clipPath: trBlChamferClipPath(6),
          backgroundColor: expanded ? 'rgba(17, 38, 56, 0.92)' : 'rgba(9, 15, 25, 0.80)',
          border: `1px solid ${migration.isMigrated ? SM_THEME.amber : expanded ? '#00D4FF' : 'rgba(64, 114, 158, 0.50)'}`,
          boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.06)',
        }}
        title="房间设置、成员权限与组网拓扑"
        data-room-capsule-trigger
      >
        <div className="flex flex-col gap-[2px] min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="w-[6px] h-[6px] rounded-full shrink-0" style={{ backgroundColor: migration.isMigrated ? SM_THEME.amber : currentRoom ? SM_THEME.greenBright : SM_THEME.blue }} />
            <span className="text-[11.5px] font-semibold text-[#EFF5FC] truncate max-w-[164px]">{capsuleTitle}</span>
            {roomCode && (
              <button type="button" onClick={(e) => { e.stopPropagation(); void copyValue(roomCode, 'capsule', '房间号'); }} title="点击复制房间号"
                className="inline-flex items-center gap-0.5 text-[10px] font-mono text-[#F4C461] hover:text-[#FFE099] cursor-pointer">
                <span>#{roomCode}</span>
                {copiedKey === 'capsule' ? <Check className="w-2.5 h-2.5 text-[#36D97C]" /> : <Copy className="w-2.5 h-2.5 opacity-75" />}
              </button>
            )}
          </div>
          <div className="flex items-center gap-1.5 pl-3 text-[10.5px] text-[#B8CCE0]">
            <span>参战 {playerCount} / 观战 {specCount}</span>
            {currentRoom && (<><span className="text-[#58708C]">·</span><span className="font-medium text-[#E8C37D]">{roleBadgeText}</span></>)}
          </div>
        </div>
        <span className="text-[12px] font-bold text-[#95B2CE] shrink-0">{expanded ? '▴' : '▾'}</span>
      </div>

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
