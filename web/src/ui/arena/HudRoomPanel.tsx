import React, { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  AlertTriangle,
  Check,
  Copy,
  Crown,
  QrCode,
  Search,
  ShieldCheck,
  UserMinus,
  Wifi,
  X,
} from 'lucide-react';
import type {
  ArenaId,
  LobbyRules,
  PeerConnectionPath,
  RoomDirectoryEntry,
  RoomMemberView,
} from '@/contracts';
import { useAppStore } from '@/store';
import { CapabilityGateBadge } from '@/ui/common';
import {
  ArenaChamferFrame,
  ConnectionPathBadge,
  NativeSegmentedSelector,
  SM_THEME,
  TacticalToggleSwitch,
  trBlChamferClipPath,
  useHudScale,
} from './arenaTheme';

export interface HostMigrationStatus {
  isMigrated: boolean;
  originalHostName: string | null;
  originalHostOnline: boolean;
  actingHostName: string | null;
  reason?: string;
}

export interface HudRoomPanelProps {
  /** Override host migration banner state if tracked by multiplayer manager */
  hostMigration?: HostMigrationStatus;
  /** Local connection path override */
  localConnectionPath?: PeerConnectionPath;
  /** Optional custom member admin toggle callback */
  onToggleAdmin?: (peerId: string, nextAdmin: boolean) => void;
  /** Disable fixed top-left anchor when placed inside a HUD slot */
  inline?: boolean;
  className?: string;
}

/**
 * Pure helper deriving Original-Host vs Acting-Host migration state from room members.
 */
export function deriveHostMigrationStatus(
  members: readonly RoomMemberView[],
  currentRoom: RoomDirectoryEntry | null
): HostMigrationStatus {
  if (!currentRoom || members.length === 0) {
    return {
      isMigrated: false,
      originalHostName: currentRoom?.hostName ?? null,
      originalHostOnline: true,
      actingHostName: null,
    };
  }
  const owner = members.find((m) => m.isOwner);
  if (owner && owner.isOnline) {
    return {
      isMigrated: false,
      originalHostName: owner.displayName,
      originalHostOnline: true,
      actingHostName: null,
    };
  }
  const acting =
    members.find((m) => m.isOnline && m.isAdmin) ??
    members.find((m) => m.isOnline) ??
    null;
  return {
    isMigrated: Boolean(owner && !owner.isOnline) || (!owner && Boolean(acting)),
    originalHostName: owner?.displayName ?? currentRoom.hostName,
    originalHostOnline: false,
    actingHostName: acting?.displayName ?? null,
    reason: '原房主暂时离线，已自动选举代理房主持有房间控制权',
  };
}

const SEAT_ROLE_LABELS: Record<number, string> = {
  1: '英雄',
  3: '步兵',
  4: '步兵',
  6: '空中',
  7: '哨兵',
};

function formatSeatSummary(team: 'red' | 'blue' | 'spectator', robotId: number): string {
  if (team === 'spectator' || robotId <= 0) return '观战席';
  const isBlue = robotId >= 100;
  const num = isBlue ? robotId - 100 : robotId;
  return `${isBlue ? '蓝' : '红'} ${num} ${SEAT_ROLE_LABELS[num] ?? '战车'}`;
}

function formatSlotTag(robotId: number, role: number): { label: string; color: string } {
  if (role === 1 || robotId <= 0) {
    return { label: '观战', color: '#7A92AD' };
  }
  if (robotId >= 100) {
    return { label: `B${robotId - 100}`, color: SM_THEME.blue };
  }
  return { label: `R${robotId}`, color: SM_THEME.red };
}

/**
 * Exact 1:1 port of native `HudRoomPanel.axaml` (`12-native-room-popover.png`):
 * - Top-left 2-line room capsule (Room Name + Arena Tag + copyable Room Code; Member count + Role + Path badge)
 * - Expands 424px 2-tab popover (`房间成员` / `房间设置`)
 * - Multi-NIC LAN URLs + QR code + Manual LAN Web Server switch
 * - Verified identity shield + WebRTC path badges + Host Migration / Original-Host status
 */
