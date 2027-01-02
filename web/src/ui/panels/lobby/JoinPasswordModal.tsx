import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { RoomDirectoryEntry } from '@/contracts';
import { useI18n } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { useAppStore, type PendingIdentityAction } from '@/store';
import { ChamferPanel, TacticalButton } from '@/ui/common';
import { classifyLobbyActionErrorKind } from './lobbyBadges';

export interface JoinPasswordModalProps {
  room: RoomDirectoryEntry | null;
  onClose: () => void;
  onRequireIdentity?: (action: PendingIdentityAction) => void;
}

export function JoinPasswordModal({ room, onClose, onRequireIdentity }: JoinPasswordModalProps) {
  const { t, language } = useI18n();
  const storeRequestIdentityThen = useAppStore((s) => s.requestIdentityThen);
  const runWithIdentity = onRequireIdentity ?? storeRequestIdentityThen;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const joiningRef = useRef(false);
  const [passwordDraft, setPasswordDraft] = useState('');
  const [joining, setJoining] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<'warning' | 'error'>('warning');

  useEffect(() => {
    setPasswordDraft('');
    joiningRef.current = false;
    setJoining(false);
    setErrorMsg(null);
    setErrorKind('warning');
    if (room) {
      queueMicrotask(() => inputRef.current?.focus());
    }
  }, [room]);

  useEffect(() => {
    if (!room) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' && e.code !== 'Escape') return;
      if (useAppStore.getState().openOverlays.identityModal) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      if (joining) return;
      onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [room, joining, onClose]);

  if (!room) return null;

  const handleConfirm = () => {
    if (joiningRef.current) return;
    const targetRoom = room;
    const pwd = passwordDraft;
    setErrorMsg(null);
    runWithIdentity(async () => {
      if (joiningRef.current) return;
      joiningRef.current = true;
      setJoining(true);
      try {
        await useAppStore.getState().commands.joinRoom?.(targetRoom, pwd);
        setPasswordDraft('');
        setErrorMsg(null);
        onClose();
      } catch (err) {
        const msg = localizeRuntimeError(err, t('web.lobby.wrongPasswordOrFailed'), language);
        const kind = classifyLobbyActionErrorKind(err);
        setErrorMsg(msg);
        setErrorKind(kind);
        if (!(err as { __toasted?: boolean } | null)?.__toasted) {
          useAppStore.getState().pushToast(kind, msg);
        }
      } finally {
        joiningRef.current = false;
        setJoining(false);
      }
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#050912]/72 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={t('web.lobby.roomPassword')}
      data-join-password-modal
      onClick={(e) => {
        if (e.target === e.currentTarget && !joining) onClose();
      }}
    >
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
            disabled={joining}
            onClick={onClose}
            data-modal-close
            className="inline-flex items-center justify-center w-7 h-7 rounded-[3px] text-[#9BB0C9] hover:bg-[#1B2A3E] hover:text-white transition-colors cursor-pointer shrink-0 disabled:opacity-45 disabled:cursor-not-allowed"
            aria-label={t('web.common.close')}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="space-y-2">
          <input
            ref={inputRef}
            type="password"
            data-join-password-input
            disabled={joining}
            value={passwordDraft}
            onChange={(e) => {
              setPasswordDraft(e.target.value);
              if (errorMsg) setErrorMsg(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !joining) {
                e.preventDefault();
                handleConfirm();
              }
            }}
            placeholder={t('web.lobby.roomPassword')}
            className="sm-input w-full disabled:opacity-55"
          />
          {errorMsg && (
            <div
              role="alert"
              data-join-password-error
              data-error-kind={errorKind}
              className={
                errorKind === 'error'
                  ? 'px-3 py-2 rounded-[3px] bg-[#E63946]/15 border border-[#E63946]/50 text-xs text-[#FF9BA4]'
                  : 'px-3 py-2 rounded-[3px] bg-[#F6C84C]/15 border border-[#F6C84C]/50 text-xs text-[#FDE08D]'
              }
            >
              {errorMsg}
            </div>
          )}
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <TacticalButton variant="ghost" size="sm" disabled={joining} onClick={onClose}>
            {t('web.common.cancel')}
          </TacticalButton>
          <TacticalButton
            variant="primary"
            size="sm"
            loading={joining}
            disabled={joining}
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
