import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { RoomDirectoryEntry } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore, type PendingIdentityAction } from '@/store';
import { ChamferPanel, TacticalButton } from '@/ui/common';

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
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <div className="text-lg font-bold text-[#F1F6FC]">{t('web.lobby.roomPassword')}</div>
            <div className="text-xs text-[#9BB0C9] truncate">{room.roomName}</div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex items-center justify-center w-7 h-7 rounded-[3px] text-[#9BB0C9] hover:bg-[#1B2A3E] hover:text-white transition-colors cursor-pointer shrink-0"
            aria-label={t('web.common.close')}
          >
            <X className="w-4 h-4" />
          </button>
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