export function HudRoomPanel({
  hostMigration: hostMigrationProp,
  localConnectionPath = 'local-host',
  onToggleAdmin,
  inline = false,
  className = '',
}: HudRoomPanelProps) {
  const scale = useHudScale();
  const rootRef = useRef<HTMLDivElement>(null);

  const currentRoom = useAppStore((s) => s.currentRoom);
  const roomMembers = useAppStore((s) => s.roomMembers);
  const arenaId = useAppStore((s) => s.arenaId);
  const identity = useAppStore((s) => s.identity);
  const lobbyRules = useAppStore((s) => s.lobbyRules);
  const lanWebServerStatus = useAppStore((s) => s.lanWebServerStatus);
  const capabilities = useAppStore((s) => s.capabilities);
  const selectedTeam = useAppStore((s) => s.selectedTeam);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const commands = useAppStore((s) => s.commands);

  const setArenaId = useAppStore((s) => s.setArenaId);
  const patchLobbyRules = useAppStore((s) => s.patchLobbyRules);
  const pushToast = useAppStore((s) => s.pushToast);

  const [expanded, setExpanded] = useState(false);
  const [activeTab, setActiveTab] = useState<'members' | 'settings'>('members');
  const [searchQuery, setSearchQuery] = useState('');
  const [remarkDraft, setRemarkDraft] = useState(() => identity?.displayName ?? '');
  const [localAdminMap, setLocalAdminMap] = useState<Record<string, boolean>>({});
  const [copiedText, setCopiedText] = useState<string | null>(null);
  const [selectedQrUrl, setSelectedQrUrl] = useState<string>('');
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);

  useEffect(() => {
    if (identity?.displayName) setRemarkDraft(identity.displayName);
  }, [identity?.displayName]);

  // Close popover on outside click or Escape (stop propagation so Escape doesn't open Pause Rail)
  useEffect(() => {
    if (!expanded) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setExpanded(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setExpanded(false);
        e.stopImmediatePropagation();
        e.stopPropagation();
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [expanded]);

  // Construct synthetic solo member if not currently in a multiplayer room
  const effectiveMembers = useMemo<RoomMemberView[]>(() => {
    if (roomMembers.length > 0) return roomMembers;
    return [
      {
        peerId: 'local-self',
        publicPlayerId: identity?.publicPlayerId ?? 'solo-local',
        displayName: identity?.displayName ?? '本地操作手',
        role: selectedTeam === 'spectator' ? 1 : 0,
        robotId: selectedTeam === 'spectator' ? 0 : selectedRobotId,
        profileId: 'wheel_leg',
        isReady: true,
        isOwner: true,
        isAdmin: true,
        isOnline: true,
        isVerifiedIdentity: Boolean(identity),
        connectionPath: localConnectionPath,
        rttMs: 0,
        hasLocalEngine: capabilities.localEngineConnected,
      },
    ];
  }, [
    roomMembers,
    identity,
    selectedTeam,
    selectedRobotId,
    localConnectionPath,
    capabilities.localEngineConnected,
  ]);

  const migration = useMemo(
    () => hostMigrationProp ?? deriveHostMigrationStatus(effectiveMembers, currentRoom),
    [hostMigrationProp, effectiveMembers, currentRoom]
  );

  const playerCount = effectiveMembers.filter((m) => m.role === 0).length;
  const specCount = effectiveMembers.filter((m) => m.role !== 0).length;

  const selfMember = effectiveMembers.find(
    (m) =>
      (identity && m.publicPlayerId === identity.publicPlayerId) ||
      m.peerId === 'local-self'
  );
  const isLocalHost = Boolean(!currentRoom || selfMember?.isOwner);
  const isLocalActingHost = Boolean(
    migration.isMigrated &&
      selfMember &&
      migration.actingHostName === selfMember.displayName
  );
  const canManageRoom = isLocalHost || isLocalActingHost || Boolean(selfMember?.isAdmin);

  const roleBadgeText = !currentRoom
    ? '单机'
    : isLocalHost
      ? '房主'
      : isLocalActingHost
        ? '代理房主'
        : selfMember?.isAdmin
          ? '管理员'
          : '成员';

  const lanUrls = useMemo(() => {
    const urls = [...lanWebServerStatus.urls];
    if (urls.length === 0 && typeof window !== 'undefined') {
      const origin = window.location.origin;
      const suffix = currentRoom?.roomCode ? `?join=${currentRoom.roomCode}` : '';
      if (origin && origin !== 'null') {
        urls.push(`${origin}/${suffix}`);
      }
    }
    return urls;
  }, [lanWebServerStatus.urls, currentRoom?.roomCode]);

  const activeQrTarget = selectedQrUrl || lanUrls[0] || '';

  useEffect(() => {
    if (!expanded || activeTab !== 'settings' || !activeQrTarget) return;
    let cancelled = false;
    QRCode.toDataURL(activeQrTarget, {
      width: 132,
      margin: 1,
      color: { dark: '#070B12', light: '#F1F6FC' },
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, activeTab, activeQrTarget]);

  const copyValue = async (val: string, label: string) => {
    try {
      await navigator.clipboard.writeText(val);
      setCopiedText(val);
      pushToast('success', `已复制${label}`);
      window.setTimeout(() => setCopiedText(null), 1500);
    } catch {
      pushToast('info', `${label}: ${val}`);
    }
  };

  const applyRulePatch = (patch: Partial<LobbyRules>) => {
    if (!canManageRoom) return;
    patchLobbyRules(patch);
    void commands.updateLobbyRules?.({ ...lobbyRules, ...patch });
  };

  const filteredMembers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return effectiveMembers;
    return effectiveMembers.filter(
      (m) =>
        m.displayName.toLowerCase().includes(q) ||
        m.publicPlayerId.toLowerCase().includes(q)
    );
  }, [effectiveMembers, searchQuery]);

  const containerStyle: React.CSSProperties = inline
    ? {}
    : {
        position: 'fixed',
        top: 8,
        left: 12,
        zIndex: 35,
        transform: `scale(${scale})`,
        transformOrigin: 'top left',
      };

  const seatSummary = formatSeatSummary(selectedTeam, selectedRobotId);
  const capsulePrimaryTitle = currentRoom
    ? currentRoom.roomName
    : `单机 · ${seatSummary}`;
  const roomCode = currentRoom?.roomCode;

  return (
    <div
      ref={rootRef}
      style={containerStyle}
      className={`pointer-events-none flex flex-col items-start gap-1.5 select-none ${className}`}
      data-hud-room-panel
    >
      {/* Top-Left Clean 2-Line Tactical Capsule */}
      <div
        role="button"
        tabIndex={0}
        onClick={() => setExpanded((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setExpanded((v) => !v);
          }
        }}
        className="pointer-events-auto min-w-[172px] px-2.5 py-[5px] flex items-center justify-between gap-2.5 cursor-pointer transition-colors"
        style={{
          clipPath: trBlChamferClipPath(6),
          backgroundColor: expanded ? 'rgba(17, 38, 56, 0.90)' : 'rgba(9, 15, 25, 0.78)',
          border: `1px solid ${
            migration.isMigrated
              ? SM_THEME.amber
              : expanded
                ? '#00D4FF'
                : 'rgba(64, 114, 158, 0.48)'
          }`,
          boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.06)',
        }}
        title="房间设置与成员列表"
      >
        <div className="flex flex-col gap-[2px] min-w-0">
          {/* Line 1: Status dot + Concise Room/Seat title (+ inline copyable code in multiplayer) */}
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              className="w-[6px] h-[6px] rounded-full shrink-0"
              style={{
                backgroundColor: migration.isMigrated
                  ? SM_THEME.amber
                  : currentRoom
                    ? SM_THEME.greenBright
                    : SM_THEME.blue,
              }}
            />
            <span className="text-[11.5px] font-semibold text-[#EFF5FC] truncate max-w-[164px]">
              {capsulePrimaryTitle}
            </span>
            {roomCode && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void copyValue(roomCode, '房间号');
                }}
                className="inline-flex items-center gap-0.5 text-[10px] font-mono text-[#F4C461] hover:text-[#FFE099] cursor-pointer"
                title="点击复制房间号"
              >
                <span>#{roomCode}</span>
                {copiedText === roomCode ? (
                  <Check className="w-2.5 h-2.5 text-[#36D97C]" />
                ) : (
                  <Copy className="w-2.5 h-2.5 opacity-75" />
                )}
              </button>
            )}
          </div>

          {/* Line 2: Restrained participant count (+ concise role only in multiplayer) */}
          <div className="flex items-center gap-1.5 pl-3 text-[10.5px] text-[#B8CCE0]">
            <span>
              参战 {playerCount} / 观战 {specCount}
            </span>
            {currentRoom && (
              <>
                <span className="text-[#58708C]">·</span>
                <span className="font-medium text-[#E8C37D]">{roleBadgeText}</span>
              </>
            )}
          </div>
        </div>
        <span className="text-[12px] font-bold text-[#95B2CE] shrink-0">
          {expanded ? '▴' : '▾'}
        </span>
      </div>

      {/* Expanded 424px 2-Tab Popover */}
      {expanded && (
        <ArenaChamferFrame
          cutSize={10}
          accentEdge="top"
          accentColor={migration.isMigrated ? SM_THEME.amber : SM_THEME.blue}
          showBrackets
          className="pointer-events-auto w-[424px] max-w-[94vw] max-h-[80vh] flex flex-col p-[13px]"
          data-room-popover
        >
          {/* Header */}
          <div className="flex items-center justify-between gap-2 pb-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-[13.5px] font-bold text-[#F1F6FC]">房间与网络</span>
              {roomCode && (
                <button
                  type="button"
                  onClick={() => void copyValue(`SMROOM-${roomCode}`, '房间邀请码')}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[3px] bg-[#102033] border border-[#2F4D70] font-mono text-[10.5px] text-[#7CE6FC] hover:border-[#00D4FF] cursor-pointer"
                >
                  <span>#{roomCode}</span>
                  <Copy className="w-3 h-3" />
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => setExpanded(false)}
              className="p-1 text-[#95ABC6] hover:text-white cursor-pointer"
              aria-label="关闭房间面板"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Host Migration / Original Host Degraded Alert Banner */}
          {migration.isMigrated && (
            <div className="mb-2 px-2.5 py-1.5 rounded-[3px] bg-[#3B2613]/90 border border-[#F4A261]/70 flex items-start gap-2 text-[10.8px] text-[#FFE0B5]">
              <AlertTriangle className="w-3.5 h-3.5 text-[#F4A261] shrink-0 mt-0.5" />
              <div className="space-y-0.5 min-w-0">
                <div className="font-semibold">
                  房主迁移已生效 · 代理房主：{migration.actingHostName ?? '待选举'}
                </div>
                <div className="text-[10px] text-[#F4C461]/90">
                  原房主 {migration.originalHostName ?? '未知'} 当前离线；重连后可自动恢复原房主身份。
                </div>
              </div>
            </div>
          )}

          {/* 2 Tabs: 房间成员 / 房间设置 */}
          <div className="grid grid-cols-2 gap-1.5 mb-2.5">
            <button
              type="button"
              onClick={() => setActiveTab('members')}
              className={`h-[30px] rounded-[3px] text-[12px] font-bold cursor-pointer transition-colors ${
                activeTab === 'members'
                  ? 'bg-[#1D6F8A] border border-[#38C8E8] text-white'
                  : 'bg-[#1A2434] border border-[#334864] text-[#C4D1E0] hover:text-white'
              }`}
            >
              房间成员
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('settings')}
              className={`h-[30px] rounded-[3px] text-[12px] font-bold cursor-pointer transition-colors ${
                activeTab === 'settings'
                  ? 'bg-[#1D6F8A] border border-[#38C8E8] text-white'
                  : 'bg-[#1A2434] border border-[#334864] text-[#C4D1E0] hover:text-white'
              }`}
            >
              房间设置
            </button>
          </div>

          {/* TAB 0: 房间成员 */}
          {activeTab === 'members' && (
            <div className="flex-1 min-h-0 flex flex-col gap-2 text-xs">
              {/* Quick Display Name Row */}
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-semibold text-[#95ABC6] shrink-0">显示名称</span>
                <input
                  type="text"
                  value={remarkDraft}
                  onChange={(e) => setRemarkDraft(e.target.value)}
                  placeholder="输入局内昵称"
                  className="flex-1 h-[28px] px-2 rounded-[2px] bg-[#090F18] border border-[#2D425C] text-[11.2px] text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
                />
                <button
                  type="button"
                  onClick={() => {
                    if (remarkDraft.trim()) {
                      void commands.renameIdentity?.(remarkDraft.trim());
                      pushToast('success', `已更新显示名称：${remarkDraft.trim()}`);
                    }
                  }}
                  className="h-[28px] px-2.5 rounded-[3px] bg-[#1E3048] border border-[#3B5B82] text-[10.8px] font-semibold text-[#DCE8F5] hover:border-[#00B4D8] cursor-pointer"
                >
                  保存
                </button>
              </div>

              <div className="flex items-center justify-between text-[11px]">
                <span className="font-semibold text-[#95ABC6]">在线成员列表</span>
                <span className="text-[#7CE6FC]">
                  共 {effectiveMembers.length} 人 · 参战 {playerCount} · 观战 {specCount}
                </span>
              </div>

              {/* Filter Input */}
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-[#5F7591] absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="按昵称或玩家 ID 筛选成员..."
                  className="w-full h-[28px] pl-8 pr-2 rounded-[2px] bg-[#090F18] border border-[#2D425C] text-[11.2px] text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
                />
              </div>

              {/* Member List Box */}
              <div className="flex-1 max-h-[260px] overflow-y-auto rounded-[4px] bg-[#0E1624] border border-[#334B69] p-1.5 space-y-1.5">
                {filteredMembers.map((m) => {
                  const slot = formatSlotTag(m.robotId, m.role);
                  const isActing =
                    migration.isMigrated && migration.actingHostName === m.displayName;
                  const isAdminEff = localAdminMap[m.peerId] ?? m.isAdmin;
                  const isSelf =
                    m.peerId === 'local-self' ||
                    (identity && m.publicPlayerId === identity.publicPlayerId);
                  const rttColor =
                    m.rttMs <= 40
                      ? SM_THEME.greenBright
                      : m.rttMs <= 100
                        ? SM_THEME.gold
                        : SM_THEME.red;

                  return (
                    <div
                      key={m.peerId}
                      className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-[3px] bg-[#131E30]/90 border border-[#253A54]"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className="w-[3px] h-[26px] rounded-[1px] shrink-0"
                          style={{ backgroundColor: slot.color }}
                        />
                        <span
                          className="px-1.5 py-0.5 rounded-[2px] font-mono text-[10px] font-bold text-white shrink-0"
                          style={{ backgroundColor: `${slot.color}33`, border: `1px solid ${slot.color}88` }}
                        >
                          {slot.label}
                        </span>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1 min-w-0">
                            <span className="text-[11.5px] font-semibold text-[#F1F6FC] truncate">
                              {m.displayName}
                            </span>
                            {m.isVerifiedIdentity && (
                              <span title="已通过密码学身份验签">
                                <ShieldCheck className="w-3.5 h-3.5 text-[#2ECC71] shrink-0" />
                              </span>
                            )}
                            {m.isOwner && (
                              <span className="inline-flex items-center gap-0.5 px-1 rounded bg-[#3B2E1A] border border-[#8F6A2E] text-[9.5px] font-semibold text-[#F4C461] shrink-0">
                                <Crown className="w-2.5 h-2.5" />
                                房主
                              </span>
                            )}
                            {!m.isOwner && isActing && (
                              <span className="px-1 rounded bg-[#3B2613] border border-[#F4A261] text-[9.5px] font-semibold text-[#FFE0B5] shrink-0">
                                代理房主
                              </span>
                            )}
                            {!m.isOwner && !isActing && isAdminEff && (
                              <span className="px-1 rounded bg-[#143045] border border-[#00B4D8]/60 text-[9.5px] font-semibold text-[#7CE6FC] shrink-0">
                                管理
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 mt-0.5">
                            <ConnectionPathBadge path={m.connectionPath} compact />
                            <span
                              className="font-mono text-[10px] font-semibold"
                              style={{ color: rttColor }}
                            >
                              {m.rttMs > 0 ? `${Math.round(m.rttMs)} ms` : '0 ms'}
                            </span>
                            {!m.isOnline && (
                              <span className="text-[9.5px] text-[#E63946]">离线</span>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Host controls */}
                      {canManageRoom && !isSelf && (
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              const next = !isAdminEff;
                              setLocalAdminMap((prev) => ({ ...prev, [m.peerId]: next }));
                              onToggleAdmin?.(m.peerId, next);
                              pushToast('info', next ? `已授予 ${m.displayName} 管理员权限` : `已撤销 ${m.displayName} 管理员权限`);
                            }}
                            className="px-1.5 py-1 rounded-[3px] bg-[#1A2B40] border border-[#355275] text-[10px] text-[#9EC4E6] hover:text-white cursor-pointer"
                            title={isAdminEff ? '撤销管理员' : '设为管理员'}
                          >
                            {isAdminEff ? '撤管' : '设管'}
                          </button>
                          <button
                            type="button"
                            onClick={() => void commands.kickMember?.(m.peerId)}
                            className="p-1 rounded-[3px] bg-[#2D171D] border border-[#A83842] text-[#FF9BA4] hover:brightness-125 cursor-pointer"
                            title="移出房间"
                          >
                            <UserMinus className="w-3 h-3" />
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* TAB 1: 房间设置 + Multi-NIC LAN URLs + QR Code */}
          {activeTab === 'settings' && (
            <div className="flex-1 max-h-[420px] overflow-y-auto pr-1 space-y-2.5 text-xs">
              {!canManageRoom && (
                <div className="px-2.5 py-1.5 rounded-[3px] bg-[#243548]/60 border border-[#4C6482] text-[10.8px] text-[#B4C6DA]">
                  仅房主、代理房主和管理员可修改房间规则
                </div>
              )}

              {/* Arena switcher */}
              <div className="space-y-1">
                <div className="text-[11px] font-semibold text-[#95ABC6]">赛场地图</div>
                <NativeSegmentedSelector<ArenaId>
                  height={26}
                  value={arenaId}
                  options={[
                    { value: 'rmuc2027_7v7', label: '7V7', disabled: !canManageRoom },
                    { value: 'rmul2027_3v3', label: '3V3', disabled: !canManageRoom },
                    { value: 'rmul2027_1v1', label: '1V1', disabled: !canManageRoom },
                    { value: 'lab_flat', label: '平地', disabled: !canManageRoom },
                  ]}
                  onChange={setArenaId}
                />
              </div>

              {/* Live LobbyRules Toggles */}
              <div className="p-2.5 rounded-[4px] bg-[#101824]/80 border border-[#283C54] space-y-0.5">
                <div className="text-[11.5px] font-semibold text-[#EEF4FC] mb-1">操控公平性</div>
                <TacticalToggleSwitch
                  title="允许键鼠直控"
                  compact
                  showDivider
                  disabled={!canManageRoom}
                  checked={lobbyRules.allowDirectControl}
                  onChange={(allowDirectControl) => applyRulePatch({ allowDirectControl })}
                />
                <TacticalToggleSwitch
                  title="跟随房主参数"
                  compact
                  showDivider
                  disabled={!canManageRoom}
                  checked={lobbyRules.followHostRobotParams}
                  onChange={(followHostRobotParams) => applyRulePatch({ followHostRobotParams })}
                />
                <TacticalToggleSwitch
                  title="允许手动控制哨兵"
                  compact
                  showDivider
                  disabled={!canManageRoom}
                  checked={lobbyRules.allowManualSentryControl}
                  onChange={(allowManualSentryControl) =>
                    applyRulePatch({ allowManualSentryControl })
                  }
                />
                <TacticalToggleSwitch
                  title="允许一键扶正"
                  compact
                  showDivider
                  disabled={!canManageRoom}
                  checked={lobbyRules.allowRobotUpright}
                  onChange={(allowRobotUpright) => applyRulePatch({ allowRobotUpright })}
                />
                <TacticalToggleSwitch
                  title="允许回到出生点"
                  compact
                  disabled={!canManageRoom}
                  checked={lobbyRules.allowReturnToSpawn}
                  onChange={(allowReturnToSpawn) => applyRulePatch({ allowReturnToSpawn })}
                />
              </div>

              <div className="p-2.5 rounded-[4px] bg-[#101824]/80 border border-[#283C54] space-y-1">
                <div className="text-[11.5px] font-semibold text-[#EEF4FC]">视野与信息</div>
                <div className="flex items-center justify-between gap-2 py-0.5">
                  <span className="text-[11.2px] text-[#B4C6DA] shrink-0">小地图视野</span>
                  <div className="w-[200px]">
                    <NativeSegmentedSelector<number>
                      height={24}
                      value={lobbyRules.minimapVisibility}
                      options={[
                        { value: 0, label: '官方', disabled: !canManageRoom },
                        { value: 1, label: '友方', disabled: !canManageRoom },
                        { value: 2, label: '全局', disabled: !canManageRoom },
                      ]}
                      onChange={(minimapVisibility) => applyRulePatch({ minimapVisibility })}
                    />
                  </div>
                </div>
                <TacticalToggleSwitch
                  title="头顶血条"
                  compact
                  showDivider
                  disabled={!canManageRoom}
                  checked={lobbyRules.allowOverheadHealthBars}
                  onChange={(allowOverheadHealthBars) =>
                    applyRulePatch({ allowOverheadHealthBars })
                  }
                />
                <TacticalToggleSwitch
                  title="显示敌方详情"
                  compact
                  showDivider
                  disabled={!canManageRoom}
                  checked={lobbyRules.showEnemyInfo}
                  onChange={(showEnemyInfo) => applyRulePatch({ showEnemyInfo })}
                />
                <TacticalToggleSwitch
                  title="允许自由视角"
                  compact
                  disabled={!canManageRoom}
                  checked={lobbyRules.allowExtraCameras}
                  onChange={(allowExtraCameras) => applyRulePatch({ allowExtraCameras })}
                />
              </div>

              {/* Multi-NIC LAN URLs + QR Code + Manual LAN Web Server Switch */}
              <div className="p-2.5 rounded-[4px] bg-[#0B1320]/90 border border-[#2E4663] space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[#EEF4FC]">
                    <Wifi className="w-3.5 h-3.5 text-[#7CE6FC]" />
                    <span>局域网多网卡直连与二维码</span>
                  </div>
                  <CapabilityGateBadge
                    requiredCapability="canHostLanWebServer"
                    labelReady={`LAN :${lanWebServerStatus.port}`}
                    labelLocked="本机未启 LAN 服务"
                    compact
                    showActions={false}
                  />
                </div>

                {capabilities.canHostLanWebServer && (
                  <TacticalToggleSwitch
                    title={`手动局域网网页共享（已连 ${lanWebServerStatus.connectedClients} 客户端）`}
                    compact
                    checked={lanWebServerStatus.enabled}
                    onChange={(enabled) => void commands.toggleLanWebServer?.(enabled)}
                  />
                )}

                <div className="flex gap-2.5 items-start">
                  <div className="flex-1 min-w-0 space-y-1">
                    {lanUrls.length === 0 ? (
                      <div className="text-[10.8px] text-[#7A92AD]">
                        开启本地引擎局域网网页共享后，将列出本机所有网卡地址供手机/电脑扫码加入。
                      </div>
                    ) : (
                      lanUrls.map((url) => {
                        const isSelected = url === activeQrTarget;
                        return (
                          <div
                            key={url}
                            className={`flex items-center justify-between gap-1 px-2 py-1 rounded-[3px] border text-[10.5px] font-mono ${
                              isSelected
                                ? 'bg-[#122A3E] border-[#00B4D8] text-[#7CE6FC]'
                                : 'bg-[#09101C] border-[#263B54] text-[#B4C6DA]'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => setSelectedQrUrl(url)}
                              className="truncate text-left flex-1 cursor-pointer"
                              title="点击切换右侧二维码"
                            >
                              {url}
                            </button>
                            <button
                              type="button"
                              onClick={() => void copyValue(url, '局域网地址')}
                              className="p-0.5 text-[#95ABC6] hover:text-white cursor-pointer shrink-0"
                              title="复制地址"
                            >
                              {copiedText === url ? (
                                <Check className="w-3 h-3 text-[#36D97C]" />
                              ) : (
                                <Copy className="w-3 h-3" />
                              )}
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>

                  {/* QR Code box */}
                  <div className="shrink-0 w-[96px] h-[96px] rounded-[4px] bg-[#F1F6FC] p-1 flex items-center justify-center border border-[#3888C5]">
                    {qrDataUrl ? (
                      <img
                        src={qrDataUrl}
                        alt="局域网扫码加入二维码"
                        className="w-full h-full object-contain"
                      />
                    ) : (
                      <QrCode className="w-10 h-10 text-[#070B12]/60" />
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}
        </ArenaChamferFrame>
      )}
    </div>
  );
}
