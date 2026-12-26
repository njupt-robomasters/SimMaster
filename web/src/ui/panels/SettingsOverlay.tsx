import React, { useEffect } from 'react';
import type { HostMigrationSnapshot, RoomDirectoryEntry, RoomMemberView } from '@/contracts';
import type { AppScreen } from '@/contracts/SessionPersistenceTypes';
import { useAppStore } from '@/store';
import type { SettingsOverlayMode } from '@/store/types';
import { ArenaEscConfirmModal } from '@/ui/settings/ArenaEscConfirmModal';
import { SystemPreferencesPage } from '@/ui/settings/SystemPreferencesPage';

export type NativeSettingsTab = 'system';

export interface SettingsOverlayProps {
  isOpen?: boolean;
  onClose?: () => void;
  isHost?: boolean;
  screen?: AppScreen;
  mode?: SettingsOverlayMode;
  defaultExpanded?: boolean;
  defaultTab?: NativeSettingsTab | 'graphics' | 'audio';
  onOpenPlayerSettings?: () => void;
}

const SYSTEM_PAGE_POPOVER_SEL =
  '[data-system-preferences-page] [data-quick-graphics-popover], [data-system-preferences-page] [data-quick-sim-popover], [data-system-preferences-page] [data-quick-audio-popover]';

export function deriveIsMultiplayerHost(params: {
  currentRoom: RoomDirectoryEntry | null;
  roomMembers: readonly RoomMemberView[];
  hostMigration: HostMigrationSnapshot | null;
  localPublicPlayerId: string | null | undefined;
}): boolean {
  if (!params.currentRoom) return false;
  const selfId = params.localPublicPlayerId?.trim();
  if (!selfId) return false;
  if (params.hostMigration?.actingHostPublicId && params.hostMigration.authorityEpoch > 0) {
    return params.hostMigration.actingHostPublicId === selfId;
  }
  const selfMember = params.roomMembers.find((m) => m.publicPlayerId === selfId);
  return Boolean(selfMember?.isActingHost || selfMember?.isOwner);
}

/**
 * Clean Settings / ESC Facade:
 * - `'esc-confirm'` (default on ESC in Arena) -> lean centered `ArenaEscConfirmModal`
 * - `'system-preferences'` (Main Menu `系统设置`) -> standalone `SystemPreferencesPage`
 */
export function SettingsOverlay({
  isOpen: controlledOpen,
  onClose: controlledClose,
  isHost: hostOverride,
  screen: screenOverride,
  mode: modeOverride,
}: SettingsOverlayProps) {
  const storeOpen = useAppStore((s) => s.openOverlays.settings);
  const storeMode = useAppStore((s) => s.settingsOverlayMode);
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
  const resolvedMode: SettingsOverlayMode =
    modeOverride ??
    (screenOverride !== undefined
      ? screenOverride === 'arena'
        ? 'esc-confirm'
        : 'system-preferences'
      : screen === 'arena'
        ? storeMode
        : 'system-preferences');
  const handleClose = () => (controlledClose ? controlledClose() : closeOverlay('settings'));

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.key !== 'Escape' && e.code !== 'Escape') || e.repeat || identityModalOpen) return;
      if (
        resolvedMode === 'system-preferences' &&
        typeof document !== 'undefined' &&
        document.querySelector(SYSTEM_PAGE_POPOVER_SEL)
      ) {
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      if (controlledClose) controlledClose();
      else closeOverlay('settings');
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, identityModalOpen, resolvedMode, controlledClose, closeOverlay]);

  if (!isOpen) return null;

  if (resolvedMode === 'esc-confirm') {
    const localPlayerId = identity?.publicPlayerId;
    const resolvedIsHost =
      hostOverride ??
      deriveIsMultiplayerHost({ currentRoom, roomMembers, hostMigration, localPublicPlayerId: localPlayerId });
    const hasOtherMembers =
      roomMembers.length > 0
        ? roomMembers.some((member) => !localPlayerId || member.publicPlayerId !== localPlayerId)
        : (currentRoom?.memberCount ?? 1) > 1;
    return (
      <ArenaEscConfirmModal
        isHost={resolvedIsHost}
        hasOtherMembers={hostOverride !== undefined ? true : hasOtherMembers}
        onCancel={handleClose}
        onConfirm={() => {
          handleClose();
          if (commands.leaveToMenu) void commands.leaveToMenu();
          else setScreen('menu');
        }}
      />
    );
  }

  return (
    <div className="fixed inset-0 z-50">
      <SystemPreferencesPage onClose={handleClose} />
    </div>
  );
}
