import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Lock, RefreshCw, Users } from 'lucide-react';
import type { RoomDirectoryEntry } from '@/contracts';
import { NAT_LABELS } from '@/i18n/networkLabels';
import { useI18n } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { natDetector } from '@/net/NatTypeDetector';
import { APP_VERSION, versionLabel } from '@/net/ProtoCodec';
import { useAppStore } from '@/store';
import { ChamferPanel, TacticalButton } from '@/ui/common';
import { formatArenaBadge } from '../lobbyBadges';

function useRoomDirectory() {
  const { t, language } = useI18n();
  const directory = useAppStore((s) => s.rooms);
  const { rooms, otherRooms } = useMemo(() => {
    const rooms: RoomDirectoryEntry[] = [];
    const otherRooms: RoomDirectoryEntry[] = [];
    for (const room of directory) {
      if (room.protocolVersion === APP_VERSION) rooms.push(room);
      else otherRooms.push(room);
    }
    return { rooms, otherRooms };
  }, [directory]);

  const refreshRoomsCmd = useAppStore((s) => s.commands.refreshRooms);
  const pushToast = useAppStore((s) => s.pushToast);
  const [refreshing, setRefreshing] = useState(false);
  const [initialScanning, setInitialScanning] = useState(
    () => useAppStore.getState().rooms.length === 0,
  );

  // The directory owns background updates and expiry. Query again only on a manual refresh.
  useEffect(() => {
    if (!refreshRoomsCmd) return;
    let disposed = false;
    void (async () => {
      try {
        await refreshRoomsCmd();
      } catch (err) {
        if (!disposed) pushToast('error', localizeRuntimeError(err, t('web.lobby.refreshFailed'), language));
      } finally {
        if (!disposed) setInitialScanning(false);
      }
    })();
    return () => { disposed = true; };
  }, [refreshRoomsCmd, pushToast, t, language]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await refreshRoomsCmd?.();
    } catch (err) {
      pushToast('error', localizeRuntimeError(err, t('web.lobby.refreshFailed'), language));
    } finally {
      setRefreshing(false);
    }
  };

  const isScanningRooms = (initialScanning && directory.length === 0) || refreshing;
  return { rooms, otherRooms, refreshing, isScanningRooms, handleRefresh };
}

interface RoomDirectoryProps {
  joiningKey: string | null;
  onJoin: (room: RoomDirectoryEntry) => void;
}

