import React, { useEffect } from 'react';
import type { HostMigrationSnapshot, RoomDirectoryEntry, RoomMemberView } from '@/contracts';
import type { AppScreen } from '@/contracts/SessionPersistenceTypes';
import { useAppStore } from '@/store';
import { ArenaEscConfirmModal } from '@/ui/settings/ArenaEscConfirmModal';
import { SystemPreferencesPage } from '@/ui/settings/SystemPreferencesPage';

export type NativeSettingsTab = 'system';

export interface SettingsOverlayProps {
  isOpen?: boolean;
  onClose?: () => void;
  isHost?: boolean;
  screen?: AppScreen;
  defaultExpanded?: boolean;
  defaultTab?: NativeSettingsTab | 'graphics' | 'audio';
  onOpenPlayerSettings?: () => void;
}

const POPOVER_SEL =
  '[data-quick-graphics-popover], [data-quick-sim-popover], [data-quick-audio-popover]';

export function deriveIsMultiplayerHost(params: {
  currentRoom: RoomDirectoryEntry | null;
  roomMembers: readonly RoomMemberView[];
  hostMigration: HostMigrationSnapshot | null;
  localPublicPlayerId: string | null | undefined;
}): boolean {
  if (!params.currentRoom) return false;
  const selfId = params.localPublicPlayerId?.trim();
  if (!selfId) return false;
  if (params.hostMigration?.actingHostPublicId) {
    return params.hostMigration.actingHostPublicId === selfId;
  }
  const selfMember = params.roomMembers.find((m) => m.publicPlayerId === selfId);
  return Boolean(selfMember?.isActingHost || selfMember?.isOwner);
}

/**
 * Clean Settings / ESC Facade:
 * - `screen === 'arena'` -> lean centered `ArenaEscConfirmModal`
 * - non-arena -> standalone `SystemPreferencesPage`
 */
export function SettingsOverlay({
  isOpen: controlledOpen,
  onClose: controlledClose,
  isHost: hostOverride,
  screen: screenOverride,
}: SettingsOverlayProps) {
  const storeOpen = useAppStore((s) => s.openOverlays.settings);
  const identityModalOpen = useAppStore((s) => s.openOverlays.identityModal);
  const storeScreen = useAppStore((s) => s.screen);
  const screen = screenOverride ?? storeScreen;
  const currentRoom = useAppStore((s) => s.currentRoom);
  const roomMembers = useAppStore((s) => s.roomMembers);
  const hostMigration = useAppStore((s) => s.hostMigration);
  const identity = useAppStore((s) => s.identity);
  const closeOverlay = useAppStore((s) => s.closeOverlay);
  const commands = useAppStore((s) => s.commands);
  const setScreen = useAppStore((s) => s.setScreen);

  const isOpen = controlledOpen ?? storeOpen;
  const handleClose = () => (controlledClose ? controlledClose() : closeOverlay('settings'));

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.key !== 'Escape' && e.code !== 'Escape') || e.repeat || identityModalOpen) return;
      if (typeof document !== 'undefined' && document.querySelector(POPOVER_SEL)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      if (controlledClose) controlledClose();
      else closeOverlay('settings');
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, identityModalOpen, controlledClose, closeOverlay]);

  if (!isOpen) return null;

  if (screen === 'arena') {
    const resolvedIsHost =
      hostOverride ??
      deriveIsMultiplayerHost({ currentRoom, roomMembers, hostMigration, localPublicPlayerId: identity?.publicPlayerId });
    return (
      <ArenaEscConfirmModal
        isHost={resolvedIsHost}
        onCancel={handleClose}
        onConfirm={() => {
          handleClose();
          if (commands.leaveToMenu) void commands.leaveToMenu();
          else setScreen('menu');
        }}
      />
    );
  }

  return <SystemPreferencesPage onClose={handleClose} />;
}
