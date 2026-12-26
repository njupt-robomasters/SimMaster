import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Fingerprint,
  Lock,
  RefreshCw,
  Users,
} from 'lucide-react';
import { getPlatformSystemUsername } from '@/app/PlatformShellAdapter';
import type { RoomDirectoryEntry } from '@/contracts';
import { useI18n } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { identityService } from '@/identity';
import { APP_VERSION, classifyVersionMismatch } from '@/net/ProtoCodec';
import { parseRoomShareCode } from '@/net/multiplayer/roomShareAndDirectory';
import { useAppStore, type PendingIdentityAction } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena';
import { LobbyNatStatus, RoomNatSummary } from './LobbyNatStatus';
import {
  ChamferPanel,
  ControlHintStrip,
  PageBreadcrumbBar,
  TacticalButton,
} from '@/ui/common';
import {
  classifyLobbyActionErrorKind,
  formatArenaBadge,
} from './lobbyBadges';

export const LOBBY_INITIAL_SCAN_MIN_MS = 1600;
export const LOBBY_AUTO_REFRESH_INTERVAL_MS = 4000;

function versionHint(room: RoomDirectoryEntry, isEn: boolean): string | null {
  const version = room.protocolVersion;
  if (!version || version === APP_VERSION) return null;
  switch (classifyVersionMismatch(APP_VERSION, version)) {
    case 'VERSION_LOCAL_OUTDATED': return isEn ? 'Update your client to join' : '请更新客户端后加入';
    case 'VERSION_REMOTE_OUTDATED': return isEn ? 'Host update required' : '请房主更新客户端';
    default: return isEn ? 'Client versions differ' : '请使用与房主一致的客户端版本';
  }
}

export interface LobbyRoomBrowserViewProps {
  copiedKey: string | null;
  onCopyText: (text: string, key: string) => void;
  onRequestRoomPassword: (entry: RoomDirectoryEntry) => void;
  onRequireIdentity?: (action: PendingIdentityAction) => void;
}

/**
 * Resolves a 6-digit room code (or transparently pasted `#123456`, `SMROOM-...`, or invite URL)
 * into a join token accepted by `UnifiedMultiplayerManager.joinRoomByCode`.
 */
export function resolveDirectRoomCodeInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const digitsMatch = trimmed.match(/^#?(\d{6})$/);
  if (digitsMatch) return digitsMatch[1];
  if (parseRoomShareCode(trimmed)) return trimmed;
  try {
    const parsedUrl = new URL(trimmed);
    const param =
      parsedUrl.searchParams.get('room') ??
      parsedUrl.searchParams.get('roomCode') ??
      parsedUrl.searchParams.get('code');
    if (param) {
      const clean = param.trim();
      if (/^\d{6}$/.test(clean) || parseRoomShareCode(clean)) return clean;
    }
  } catch {
    // Not a URL
  }
  return null;
}

/**
 * Clean Join Match (`加入比赛`) room browser:
 * inline editable player nickname strip, unified discovered public rooms list,
 * and single 6-digit room code direct join card.
 */