function RoomRow({ room, joiningKey, onJoin }: RoomDirectoryProps & { room: RoomDirectoryEntry }) {
  const isEn = useI18n().language === 'en-US';
  const isJoiningThisRow = joiningKey === room.roomCode;
  return (
    <ChamferPanel
      accent="cyan"
      accentEdge="left"
      accentColor="#00B4D8"
      borderColor="#304662"
      surfaceColor="rgba(17, 27, 42, 0.80)"
      cutSize={8}
      data-lobby-room-row={room.roomCode}
      bodyClassName="px-4 py-3 flex items-center justify-between gap-4"
    >
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="text-[14px] font-bold text-[#F1F6FC] truncate leading-tight">
            {room.roomName}
          </span>
          {room.hasPassword && (
            <Lock
              className="w-3.5 h-3.5 text-[#F4A261] shrink-0"
              aria-label={isEn ? 'Password required' : '需要密码'}
            />
          )}
          <span className="px-1.5 py-0.5 text-[10px] sm-mono leading-none rounded-[2px] bg-[#0F1622] border border-[#334964] text-[#D2E2F2] shrink-0">
            {formatArenaBadge(room.format, isEn)}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2.5 text-[11px] sm-mono leading-none text-[#9BB0C9]">
          <span className="font-semibold text-[#7CE6FC] tracking-wider">#{room.roomCode}</span>
          <span aria-hidden="true" className="text-[#3A516E] select-none">
            ·
          </span>
          <span data-lobby-member-count>{room.memberCount} {isEn ? 'online' : '人在线'}</span>
        </div>
      </div>

      <div className="flex items-center shrink-0">
        <TacticalButton
          variant="primary"
          size="sm"
          className="min-w-[76px]"
          loading={isJoiningThisRow}
          disabled={joiningKey !== null}
          data-lobby-join-room={room.roomCode}
          onClick={() => onJoin(room)}
        >
          {isJoiningThisRow ? (isEn ? 'Joining…' : '加入中…') : isEn ? 'Join' : '加入'}
        </TacticalButton>
      </div>
    </ChamferPanel>
  );
}

export function RoomDirectory({ joiningKey, onJoin }: RoomDirectoryProps) {
  const isEn = useI18n().language === 'en-US';
  const { t } = useI18n();
  const nat = useSyncExternalStore(natDetector.subscribe, natDetector.snapshot, natDetector.snapshot);
  const { rooms, otherRooms, refreshing, isScanningRooms, handleRefresh } = useRoomDirectory();

  return (
    <ChamferPanel
      accent="cyan"
      accentEdge="top"
      accentColor="#00B4D8"
      cutSize={12}
      surfaceColor="rgba(13, 20, 32, 0.82)"
      className="min-h-0 flex flex-col"
      bodyClassName="sm-room-directory flex-1 min-h-0 flex flex-col p-5 gap-3.5 overflow-hidden"
    >
      <div className="shrink-0 flex items-center justify-between gap-3 pb-2.5 border-b border-[#253952]/80">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-[14px] font-bold text-[#F1F6FC] truncate">
            {isEn ? 'Public Rooms' : '公开房间列表'}
          </span>
          <span
            data-lobby-room-count
            className="px-1.5 py-0.5 rounded-[2px] sm-mono text-[10.5px] bg-[#00B4D8]/16 border border-[#00B4D8]/45 text-[#7CE6FC]"
          >
            {rooms.length}
          </span>
        </div>
        <div className="inline-flex items-center gap-2 shrink-0">
          <span data-lobby-nat={nat.natType} className="text-[11px] text-[#9BB0C9]">
            {t(NAT_LABELS[nat.testing ? 'testing' : nat.natType])}
          </span>
          <TacticalButton
            variant="ghost"
            size="xs"
            loading={refreshing}
            leftIcon={<RefreshCw className="w-3 h-3" />}
            data-lobby-refresh-btn
            onClick={() => void handleRefresh()}
          >
            {isEn ? 'Refresh' : '刷新列表'}
          </TacticalButton>
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto sm-scroll pr-0.5" data-lobby-room-list>
        {rooms.length === 0 ? (
          <div
            data-lobby-empty-state={isScanningRooms ? 'scanning' : 'empty'}
            className="h-full min-h-[220px] flex flex-col items-center justify-center py-10 px-4 text-center space-y-2 rounded-[3px] bg-[#0B121F]/60 border border-[#223348]/85"
          >
            {isScanningRooms
              ? <RefreshCw className="w-6 h-6 text-[#00B4D8] animate-spin" />
              : <Users className="w-7 h-7 text-[#456284]" />}
            <p className="text-[12.5px] text-[#C4D6EA]">
              {isScanningRooms
                ? (isEn ? 'Searching for public rooms…' : '正在搜索公开房间…')
                : (isEn ? 'No public rooms discovered yet' : '暂未发现可用公开房间')}
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {rooms.map((room) => (
              <RoomRow key={room.roomCode} room={room} joiningKey={joiningKey} onJoin={onJoin} />
            ))}
          </div>
        )}
      </div>
      {otherRooms.length > 0 && (
        <details data-lobby-other-versions className="max-h-[40%] overflow-y-auto sm-scroll shrink-0 border-t border-[#253952]">
          <summary className="cursor-pointer pt-3 text-[12px] font-semibold text-[#9BB0C9] hover:text-[#C4D6EA]">
            {isEn ? 'Other versions (' + otherRooms.length + ')' : '其他版本房间（' + otherRooms.length + '）'}
          </summary>
          {otherRooms.map(({ roomCode, protocolVersion }) => (
            <div key={protocolVersion + '/' + roomCode} data-lobby-other-room={roomCode}
              className="mt-2.5 flex items-center justify-between gap-3 rounded-[3px] bg-[#0B121F]/75 px-4 py-2.5">
              <span className="text-[12px] sm-mono text-[#9BB0C9] truncate">#{roomCode} · {versionLabel(protocolVersion)}</span>
              <TacticalButton variant="ghost" size="sm" className="min-w-[76px]" disabled>
                {isEn ? 'Join' : '加入'}
              </TacticalButton>
            </div>
          ))}
        </details>
      )}
    </ChamferPanel>
  );
}
