import React, { useEffect, useState } from 'react';
import { Plus, X } from 'lucide-react';
import {
  DEFAULT_LOBBY_RULES,
  type ArenaId,
  type LobbyRules,
  type RoomDirectoryEntry,
  type VenueId,
} from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore, type PendingIdentityAction } from '@/store';
import { ChamferPanel, TacticalButton, TacticalToggleRow } from '@/ui/common';

export interface CreateRoomModalProps {
  open: boolean;
  onClose: () => void;
  onRequireIdentity?: (action: PendingIdentityAction) => void;
}

export function CreateRoomModal({ open, onClose, onRequireIdentity }: CreateRoomModalProps) {
  const { t } = useI18n();
  const arenaCatalog = useAppStore((s) => s.arenaCatalog);
  const venueCatalog = useAppStore((s) => s.venueCatalog);
  const storeRequestIdentityThen = useAppStore((s) => s.requestIdentityThen);
  const runWithIdentity = onRequireIdentity ?? storeRequestIdentityThen;

  const [newRoomName, setNewRoomName] = useState('');
  const [newArenaId, setNewArenaId] = useState<ArenaId>('rmuc2027_7v7');
  const [newVenueId, setNewVenueId] = useState<VenueId>('default_studio');
  const [newPassword, setNewPassword] = useState('');
  const [newRules, setNewRules] = useState<LobbyRules>({ ...DEFAULT_LOBBY_RULES });

  if (!open) return null;

  const handleCreateRoom = () => {
    const trimmedName = newRoomName.trim();
    const targetArenaId = newArenaId;
    const targetVenueId = newVenueId;
    const targetPassword = newPassword.trim() || undefined;
    const targetRules: LobbyRules = { ...newRules };

    runWithIdentity(async (readyIdentity) => {
      try {
        await useAppStore.getState().commands.createRoom?.({
          roomName: trimmedName || `${readyIdentity.displayName || 'Host'}'s Room`,
          arenaId: targetArenaId,
          venueId: targetVenueId,
          password: targetPassword,
          rules: targetRules,
        });
        onClose();
      } catch (err) {
        useAppStore.getState().pushToast('error', err instanceof Error ? err.message : String(err));
      }
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#050912]/72 backdrop-blur-sm">
      <ChamferPanel
        accent="amber"
        accentEdge="top"
        showBrackets
        cutSize={12}
        surfaceColor="rgba(13, 21, 36, 0.96)"
        borderColor="#4E6F96"
        className="w-full max-w-lg"
        header={
          <>
            <Plus className="w-4 h-4 text-[#F4A261]" />
            <span>{t('web.lobby.createRoom')}</span>
          </>
        }
        headerRight={
          <button
            type="button"
            onClick={onClose}
            className="text-[#9BB0C9] hover:text-white cursor-pointer"
            aria-label={t('web.common.close')}
          >
            <X className="w-4 h-4" />
          </button>
        }
        bodyClassName="p-5 space-y-4 max-h-[82vh] overflow-y-auto sm-scroll"
      >
        <div className="space-y-1">
          <label className="text-xs text-[#9BB0C9]">{t('web.lobby.roomName')}</label>
          <input
            type="text"
            data-create-room-name-input
            value={newRoomName}
            onChange={(e) => setNewRoomName(e.target.value)}
            placeholder={t('web.lobby.roomNamePlaceholder')}
            className="sm-input w-full"
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="space-y-1">
            <label className="text-xs text-[#9BB0C9]">{t('web.solo.arena')}</label>
            <select
              value={newArenaId}
              onChange={(e) => setNewArenaId(e.target.value as ArenaId)}
              className="sm-select w-full"
            >
              {arenaCatalog.map((a) => (
                <option key={a.id} value={a.id}>
                  {t(a.labelKey)} ({a.format})
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-xs text-[#9BB0C9]">{t('web.solo.venue')}</label>
            <select
              value={newVenueId}
              onChange={(e) => setNewVenueId(e.target.value as VenueId)}
              className="sm-select w-full"
            >
              {venueCatalog.map((v) => (
                <option key={v.id} value={v.id}>
                  {t(v.labelKey)}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="space-y-1">
          <label className="text-xs text-[#9BB0C9]">{t('web.lobby.passwordOptional')}</label>
          <input
            type="password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            className="sm-input w-full"
          />
        </div>

        <div className="rounded-[4px] bg-[#101824]/80 border border-[#283C54] px-3 py-1.5">
          <TacticalToggleRow
            title={t('web.room.ruleAllowDirect')}
            checked={newRules.allowDirectControl}
            onChange={(v) => setNewRules((p) => ({ ...p, allowDirectControl: v }))}
          />
          <TacticalToggleRow
            title={t('web.room.ruleFollowHostParams')}
            checked={newRules.followHostRobotParams}
            onChange={(v) => setNewRules((p) => ({ ...p, followHostRobotParams: v }))}
          />
          <TacticalToggleRow
            title={t('web.room.ruleManualSentry')}
            checked={newRules.allowManualSentryControl}
            onChange={(v) => setNewRules((p) => ({ ...p, allowManualSentryControl: v }))}
          />
          <TacticalToggleRow
            title={t('web.room.ruleRobotUpright')}
            checked={newRules.allowRobotUpright}
            onChange={(v) => setNewRules((p) => ({ ...p, allowRobotUpright: v }))}
          />
          <TacticalToggleRow
            title={t('web.room.ruleOverheadHp')}
            checked={newRules.allowOverheadHealthBars}
            onChange={(v) => setNewRules((p) => ({ ...p, allowOverheadHealthBars: v }))}
          />
          <TacticalToggleRow
            title={t('web.room.ruleExtraCameras')}
            checked={newRules.allowExtraCameras}
            onChange={(v) => setNewRules((p) => ({ ...p, allowExtraCameras: v }))}
            showBottomDivider={false}
          />
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <TacticalButton variant="ghost" size="sm" onClick={onClose}>
            {t('web.common.cancel')}
          </TacticalButton>
          <TacticalButton
            variant="amber"
            size="sm"
            data-create-room-submit-btn
            onClick={handleCreateRoom}
          >
            {t('web.lobby.createAndEnter')}
          </TacticalButton>
        </div>
      </ChamferPanel>
    </div>
  );
}

export interface JoinPasswordModalProps {
  room: RoomDirectoryEntry | null;
  onClose: () => void;
  onRequireIdentity?: (action: PendingIdentityAction) => void;
}

export function JoinPasswordModal({ room, onClose, onRequireIdentity }: JoinPasswordModalProps) {
  const { t } = useI18n();
  const storeRequestIdentityThen = useAppStore((s) => s.requestIdentityThen);
  const runWithIdentity = onRequireIdentity ?? storeRequestIdentityThen;
  const [passwordDraft, setPasswordDraft] = useState('');

  useEffect(() => {
    setPasswordDraft('');
  }, [room]);

  if (!room) return null;

  const handleConfirm = () => {
    const targetRoom = room;
    const pwd = passwordDraft;
    runWithIdentity(async () => {
      try {
        await useAppStore.getState().commands.joinRoom?.(targetRoom, pwd);
        setPasswordDraft('');
        onClose();
      } catch (err) {
        useAppStore.getState().pushToast('error', err instanceof Error ? err.message : String(err));
      }
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#050912]/72 backdrop-blur-sm">
      <ChamferPanel
        accent="cyan"
        accentEdge="top"
        showBrackets
        cutSize={12}
        surfaceColor="rgba(13, 23, 38, 0.98)"
        borderColor="#466383"
        className="w-full max-w-[420px]"
        bodyClassName="p-6 space-y-4"
      >
        <div className="space-y-1">
          <div className="text-lg font-bold text-[#F1F6FC]">{t('web.lobby.roomPassword')}</div>
          <div className="text-xs text-[#9BB0C9]">{room.roomName}</div>
        </div>
        <input
          type="password"
          data-join-password-input
          value={passwordDraft}
          onChange={(e) => setPasswordDraft(e.target.value)}
          placeholder={t('web.lobby.roomPassword')}
          className="sm-input w-full"
        />
        <div className="flex justify-end gap-2 pt-1">
          <TacticalButton variant="ghost" size="sm" onClick={onClose}>
            {t('web.common.cancel')}
          </TacticalButton>
          <TacticalButton
            variant="primary"
            size="sm"
            data-join-password-submit-btn
            onClick={handleConfirm}
          >
            {t('web.lobby.joinRoom')}
          </TacticalButton>
        </div>
      </ChamferPanel>
    </div>
  );
}
