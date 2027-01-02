import { useCallback, useEffect, useRef, useState } from 'react';
import { PlayerNameUidPopover } from '@/ui/common/PlayerNameUidPopover';
import { ShieldAlert, ShieldCheck, Trash2, X } from 'lucide-react';
import type { PlayerIdentityRecord } from '@/contracts';
import { identityService } from '@/identity';
import { useI18n } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { useAppStore } from '@/store';
import { ArenaChamferFrame, NativeSegmentedSelector, SM_THEME, TacticalActionBtn } from '@/ui/arena/arenaTheme';
import { IdentityHeading, useIdentityImport } from '@/ui/common/IdentityBackup';
import { copyTextToClipboard } from '@/ui/common/clipboard';
import { IdentityBackupActions, IdentityDeleteConfirmation } from '@/ui/common/IdentityBackupControls';
import { IdentityBackupInput } from '@/ui/common/IdentityBackupInput';
import {
  createIdentityFromName,
  downloadIdentityBackup,
  restoreIdentityFromBackup,
  useIdentityPlatformUsername,
} from '@/ui/common/identityActions';

type IdentityTab = 'create' | 'import' | 'profile';

export interface IdentityModalProps {
  isOpen?: boolean;
  onClose?: () => void;
  defaultTab?: IdentityTab;
  identityOverride?: PlayerIdentityRecord | null;
  onIdentityReady?: (identity: PlayerIdentityRecord) => void | Promise<void>;
}

/**
 * Identity Modal: headed PKCS#8 PEM private keys (`.pem` export/import),
 * 12-digit grouped numeric UID (`XXXX-XXXX-XXXX`), and 2-step Delete Identity.
 */
