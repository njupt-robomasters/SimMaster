import { useCallback, useEffect, useRef, useState } from 'react';
import type { RoomDirectoryEntry } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { copyTextToClipboard } from '@/ui/common/clipboard';
import { isTextEntryTarget } from '@/ui/common/isTextEntryTarget';
import { JoinPasswordModal } from './lobby/JoinPasswordModal';
import { LobbyRoomBrowserView } from './lobby/LobbyRoomBrowserView';

/**
 * Facade for the Join Match (`加入比赛`) multiplayer lobby screen.
 * Joining any room transitions straight into the 3D Arena as a spectator without
 * stopping on an intermediate waiting room screen.
 */
export function UnifiedMultiplayerLobby() {
  const { t } = useI18n();
  const screen = useAppStore((s) => s.screen);
  const currentRoom = useAppStore((s) => s.currentRoom);
  const setScreen = useAppStore((s) => s.setScreen);
  const pushToast = useAppStore((s) => s.pushToast);
  const requestIdentityThen = useAppStore((s) => s.requestIdentityThen);

  const [passwordTargetRoom, setPasswordTargetRoom] = useState<RoomDirectoryEntry | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.key !== 'Escape' && e.code !== 'Escape') || e.defaultPrevented) return;
      const st = useAppStore.getState();
      const overlays = st.openOverlays;
      if (overlays.settings || overlays.identityModal || overlays.playerSettings || st.desktopHandoffState.status !== 'idle') return;
      if (isTextEntryTarget(e.target)) {
        return;
      }
      if (passwordTargetRoom) {
        if (!document.querySelector('[data-join-password-modal]')) {
          setPasswordTargetRoom(null);
        }
      } else if (screen !== 'room') {
        setScreen('menu');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [passwordTargetRoom, screen, setScreen]);

  const handleCopyText = useCallback(
    (text: string, key: string) => {
      void (async () => {
        try {
          await copyTextToClipboard(text);
          setCopiedKey(key);
          pushToast('success', t('web.common.copied'));
          if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
          copyTimerRef.current = window.setTimeout(() => {
            copyTimerRef.current = null;
            setCopiedKey((cur) => (cur === key ? null : cur));
          }, 1500);
        } catch {
          pushToast('info', text);
        }
      })();
    },
    [pushToast, t],
  );

  // Guard: if any caller ever sets `screen === 'room'` with an active room,
  // enter the 3D Arena directly as a spectator instead of showing an intermediate page.
  useEffect(() => {
    if (screen !== 'room' || !currentRoom) return;
    const st = useAppStore.getState();
    st.setSelectedTeam('spectator');
    st.setSelectedRobotId(0);
    st.setCameraMode(3);
    if (st.commands.startMatch) {
      void st.commands.startMatch();
    } else {
      st.setScreen('arena');
    }
  }, [screen, currentRoom]);

  if (screen === 'room' && currentRoom) {
    return null;
  }

  return (
    <>
      <LobbyRoomBrowserView
        copiedKey={copiedKey}
        onCopyText={handleCopyText}
        onRequestRoomPassword={(entry) => setPasswordTargetRoom(entry)}
        onRequireIdentity={requestIdentityThen}
      />
      <JoinPasswordModal
        room={passwordTargetRoom}
        onClose={() => setPasswordTargetRoom(null)}
        onRequireIdentity={requestIdentityThen}
      />
    </>
  );
}
