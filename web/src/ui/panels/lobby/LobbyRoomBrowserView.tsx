import { useRef, useState } from 'react';
import type { RoomDirectoryEntry } from '@/contracts';
import { useI18n } from '@/i18n';
import { useMobileArena } from '@/mobileArena';
import '../handheldMenus.css';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { useAppStore, type PendingIdentityAction } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena';
import { ControlHintStrip, PageBreadcrumbBar } from '@/ui/common';
import { DirectJoinCard } from './browser/DirectJoinCard';
import { LobbyIdentityBar } from './browser/LobbyIdentityBar';
import { RoomDirectory } from './browser/RoomDirectory';
import { classifyLobbyActionErrorKind } from './lobbyBadges';

export { resolveDirectRoomCodeInput } from './browser/DirectJoinCard';

export interface LobbyRoomBrowserViewProps {
  copiedKey: string | null;
  onCopyText: (text: string, key: string) => void;
  onRequestRoomPassword: (entry: RoomDirectoryEntry) => void;
  onRequireIdentity?: (action: PendingIdentityAction) => void;
}

const CODE_JOIN = '__code__';

type JoinOptions = Pick<LobbyRoomBrowserViewProps, 'onRequireIdentity' | 'onRequestRoomPassword'>;

/** Both cards share the same in-flight operation, including joins resumed after identity creation. */
function useRoomJoin({ onRequireIdentity, onRequestRoomPassword }: JoinOptions) {
  const { t, language } = useI18n();
  const pushToast = useAppStore((s) => s.pushToast);
  const storeRequestIdentityThen = useAppStore((s) => s.requestIdentityThen);
  const runWithIdentity = onRequireIdentity ?? storeRequestIdentityThen;
  const [joiningKey, setJoiningKey] = useState<string | null>(null);
  const joiningKeyRef = useRef<string | null>(null);

  function join(key: string, action: () => unknown) {
    runWithIdentity(async () => {
      if (joiningKeyRef.current !== null) return;
      joiningKeyRef.current = key;
      setJoiningKey(key);
      try {
        await action();
      } catch (err) {
        if (!(err as { __toasted?: boolean } | null)?.__toasted) {
          pushToast(
            classifyLobbyActionErrorKind(err),
            localizeRuntimeError(err, t('web.lobby.joinRoomFailed'), language),
          );
        }
      } finally {
        joiningKeyRef.current = null;
        setJoiningKey(null);
      }
    });
  }

  const handleJoinEntry = (entry: RoomDirectoryEntry) => {
    if (joiningKeyRef.current !== null) return;
    if (entry.hasPassword) {
      onRequestRoomPassword(entry);
      return;
    }
    join(entry.roomCode, () => useAppStore.getState().commands.joinRoom?.(entry));
  };

  function joinByCode(code: string, password?: string) {
    if (joiningKeyRef.current !== null) return;
    join(CODE_JOIN, () => useAppStore.getState().commands.joinRoomByCode?.(code, password));
  }

  return { joiningKey, handleJoinEntry, joinByCode };
}

export function LobbyRoomBrowserView({
  copiedKey,
  onCopyText,
  onRequestRoomPassword,
  onRequireIdentity,
}: LobbyRoomBrowserViewProps) {
  const handheld = useMobileArena();
  const isEn = useI18n().language === 'en-US';
  const setScreen = useAppStore((s) => s.setScreen);
  const { joiningKey, handleJoinEntry, joinByCode } = useRoomJoin({ onRequireIdentity, onRequestRoomPassword });

  return (
    <div data-handheld-menu={handheld ? 'join' : undefined} className="relative w-full h-full flex flex-col justify-between bg-transparent text-[#F0F4F8] overflow-hidden">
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

      <div data-menu-content className="relative z-10 flex-1 min-h-0 flex flex-col px-6 sm:px-9 pt-10 pb-4 max-w-[1200px] w-full mx-auto">
        <PageBreadcrumbBar
          pageTitle={isEn ? 'Join Match' : '加入比赛'}
          backLabel={isEn ? 'Back' : '返回'}
          showBackButton
          onBack={() => setScreen('menu')}
          backButtonProps={{ 'data-lobby-back-btn': '' }}
          className="mb-4 shrink-0"
          rightSlot={<LobbyIdentityBar copiedKey={copiedKey} onCopyText={onCopyText} />}
        />

        <div
          data-menu-grid
          className={`flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[1.52fr_1fr] gap-4 ${
            handheld
              ? 'overflow-hidden'
              : 'overflow-y-auto lg:overflow-hidden sm-scroll content-start lg:content-stretch pr-0.5 lg:pr-0'
          }`}
        >
          <RoomDirectory joiningKey={joiningKey} onJoin={handleJoinEntry} />
          <DirectJoinCard busy={joiningKey !== null} connecting={joiningKey === CODE_JOIN} onJoin={joinByCode} />
        </div>
      </div>

      <ControlHintStrip context="join-match" />
    </div>
  );
}
