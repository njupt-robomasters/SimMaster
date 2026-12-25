import React, { useCallback, useEffect, useState } from 'react';
import type { RoomDirectoryEntry } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { CreateRoomModal, JoinPasswordModal } from './lobby/CreateRoomModal';
import { JoinedRoomRosterView } from './lobby/JoinedRoomRosterView';
import { LobbyRoomBrowserView } from './lobby/LobbyRoomBrowserView';
import { NetworkConfigDrawer } from './lobby/NetworkConfigDrawer';

/**
 * Facade for the multiplayer lobby & joined room roster screens.
 * Coordinates Escape-key dismissal, clipboard copy notifications, and shared
 * modals/drawers while delegating view rendering to focused subcomponents.
 */
export function UnifiedMultiplayerLobby() {
  const { t } = useI18n();
  const screen = useAppStore((s) => s.screen);
  const currentRoom = useAppStore((s) => s.currentRoom);
  const setScreen = useAppStore((s) => s.setScreen);
  const pushToast = useAppStore((s) => s.pushToast);
  const requestIdentityThen = useAppStore((s) => s.requestIdentityThen);

  const [showCreateDialog, setShowCreateDialog] = useState(false);
  const [showNetworkDrawer, setShowNetworkDrawer] = useState(false);
  const [passwordTargetRoom, setPasswordTargetRoom] = useState<RoomDirectoryEntry | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' && e.code !== 'Escape') return;
      const overlays = useAppStore.getState().openOverlays;
      if (overlays.settings || overlays.identityModal || overlays.playerSettings) return;
      if (e.target instanceof HTMLElement && ['INPUT', 'TEXTAREA'].includes(e.target.tagName)) {
        return;
      }
      if (passwordTargetRoom) {
        setPasswordTargetRoom(null);
      } else if (showCreateDialog) {
        setShowCreateDialog(false);
      } else if (showNetworkDrawer) {
        setShowNetworkDrawer(false);
      } else if (screen !== 'room') {
        setScreen('menu');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [passwordTargetRoom, showCreateDialog, showNetworkDrawer, screen, setScreen]);

  const handleCopyText = useCallback(
    (text: string, key: string) => {
      void (async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopiedKey(key);
          pushToast('success', t('web.common.copied'));
          window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
        } catch {
          pushToast('info', text);
        }
      })();
    },
    [pushToast, t],
  );

  if (screen === 'room' && currentRoom) {
    return (
      <>
        <JoinedRoomRosterView
          room={currentRoom}
          copiedKey={copiedKey}
          onCopyText={handleCopyText}
          onOpenNetworkDrawer={() => setShowNetworkDrawer(true)}
        />
        <NetworkConfigDrawer
          open={showNetworkDrawer}
          onClose={() => setShowNetworkDrawer(false)}
        />
      </>
    );
  }

  return (
    <>
      <LobbyRoomBrowserView
        copiedKey={copiedKey}
        onCopyText={handleCopyText}
        onOpenNetworkDrawer={() => setShowNetworkDrawer(true)}
        onOpenCreateRoom={() => setShowCreateDialog(true)}
        onRequestRoomPassword={(entry) => setPasswordTargetRoom(entry)}
        onRequireIdentity={requestIdentityThen}
      />
      <JoinPasswordModal
        room={passwordTargetRoom}
        onClose={() => setPasswordTargetRoom(null)}
        onRequireIdentity={requestIdentityThen}
      />
      <CreateRoomModal
        open={showCreateDialog}
        onClose={() => setShowCreateDialog(false)}
        onRequireIdentity={requestIdentityThen}
      />
      <NetworkConfigDrawer
        open={showNetworkDrawer}
        onClose={() => setShowNetworkDrawer(false)}
      />
    </>
  );
}
