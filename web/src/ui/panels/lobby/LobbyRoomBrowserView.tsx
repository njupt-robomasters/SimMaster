import React, { useState } from 'react';
import {
  Check,
  Copy,
  Fingerprint,
  Link2,
  Lock,
  Plus,
  RefreshCw,
  Settings2,
  Users,
} from 'lucide-react';
import type { RoomDirectoryEntry } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore, type PendingIdentityAction } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena';
import {
  ChamferPanel,
  ControlHintStrip,
  SegmentedControl,
  TacticalButton,
} from '@/ui/common';
import {
  formatArenaBadge,
  RoomSourceBadge,
  type LobbySourceFilter,
} from './lobbyBadges';

export interface LobbyRoomBrowserViewProps {
  copiedKey: string | null;
  onCopyText: (text: string, key: string) => void;
  onOpenNetworkDrawer: () => void;
  onOpenCreateRoom: () => void;
  onRequestRoomPassword: (entry: RoomDirectoryEntry) => void;
  onRequireIdentity?: (action: PendingIdentityAction) => void;
}

/**
 * Primary multiplayer room browser: unified public + LAN room directory,
 * source filters, 6-digit room code / share link direct connect, and identity badge.
 */
export function LobbyRoomBrowserView({
  copiedKey,
  onCopyText,
  onOpenNetworkDrawer,
  onOpenCreateRoom,
  onRequestRoomPassword,
  onRequireIdentity,
}: LobbyRoomBrowserViewProps) {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';

  const rooms = useAppStore((s) => s.rooms);
  const identity = useAppStore((s) => s.identity);
  const relays = useAppStore((s) => s.relays);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);
  const setScreen = useAppStore((s) => s.setScreen);
  const openOverlay = useAppStore((s) => s.openOverlay);
  const storeRequestIdentityThen = useAppStore((s) => s.requestIdentityThen);
  const runWithIdentity = onRequireIdentity ?? storeRequestIdentityThen;

  const [sourceFilter, setSourceFilter] = useState<LobbySourceFilter>('all');
  const [quickCode, setQuickCode] = useState('');
  const [quickPassword, setQuickPassword] = useState('');
  const [shareCodeInput, setShareCodeInput] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  const filteredRooms = rooms.filter((r) => {
    if (sourceFilter === 'webrtc') return r.source === 'webrtc-public';
    if (sourceFilter === 'lan') return r.source === 'mdns-offline' || r.source === 'lan-ws';
    return true;
  });

  const lanRooms = filteredRooms.filter((r) => r.source !== 'webrtc-public');
  const publicRooms = filteredRooms.filter((r) => r.source === 'webrtc-public');
  const onlineRelayCount = relays.filter((r) => r.enabled && r.status === 'online').length;

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await commands.refreshRooms?.();
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  };

  const handleJoinEntry = (entry: RoomDirectoryEntry) => {
    if (entry.hasPassword) {
      onRequestRoomPassword(entry);
      return;
    }
    runWithIdentity(async () => {
      try {
        await useAppStore.getState().commands.joinRoom?.(entry);
      } catch (err) {
        useAppStore.getState().pushToast('error', err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleJoinByCode = () => {
    if (quickCode.length !== 6) return;
    const code = quickCode;
    const password = quickPassword || undefined;
    runWithIdentity(async () => {
      try {
        await useAppStore.getState().commands.joinRoomByCode?.(code, password);
      } catch (err) {
        useAppStore.getState().pushToast('error', err instanceof Error ? err.message : String(err));
      }
    });
  };

  const handleImportShareCode = () => {
    const cleanShareCode = shareCodeInput.trim();
    if (!cleanShareCode) return;
    runWithIdentity(async () => {
      try {
        await useAppStore.getState().commands.importRoomShareCode?.(cleanShareCode);
        setShareCodeInput('');
      } catch (err) {
        useAppStore.getState().pushToast('error', err instanceof Error ? err.message : String(err));
      }
    });
  };

  const identityHeaderBadge = (
    <div className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-[#0F1622]/85 border border-[#334964] text-xs">
      <Fingerprint className="w-3.5 h-3.5 text-[#00B4D8] shrink-0" />
      <button
        type="button"
        onClick={() => openOverlay('identityModal')}
        className="flex items-center gap-1.5 text-left hover:text-white transition-colors cursor-pointer"
        title={isEn ? 'Manage / Import Identity Key' : '点击管理或导入身份密钥'}
      >
        <span className="font-semibold text-[#F0F4F8] max-w-[110px] truncate">
          {identity?.displayName ?? (isEn ? 'No Identity' : '未设置身份')}
        </span>
        {identity && (
          <span className="sm-mono text-[10.5px] text-[#9BB0C9]">
            {identity.publicPlayerId.slice(0, 8)}
          </span>
        )}
      </button>
      {identity && (
        <button
          type="button"
          onClick={() => onCopyText(identity.publicPlayerId, 'playerId')}
          className="p-0.5 text-[#9BB0C9] hover:text-[#00B4D8] cursor-pointer"
          title={isEn ? 'Copy Public ID' : '复制选手 ID'}
        >
          {copiedKey === 'playerId' ? (
            <Check className="w-3 h-3 text-[#2ECC71]" />
          ) : (
            <Copy className="w-3 h-3" />
          )}
        </button>
      )}
    </div>
  );

  const renderRoomRow = (room: RoomDirectoryEntry) => {
    const isLan = room.source !== 'webrtc-public';
    const rttColor =
      typeof room.rttMs !== 'number'
        ? '#7A94B2'
        : room.rttMs < 60
          ? '#2ECC71'
          : room.rttMs < 150
            ? '#F4A261'
            : '#E63946';

    return (
      <ChamferPanel
        key={`${room.source}:${room.roomId}`}
        accent={isLan ? 'emerald' : 'cyan'}
        accentEdge="left"
        accentColor={isLan ? '#2ECC71' : '#00B4D8'}
        borderColor={isLan ? '#365A52' : '#304662'}
        surfaceColor="rgba(17, 27, 42, 0.80)"
        cutSize={8}
        bodyClassName="px-4 py-2.5 flex items-center justify-between gap-3"
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[14px] font-bold text-[#F1F6FC] truncate">{room.roomName}</span>
            <RoomSourceBadge source={room.source} isEn={isEn} />
            <span className="px-1.5 py-0.5 text-[10px] sm-mono bg-[#0F1622] border border-[#334964] text-[#D2E2F2]">
              {formatArenaBadge(room.format, isEn)}
            </span>
            {room.hasPassword && <Lock className="w-3.5 h-3.5 text-[#F4A261] shrink-0" />}
          </div>
          <div className="flex flex-wrap items-center gap-3 text-[11px] sm-mono text-[#9BB0C9]">
            <span className="text-[#38BDF8]">#{room.roomCode}</span>
            <span className="truncate max-w-[130px]">{room.hostName}</span>
            <span>{t('web.lobby.membersRatio', room.memberCount, room.maxMembers)}</span>
            <span className={room.allowDirectControl ? 'text-[#2ECC71]' : 'text-[#F4A261]'}>
              {room.allowDirectControl
                ? t('web.lobby.directAllowed')
                : t('web.lobby.directLocked')}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <span className="text-[11.5px] sm-mono font-semibold" style={{ color: rttColor }}>
            {typeof room.rttMs === 'number' ? `${room.rttMs} ms` : '--'}
          </span>
          <TacticalButton
            variant="primary"
            size="sm"
            className="min-w-[74px]"
            data-lobby-join-room={room.roomId}
            onClick={() => handleJoinEntry(room)}
          >
            {isEn ? 'Join' : '加入'}
          </TacticalButton>
        </div>
      </ChamferPanel>
    );
  };

  return (
    <div className="relative w-full h-full flex flex-col justify-between bg-transparent text-[#F0F4F8] overflow-hidden">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            'linear-gradient(90deg, rgba(6, 10, 17, 0.88) 0%, rgba(7, 12, 20, 0.72) 50%, rgba(7, 12, 20, 0.42) 100%)',
        }}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[96px]"
        style={{
          background:
            'linear-gradient(180deg, rgba(6, 10, 17, 0.58) 0%, rgba(6, 10, 17, 0) 100%)',
        }}
      />

      <GlobalTopChromeView showRobotPill={false} />

      <div className="relative z-10 flex-1 min-h-0 flex flex-col px-6 sm:px-9 pt-10 pb-4 max-w-[1200px] w-full mx-auto">
        <header className="flex flex-wrap items-end justify-between gap-4 pb-3 mb-3.5 border-b border-[#2A3D57]/80 shrink-0">
          <div className="min-w-0">
            <nav
              aria-label="Breadcrumb"
              className="flex items-center gap-1.5 text-[11.5px] font-semibold tracking-[0.12em]"
            >
              <button
                type="button"
                onClick={() => setScreen('menu')}
                className="text-[#00C4EA] hover:text-[#8CE9FC] transition-colors cursor-pointer"
              >
                {isEn ? 'MAIN MENU' : '主菜单'}
              </button>
              <span className="text-[#4E6987]">/</span>
              <span className="text-[#8DA8C6]">{isEn ? 'JOIN MATCH' : '加入比赛'}</span>
            </nav>
            <h1 className="text-[24px] font-bold leading-tight text-[#F3F7FC] tracking-wide truncate mt-1">
              {isEn ? 'Join Match' : '加入比赛'}
            </h1>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {identityHeaderBadge}
            <TacticalButton
              variant="ghost"
              size="sm"
              leftIcon={<Settings2 className="w-3.5 h-3.5 text-[#00B4D8]" />}
              onClick={onOpenNetworkDrawer}
            >
              {isEn ? 'Network & Relays' : '中继与网络'}
            </TacticalButton>
            <TacticalButton
              variant="amber"
              size="sm"
              leftIcon={<Plus className="w-3.5 h-3.5" />}
              data-lobby-open-create-btn
              onClick={onOpenCreateRoom}
            >
              {isEn ? 'Create Room' : '创建房间'}
            </TacticalButton>
          </div>
        </header>

        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2.5 mb-3">
          <SegmentedControl<LobbySourceFilter>
            size="xs"
            value={sourceFilter}
            options={[
              { value: 'all', label: t('web.lobby.filterAll'), badge: String(rooms.length) },
              {
                value: 'webrtc',
                label: isEn ? 'Public Match' : '公网联机',
                badge: String(rooms.filter((r) => r.source === 'webrtc-public').length),
              },
              {
                value: 'lan',
                label: isEn ? 'LAN Match' : '局域网联机',
                badge: String(rooms.filter((r) => r.source !== 'webrtc-public').length),
              },
            ]}
            onChange={setSourceFilter}
          />
          <TacticalButton
            variant="ghost"
            size="xs"
            loading={refreshing}
            leftIcon={<RefreshCw className="w-3 h-3" />}
            onClick={() => void handleRefresh()}
          >
            {isEn ? 'Refresh' : '刷新列表'}
          </TacticalButton>
        </div>

        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[1.52fr_1fr] gap-4 overflow-hidden">
          <ChamferPanel
            accent="amber"
            accentEdge="top"
            accentColor="#F4A261"
            cutSize={12}
            surfaceColor="rgba(13, 20, 32, 0.80)"
            className="min-h-0 flex flex-col"
            bodyClassName="flex-1 min-h-0 overflow-y-auto sm-scroll p-5 space-y-4"
          >
            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[12.5px] font-bold text-[#00B4D8]">
                  {isEn ? 'LAN Rooms' : '局域网联机'}
                </span>
                <span className="text-[11px] sm-mono text-[#627893]">{lanRooms.length}</span>
              </div>

              {lanRooms.length === 0 ? (
                <p className="text-[12px] text-[#738CA8] pl-0.5">
                  {isEn ? 'No LAN rooms discovered yet.' : '暂未发现局域网房间。'}
                </p>
              ) : (
                <div className="space-y-2">{lanRooms.map(renderRoomRow)}</div>
              )}
            </section>

            <div className="h-[1px] bg-[#283C55]/80" />

            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[12.5px] font-bold text-[#F4A261]">
                  {isEn ? 'Public Rooms' : '公网联机'}
                </span>
                <span className="text-[11px] sm-mono text-[#627893]">{publicRooms.length}</span>
              </div>

              {publicRooms.length === 0 ? (
                <div className="py-10 px-4 text-center space-y-2 rounded-[3px] bg-[#0B121F]/55 border border-[#223348]/85">
                  <Users className="w-7 h-7 text-[#456284] mx-auto" />
                  <p className="text-[12.5px] text-[#9BB0C9]">
                    {isEn ? 'No public rooms online' : '暂无可用公网房间'}
                  </p>
                  <p className="text-[11px] text-[#667F9B]">
                    {isEn
                      ? 'Use room code on the right to connect directly'
                      : '可在右侧输入 6 位房间号或分享码直连'}
                  </p>
                </div>
              ) : (
                <div className="space-y-2">{publicRooms.map(renderRoomRow)}</div>
              )}
            </section>
          </ChamferPanel>

          <ChamferPanel
            accent="cyan"
            showBrackets
            cutSize={12}
            surfaceColor="rgba(13, 20, 32, 0.80)"
            className="min-h-0 flex flex-col self-start w-full"
            bodyClassName="p-5 space-y-3.5"
          >
            <div className="space-y-0.5">
              <div className="sm-eyebrow">{isEn ? 'DIRECT CONNECT' : '直连入口'}</div>
              <div className="text-[15px] font-bold text-[#F1F6FC]">
                {isEn ? 'Room Code / Share Link' : '房间号 / 分享码直连'}
              </div>
            </div>

            <div className="space-y-1">
              <label className="block text-[11.5px] text-[#9BB0C9]">
                {isEn ? '6-Digit Room Code' : '6 位房间号'}
              </label>
              <input
                type="text"
                maxLength={6}
                data-lobby-room-code-input
                value={quickCode}
                onChange={(e) => setQuickCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder={isEn ? 'e.g. 482916' : '如 482916'}
                className="sm-input w-full sm-mono tracking-[0.22em]"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-[11.5px] text-[#9BB0C9]">
                {isEn ? 'Room Password (Optional)' : '房间密码（可选）'}
              </label>
              <input
                type="password"
                data-lobby-room-password-input
                value={quickPassword}
                onChange={(e) => setQuickPassword(e.target.value)}
                placeholder={isEn ? 'Leave blank if open' : '公开房间留空即可'}
                className="sm-input w-full"
              />
            </div>

            <TacticalButton
              variant="primary"
              size="md"
              className="w-full"
              data-lobby-join-code-btn
              disabled={quickCode.length !== 6}
              onClick={handleJoinByCode}
            >
              {isEn ? 'Connect & Enter Match' : '连接并进入赛场'}
            </TacticalButton>

            <div className="h-[1px] bg-[#253952]/80" />

            <div className="space-y-2">
              <div className="text-[12px] font-semibold text-[#DCE8F5]">
                {t('web.lobby.importShareCode')}
              </div>
              <input
                type="text"
                data-lobby-share-code-input
                value={shareCodeInput}
                onChange={(e) => setShareCodeInput(e.target.value)}
                placeholder={t('web.lobby.shareCodePlaceholder')}
                className="sm-input w-full sm-mono text-xs"
              />
              <TacticalButton
                variant="ghost"
                size="sm"
                className="w-full"
                data-lobby-import-share-btn
                leftIcon={<Link2 className="w-3.5 h-3.5" />}
                disabled={!shareCodeInput.trim()}
                onClick={handleImportShareCode}
              >
                {t('web.lobby.importShareCode')}
              </TacticalButton>
            </div>

            <div className="h-[1px] bg-[#253952]/80" />

            <div className="flex items-center justify-between gap-2 text-[11px] text-[#8DA6C2]">
              <span className="sm-mono">
                {isEn
                  ? `Relays: ${relays.filter((r) => r.enabled).length} enabled${onlineRelayCount > 0 ? ` (${onlineRelayCount} online)` : ''}`
                  : `中继节点: ${relays.filter((r) => r.enabled).length} 已启用${onlineRelayCount > 0 ? ` · ${onlineRelayCount} 在线` : ''}`}
              </span>
              <button
                type="button"
                onClick={onOpenNetworkDrawer}
                className="text-[#00B4D8] hover:text-[#7CE6FC] transition-colors cursor-pointer"
              >
                {isEn ? 'Configure' : '配置节点'}
              </button>
            </div>
          </ChamferPanel>
        </div>
      </div>

      <ControlHintStrip context="join-match" />
    </div>
  );
}