export function IdentityModal({
  isOpen: controlledOpen,
  onClose: controlledClose,
  defaultTab,
  identityOverride,
  onIdentityReady,
}: IdentityModalProps) {
  const { t, language } = useI18n();
  const storeOpen = useAppStore((s) => s.openOverlays.identityModal);
  const isOpen = controlledOpen ?? storeOpen;
  const storeIdentity = useAppStore((s) => s.identity);
  const identity = identityOverride !== undefined ? identityOverride : storeIdentity;
  const pendingIdentityAction = useAppStore((s) => s.pendingIdentityAction);
  const setIdentity = useAppStore((s) => s.setIdentity);
  const consumePendingIdentityAction = useAppStore((s) => s.consumePendingIdentityAction);
  const closeOverlayStore = useAppStore((s) => s.closeOverlay);
  const pushToast = useAppStore((s) => s.pushToast);
  const commands = useAppStore((s) => s.commands);

  const platformUsername = useIdentityPlatformUsername();
  const hasContinuationAction = Boolean(onIdentityReady || pendingIdentityAction);

  const closeModal = useCallback(() => {
    if (controlledClose) controlledClose();
    else closeOverlayStore('identityModal');
  }, [controlledClose, closeOverlayStore]);

  const hasUserEditedNameRef = useRef(false);
  const prevOpenRef = useRef(isOpen);
  const [tab, setTab] = useState<IdentityTab>(() => defaultTab ?? (identity ? 'profile' : 'create'));
  const [displayName, setDisplayName] = useState(
    () => identity?.displayName ?? platformUsername ?? '',
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const draft = useIdentityImport(setError);
  const { importText, setImportText, importName, setImportName } = draft;

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = isOpen;

    if (!isOpen) {
      hasUserEditedNameRef.current = false;
      return;
    }

    if (!wasOpen) {
      hasUserEditedNameRef.current = false;
      const initialName = identity?.displayName ?? platformUsername ?? '';
      setDisplayName(initialName);
      setImportText('');
      setTab(defaultTab ?? (identity ? 'profile' : 'create'));
      setError(null);
      setConfirmDelete(false);
      return;
    }

    if (!identity && platformUsername && !hasUserEditedNameRef.current && !displayName) {
      setDisplayName(platformUsername);
    }
  }, [isOpen, identity, platformUsername, displayName, defaultTab]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' && e.code !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      if (busy) return;
      closeModal();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, busy, closeModal]);

  if (!isOpen) return null;

  const currentPem = identity?.identityCode ?? '';

  const completeIdentityReady = async (
    record: PlayerIdentityRecord,
    toastMessage?: string,
  ): Promise<boolean> => {
    setIdentity(record);
    if (toastMessage) {
      pushToast('success', toastMessage);
    }

    const pendingAction = consumePendingIdentityAction();
    if (!onIdentityReady && !pendingAction) {
      return false;
    }

    if (!pendingAction) {
      closeModal();
    }

    try {
      if (onIdentityReady) {
        await onIdentityReady(record);
      }
      if (pendingAction) {
        await pendingAction(record);
      }
    } catch (err) {
      pushToast('error', localizeRuntimeError(err, undefined, language));
    }
    return true;
  };

  const copyText = async (text: string) => {
    try {
      await copyTextToClipboard(text);
      pushToast('success', t('web.identity.copiedPemToast'));
    } catch {
      pushToast('error', t('web.identity.clipboardUnavailable'));
    }
  };

  const handleDownloadPem = () => {
    try {
      downloadIdentityBackup(identity, pushToast);
    } catch (err) {
      setError(localizeRuntimeError(err, undefined, language));
    }
  };

  const isWhitespaceOnlyName = displayName.length > 0 && !displayName.trim();

  const handleCreate = async () => {
    if (busy) return;
    if (isWhitespaceOnlyName) {
      setError(t('web.identity.whitespaceNameError'));
      return;
    }
    setBusy(true);
    setError(null);
    setConfirmDelete(false);
    try {
      const record = await createIdentityFromName(commands, displayName.trim().slice(0, 32));
      const resumed = await completeIdentityReady(record);
      if (!resumed) {
        setTab('profile');
      }
    } catch (err) {
      setError(localizeRuntimeError(err, undefined, language));
    } finally {
      setBusy(false);
    }
  };

  const canImport = !busy && !!importText.trim();
  const handleImport = async () => {
    setBusy(true);
    setError(null);
    setConfirmDelete(false);
    try {
      const record = await restoreIdentityFromBackup(commands, importText, importName.trim().slice(0, 32));
      setImportText('');
      const resumed = await completeIdentityReady(
        record,
        t('web.identity.importedToast', record.displayName),
      );
      if (!resumed) {
        setTab('profile');
      }
    } catch (err) {
      setError(localizeRuntimeError(err, undefined, language));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmDeleteIdentity = async () => {
    setBusy(true);
    setError(null);
    try {
      await identityService.clearIdentityAsync();
      setIdentity(null);
      setConfirmDelete(false);
      hasUserEditedNameRef.current = false;
      setDisplayName(platformUsername ?? '');
      setImportText('');
      setTab('create');
      pushToast('info', t('web.identity.deletedToast'));
    } catch (err) {
      setError(localizeRuntimeError(err, undefined, language));
    } finally {
      setBusy(false);
    }
  };

  const activeTab: IdentityTab = tab === 'profile' && !identity ? 'create' : tab;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-[#070B12]/80 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      data-identity-modal
      data-modal-busy={busy ? 'true' : undefined}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) closeModal();
      }}
    >
      <ArenaChamferFrame cutSize={14} accentEdge="top" accentColor={SM_THEME.blue} showBrackets surfaceColor={SM_THEME.surfacePopover} borderColor={SM_THEME.borderBright} className="w-full max-w-[548px] overflow-hidden">
        <div className="flex items-center justify-between gap-3 px-5 py-3 border-b border-[#253852] bg-[#0B121F]/90">
          <IdentityHeading>{t('web.identity.modalTitle')}</IdentityHeading>
          <button
            type="button"
            disabled={busy}
            onClick={closeModal}
            data-identity-modal-close
            data-modal-close
            className="inline-flex items-center justify-center w-7 h-7 rounded-[3px] text-[#95ABC6] hover:bg-[#1B2A3E] hover:text-white transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
            aria-label={t('web.common.close')}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 max-h-[calc(100dvh-88px)] overflow-y-auto sm-scroll">
          <p className="text-xs text-[#95ABC6] leading-relaxed">{t('web.identity.subtitle')}</p>

          <NativeSegmentedSelector<IdentityTab>
            height={30}
            value={activeTab}
            options={[
              ...(identity ? [{ value: 'profile' as const, label: t('web.identity.tabProfile') }] : []),
              { value: 'create', label: t('web.identity.tabCreate') },
              { value: 'import', label: t('web.identity.tabImportPem') },
            ]}
            onChange={(next) => {
              setTab(next);
              setError(null);
              setConfirmDelete(false);
            }}
          />

          {error && (
            <div
              role="alert"
              data-identity-error
              className="px-3 py-2 rounded-[3px] bg-[#E63946]/15 border border-[#E63946]/50 text-xs text-[#FF9BA4]"
            >
              {error}
            </div>
          )}

          {activeTab === 'create' && (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-[#C2D4E8]">{t('web.identity.displayName')}</label>
                <input
                  type="text"
                  maxLength={32}
                  data-identity-display-name-input
                  value={displayName}
                  onChange={(e) => {
                    hasUserEditedNameRef.current = true;
                    setDisplayName(e.target.value);
                    if (error) setError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !busy && !isWhitespaceOnlyName) {
                      e.preventDefault();
                      void handleCreate();
                    }
                  }}
                  placeholder={t('web.identity.displayNamePlaceholder')}
                  className="w-full px-3 py-2 rounded-[2px] bg-[#090F18] border border-[#2D425C] text-sm text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
                />
              </div>
              <div className="flex justify-end gap-2">
                <TacticalActionBtn variant="ghost" onClick={closeModal}>{t('web.common.cancel')}</TacticalActionBtn>
                <TacticalActionBtn variant="primary" disabled={busy || isWhitespaceOnlyName} onClick={() => void handleCreate()} data-identity-create-btn>
                  <ShieldCheck className="w-4 h-4" />
                  <span>
                    {busy
                      ? t('web.identity.creating')
                      : hasContinuationAction
                        ? t('web.identity.confirmAndContinue')
                        : t('web.identity.createPlayerIdentity')}
                  </span>
                </TacticalActionBtn>
              </div>
            </div>
          )}

          {activeTab === 'import' && (
            <div className="space-y-3.5">
              <IdentityBackupInput surface="modal" draft={draft} />

              <div className="space-y-1.5">
                <label
                  htmlFor="identity-import-name-input"
                  className="text-xs font-semibold text-[#C2D4E8]"
                >
                  {t('web.identity.displayName')}
                </label>
                <input
                  id="identity-import-name-input"
                  type="text"
                  maxLength={32}
                  data-identity-import-name-input
                  value={importName}
                  onChange={(e) => {
                    setImportName(e.target.value);
                    if (error) setError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && canImport) {
                      e.preventDefault();
                      void handleImport();
                    }
                  }}
                  placeholder={t('web.identity.displayNamePlaceholder')}
                  className="w-full px-3 py-2 rounded-[2px] bg-[#090F18] border border-[#2D425C] text-sm text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
                />
              </div>

              <div className="flex justify-end gap-2">
                <TacticalActionBtn variant="ghost" onClick={closeModal}>{t('web.common.cancel')}</TacticalActionBtn>
                <TacticalActionBtn variant="primary" disabled={!canImport} onClick={() => void handleImport()} data-identity-import-btn>
                  {busy ? t('web.identity.importing') : t('web.identity.importBtn')}
                </TacticalActionBtn>
              </div>
            </div>
          )}

          {activeTab === 'profile' && identity && (
            <div className="space-y-3.5">
              <div className="p-3.5 rounded-[4px] bg-[#070C15]/90 border border-[#334964] space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[#F1F6FC]">
                    <ShieldCheck className="w-4 h-4 text-[#2ECC71]" />
                    <PlayerNameUidPopover uid={identity.publicPlayerId} className="truncate">{identity.displayName}</PlayerNameUidPopover>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <IdentityBackupActions
                    surface="modal"
                    onCopy={() => void copyText(currentPem)}
                    onDownload={handleDownloadPem}
                  />
                </div>
              </div>

              <div className="flex items-start gap-2 text-[11.5px] text-[#FFE0B5] bg-[#F4A261]/15 border border-[#F4A261]/50 rounded-[3px] px-3 py-2" role="alert">
                <ShieldAlert className="w-4 h-4 shrink-0 text-[#F4A261] mt-0.5" />
                <span>
                  {t('web.identity.privateKeyWarningPrefix')}
                  <strong>{t('web.identity.privateKeyWarningStrong')}</strong>
                  {t('web.identity.privateKeyWarningSuffix')}
                </span>
              </div>

              {confirmDelete ? (
                <IdentityDeleteConfirmation
                  surface="modal"
                  name={identity.displayName}
                  busy={busy}
                  deleting={busy}
                  onCancel={() => setConfirmDelete(false)}
                  onConfirm={() => void handleConfirmDeleteIdentity()}
                />
              ) : (
                <div className="flex items-center justify-between gap-2 pt-1">
                  <TacticalActionBtn variant="danger" className="py-1.5 px-3 text-[11.5px]" onClick={() => setConfirmDelete(true)} data-delete-identity-btn>
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>{t('web.identity.deleteLocalBtn')}</span>
                  </TacticalActionBtn>
                  <TacticalActionBtn variant="primary" onClick={closeModal}>
                    {t('web.common.close')}
                  </TacticalActionBtn>
                </div>
              )}
            </div>
          )}
        </div>
      </ArenaChamferFrame>
    </div>
  );
}