export function LobbyRoomBrowserView({
  copiedKey,
  onCopyText,
  onRequestRoomPassword,
  onRequireIdentity,
}: LobbyRoomBrowserViewProps) {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';

  const rooms = useAppStore((s) => s.rooms);
  const identity = useAppStore((s) => s.identity);
  const localEngineConnected = useAppStore((s) => s.capabilities.localEngineConnected);
  const desktopSystemUsername = useAppStore((s) => s.desktopSystemUsername);
  const commands = useAppStore((s) => s.commands);
  const refreshRoomsCmd = useAppStore((s) => s.commands.refreshRooms);
  const setIdentity = useAppStore((s) => s.setIdentity);
  const pushToast = useAppStore((s) => s.pushToast);
  const setScreen = useAppStore((s) => s.setScreen);
  const storeRequestIdentityThen = useAppStore((s) => s.requestIdentityThen);
  const runWithIdentity = onRequireIdentity ?? storeRequestIdentityThen;

  const platformUsername = getPlatformSystemUsername(
    localEngineConnected ? desktopSystemUsername : null,
  );

  const hasEditedNicknameRef = useRef(false);
  const [nicknameDraft, setNicknameDraft] = useState(
    () => identity?.displayName ?? platformUsername ?? '',
  );
  const [savingNickname, setSavingNickname] = useState(false);
  const [quickCode, setQuickCode] = useState('');
  const [quickPassword, setQuickPassword] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [initialScanning, setInitialScanning] = useState(
    () => useAppStore.getState().rooms.length === 0,
  );
  const discoveryInFlightRef = useRef(false);
  const [joiningKey, setJoiningKey] = useState<string | null>(null);
  const joiningKeyRef = useRef<string | null>(null);

  // Sync inline nickname draft with store identity updates.
  useEffect(() => {
    if (identity) {
      hasEditedNicknameRef.current = false;
      setNicknameDraft(identity.displayName);
    } else if (!hasEditedNicknameRef.current) {
      setNicknameDraft(platformUsername ?? '');
    }
  }, [identity, platformUsername]);

  // Clear the initial scanning state immediately as soon as any room arrives.
  useEffect(() => {
    if (rooms.length > 0 && initialScanning) {
      setInitialScanning(false);
    }
  }, [rooms.length, initialScanning]);

  // Automatically start/refresh room directory discovery upon entering Join Match
  // (re-arming immediately if `commands.refreshRooms` registers shortly after mount),
  // keep a clean scanning state during the initial sweep, and gently auto-poll while open.
  useEffect(() => {
    let disposed = false;
    const needsInitialScan = useAppStore.getState().rooms.length === 0;
    let initialTimerDone = !needsInitialScan;
    let initialPromiseDone = !needsInitialScan;

    const finishInitialScanIfReady = () => {
      if (!disposed && initialTimerDone && initialPromiseDone) {
        setInitialScanning((cur) => (cur ? false : cur));
      }
    };

    const initialScanTimer = needsInitialScan
      ? window.setTimeout(() => {
          initialTimerDone = true;
          finishInitialScanIfReady();
        }, LOBBY_INITIAL_SCAN_MIN_MS)
      : null;

    if (!refreshRoomsCmd) {
      initialPromiseDone = true;
      return () => {
        disposed = true;
        if (initialScanTimer !== null) window.clearTimeout(initialScanTimer);
      };
    }

    if (needsInitialScan) {
      setInitialScanning((cur) => (cur ? cur : true));
    }

    const runDiscovery = (isInitial: boolean) => {
      if (disposed || discoveryInFlightRef.current) return;
      discoveryInFlightRef.current = true;
      void Promise.resolve(refreshRoomsCmd())
        .catch(() => {})
        .finally(() => {
          discoveryInFlightRef.current = false;
          if (isInitial && needsInitialScan) {
            initialPromiseDone = true;
            finishInitialScanIfReady();
          }
        });
    };

    runDiscovery(true);

    const autoPollTimer = window.setInterval(() => {
      runDiscovery(false);
    }, LOBBY_AUTO_REFRESH_INTERVAL_MS);

    return () => {
      disposed = true;
      discoveryInFlightRef.current = false;
      if (initialScanTimer !== null) window.clearTimeout(initialScanTimer);
      window.clearInterval(autoPollTimer);
    };
  }, [refreshRoomsCmd]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await refreshRoomsCmd?.();
    } catch (err) {
      pushToast('error', localizeRuntimeError(err, '刷新房间列表失败，请稍后重试'));
    } finally {
      setRefreshing(false);
    }
  };

  const isScanningRooms = initialScanning || refreshing;

  const handleSaveNickname = async () => {
    const nextName = nicknameDraft.trim().slice(0, 32);
    if (!nextName || savingNickname) return;

    setSavingNickname(true);
    try {
      const currentIdentity = useAppStore.getState().identity;
      if (currentIdentity) {
        const extCommands = useAppStore.getState().commands as typeof commands & {
          updateDisplayName?: (name: string) => Promise<unknown> | unknown;
        };
        if (extCommands.renameIdentity) {
          await extCommands.renameIdentity(nextName);
        } else if (extCommands.updateDisplayName) {
          await extCommands.updateDisplayName(nextName);
        } else {
          const updated = identityService.updateDisplayName(nextName);
          setIdentity(updated ?? { ...currentIdentity, displayName: nextName });
        }

        const latest = useAppStore.getState().identity;
        if (latest && latest.displayName !== nextName) {
          const updated = identityService.updateDisplayName(nextName);
          setIdentity(updated ?? { ...latest, displayName: nextName });
        }
        hasEditedNicknameRef.current = false;
        pushToast('success', isEn ? `Nickname updated: ${nextName}` : `已更新昵称：${nextName}`);
      } else {
        const created = commands.createIdentity
          ? await commands.createIdentity(nextName)
          : await identityService.createIdentity(nextName);
        if (created && useAppStore.getState().identity?.publicPlayerId !== created.publicPlayerId) {
          setIdentity(created);
        }
        hasEditedNicknameRef.current = false;
        pushToast(
          'success',
          isEn
            ? `Identity created: ${created.displayName}`
            : `已创建身份并保存昵称：${created.displayName}`,
        );
      }
    } catch (err) {
      pushToast('warning', localizeRuntimeError(err, '更新昵称失败，请稍后重试'));
    } finally {
      setSavingNickname(false);
    }
  };

  const handleJoinEntry = (entry: RoomDirectoryEntry) => {
    if (joiningKeyRef.current !== null) return;
    if (entry.hasPassword) {
      onRequestRoomPassword(entry);
      return;
    }
    const rowKey = `${entry.source}:${entry.roomId}`;
    runWithIdentity(async () => {
      if (joiningKeyRef.current !== null) return;
      joiningKeyRef.current = rowKey;
      setJoiningKey(rowKey);
      try {
        await useAppStore.getState().commands.joinRoom?.(entry);
      } catch (err) {
        if (!(err as { __toasted?: boolean } | null)?.__toasted) {
          useAppStore
            .getState()
            .pushToast(
              classifyLobbyActionErrorKind(err),
              localizeRuntimeError(err, '加入房间失败，请稍后重试'),
            );
        }
      } finally {
        if (joiningKeyRef.current === rowKey) {
          joiningKeyRef.current = null;
        }
        setJoiningKey((cur) => (cur === rowKey ? null : cur));
      }
    });
  };

  const resolvedQuickCode = resolveDirectRoomCodeInput(quickCode);

  const handleJoinByCode = () => {
    if (!resolvedQuickCode || joiningKeyRef.current !== null) return;
    const code = resolvedQuickCode;
    const password = quickPassword || undefined;
    runWithIdentity(async () => {
      if (joiningKeyRef.current !== null) return;
      joiningKeyRef.current = '__code__';
      setJoiningKey('__code__');
      try {
        await useAppStore.getState().commands.joinRoomByCode?.(code, password);
      } catch (err) {
        if (!(err as { __toasted?: boolean } | null)?.__toasted) {
          useAppStore
            .getState()
            .pushToast(
              classifyLobbyActionErrorKind(err),
              localizeRuntimeError(err, '加入房间失败，请稍后重试'),
            );
        }
      } finally {
        if (joiningKeyRef.current === '__code__') {
          joiningKeyRef.current = null;
        }
        setJoiningKey((cur) => (cur === '__code__' ? null : cur));
      }
    });
  };

  const renderRoomRow = (room: RoomDirectoryEntry) => {
    const rowKey = `${room.source}:${room.roomId}`;
    const isJoiningThisRow = joiningKey === rowKey;
    const hint = versionHint(room, isEn);

    return (
      <ChamferPanel
        key={rowKey}
        accent="cyan"
        accentEdge="left"
        accentColor="#00B4D8"
        borderColor="#304662"
        surfaceColor="rgba(17, 27, 42, 0.80)"
        cutSize={8}
        data-lobby-room-row={room.roomId}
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
            <span
              className={
                room.allowDirectControl
                  ? 'px-1.5 py-0.5 rounded-[2px] text-[10.5px] leading-none bg-[#2ECC71]/10 border border-[#2ECC71]/35 text-[#6EE7A8]'
                  : 'px-1.5 py-0.5 rounded-[2px] text-[10.5px] leading-none bg-[#F4A261]/12 border border-[#F4A261]/40 text-[#F8C485]'
              }
            >
              {room.allowDirectControl
                ? t('web.lobby.directAllowed')
                : t('web.lobby.directLocked')}
            </span>
          </div>
          <RoomNatSummary summary={room.natSummary} />
          {hint && <div className="text-[11px] text-[#E09F5A]">{hint}</div>}
        </div>

        <div className="flex items-center shrink-0">
          <TacticalButton
            variant="primary"
            size="sm"
            className="min-w-[76px]"
            loading={isJoiningThisRow}
            disabled={joiningKey !== null || Boolean(hint)}
            data-lobby-join-room={room.roomId}
            onClick={() => handleJoinEntry(room)}
          >
            {isJoiningThisRow ? (isEn ? 'Joining…' : '加入中…') : isEn ? 'Join' : '加入'}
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
        <PageBreadcrumbBar
          pageTitle={isEn ? 'Join Match' : '加入比赛'}
          backLabel={isEn ? 'Back' : '返回'}
          showBackButton
          onBack={() => setScreen('menu')}
          backButtonProps={{ 'data-lobby-back-btn': '' }}
          className="mb-4 shrink-0"
          rightSlot={
            /* Inline Editable Player Nickname & Identity Strip */
            <div
              data-lobby-identity-bar
              className="flex flex-wrap items-center gap-2 px-3 py-1.5 rounded-[3px] bg-[#0B121F]/90 border border-[#334964] shrink-0"
            >
              <Fingerprint className="w-3.5 h-3.5 text-[#00B4D8] shrink-0" />
              <label
                htmlFor="lobby-nickname-input"
                className="text-[11.5px] leading-none font-semibold text-[#9BB0C9] shrink-0"
              >
                {isEn ? 'My Nickname' : '我的昵称'}
              </label>
              <input
                id="lobby-nickname-input"
                type="text"
                maxLength={32}
                data-lobby-nickname-input
                value={nicknameDraft}
                onChange={(e) => {
                  hasEditedNicknameRef.current = true;
                  setNicknameDraft(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleSaveNickname();
                  }
                }}
                placeholder={isEn ? 'Enter display name' : '输入显示昵称'}
                className="w-[152px] sm:w-[176px] h-[28px] px-2.5 rounded-[2px] bg-[#070C15] border border-[#2D4561] text-[12px] text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
              />
              <TacticalButton
                variant="primary"
                size="xs"
                loading={savingNickname}
                disabled={!nicknameDraft.trim() || savingNickname}
                className="h-[28px] py-0 leading-none"
                data-lobby-nickname-save-btn
                onClick={() => void handleSaveNickname()}
              >
                {isEn ? 'Save' : '保存'}
              </TacticalButton>

              {identity ? (
                <div className="inline-flex items-center h-[28px] pl-2 ml-0.5 border-l border-[#253B55]">
                  <div
                    data-lobby-player-uid-pill
                    className="inline-flex items-center h-[28px] gap-1.5 px-2.5 rounded-[2px] bg-[#00B4D8]/12 border border-[#00B4D8]/40"
                  >
                    <span className="inline-flex items-baseline gap-1.5 leading-none">
                      <span
                        data-lobby-player-uid-label
                        className="sm-mono text-[11px] leading-none font-semibold tracking-wider text-[#8FB5D4] select-none"
                      >
                        UID
                      </span>
                      <span
                        className="sm-mono text-[11px] leading-none font-semibold tracking-[0.06em] text-[#7CE6FC]"
                        data-lobby-player-uid
                      >
                        {identity.publicPlayerId}
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => onCopyText(identity.publicPlayerId, 'playerId')}
                      className="inline-flex items-center justify-center w-4 h-4 rounded-[2px] text-[#8FB5D4] hover:text-[#7CE6FC] transition-colors cursor-pointer shrink-0"
                      title={isEn ? 'Copy Public UID' : '复制选手 UID'}
                    >
                      {copiedKey === 'playerId' ? (
                        <Check className="w-3 h-3 text-[#36D97C]" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                    </button>
                  </div>
                </div>
              ) : (
                <span
                  className="inline-flex items-center h-[28px] text-[10.5px] leading-none text-[#7D95B2] pl-2 border-l border-[#253B55]"
                  data-lobby-identity-lazy-hint
                >
                  {isEn ? 'Not created · Save to create' : '未建档 · 保存即建档'}
                </span>
              )}
            </div>
          }
        />

        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[1.52fr_1fr] gap-4 overflow-hidden">
          {/* Unified Discovered Public Rooms List (No Scope Filter Tabs) */}
          <ChamferPanel
            accent="cyan"
            accentEdge="top"
            accentColor="#00B4D8"
            cutSize={12}
            surfaceColor="rgba(13, 20, 32, 0.82)"
            className="min-h-0 flex flex-col"
            bodyClassName="flex-1 min-h-0 flex flex-col p-5 gap-3.5 overflow-hidden"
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
                <LobbyNatStatus />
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
                  {isScanningRooms ? (
                    <>
                      <RefreshCw className="w-6 h-6 text-[#00B4D8] animate-spin" />
                      <p className="text-[12.5px] text-[#C4D6EA]">
                        {isEn ? 'Searching for public rooms…' : '正在搜索公开房间…'}
                      </p>
                      <p className="text-[11px] text-[#667F9B]">
                        {isEn
                          ? 'Scanning public rooms automatically, or enter a 6-digit room code on the right'
                          : '正在自动扫描公开房间，也可在右侧输入 6 位房间号直连'}
                      </p>
                    </>
                  ) : (
                    <>
                      <Users className="w-7 h-7 text-[#456284]" />
                      <p className="text-[12.5px] text-[#9BB0C9]">
                        {isEn ? 'No public rooms discovered yet' : '暂未发现可用公开房间'}
                      </p>
                      <p className="text-[11px] text-[#667F9B]">
                        {isEn
                          ? 'Auto-scanning in background · Click Refresh above or enter a 6-digit room code on the right'
                          : '后台将持续自动扫描 · 可点击上方刷新列表，或在右侧输入 6 位房间号直连'}
                      </p>
                    </>
                  )}
                </div>
              ) : (
                <div className="space-y-2.5">{rooms.map(renderRoomRow)}</div>
              )}
            </div>
          </ChamferPanel>

          {/* Single 6-Digit Room Code Direct Connect Card */}
          <ChamferPanel
            accent="cyan"
            showBrackets
            cutSize={12}
            surfaceColor="rgba(13, 20, 32, 0.82)"
            className="min-h-0 flex flex-col self-start w-full"
            bodyClassName="p-5 space-y-3.5"
          >
            <div className="shrink-0 flex items-center justify-between gap-3 pb-2.5 border-b border-[#253952]/80">
              <span className="text-[14px] font-bold text-[#F1F6FC] truncate">
                {isEn ? 'Join by Room Code' : '房间号直连'}
              </span>
            </div>

            <div className="space-y-1">
              <label className="block text-[11.5px] text-[#9BB0C9]">
                {isEn ? '6-Digit Room Code' : '6 位房间号'}
              </label>
              <input
                type="text"
                data-lobby-room-code-input
                value={quickCode}
                onChange={(e) => {
                  const raw = e.target.value;
                  if (/^[\d\s#]*$/.test(raw)) {
                    setQuickCode(raw.replace(/\D/g, '').slice(0, 6));
                  } else {
                    setQuickCode(raw.trim());
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && resolvedQuickCode) handleJoinByCode();
                }}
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
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && resolvedQuickCode) handleJoinByCode();
                }}
                placeholder={isEn ? 'Leave blank if open' : '公开房间留空即可'}
                className="sm-input w-full"
              />
            </div>

            <TacticalButton
              variant="primary"
              size="md"
              className="w-full"
              loading={joiningKey === '__code__'}
              data-lobby-join-code-btn
              disabled={!resolvedQuickCode || joiningKey !== null}
              onClick={handleJoinByCode}
            >
              {joiningKey === '__code__'
                ? isEn
                  ? 'Connecting…'
                  : '连接中…'
                : isEn
                  ? 'Connect & Enter Match'
                  : '连接并进入赛场'}
            </TacticalButton>
          </ChamferPanel>
        </div>
      </div>

      <ControlHintStrip context="join-match" />
    </div>
  );
}
