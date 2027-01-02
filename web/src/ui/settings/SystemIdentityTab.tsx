import { useEffect, useState } from 'react';
import { PlayerNameUidPopover } from '@/ui/common/PlayerNameUidPopover';
import { ShieldCheck, Trash2, Upload } from 'lucide-react';
import { localizeRuntimeError, useI18n } from '@/i18n';
import { identityService } from '@/identity';
import { useAppStore } from '@/store';
import { ArenaChamferFrame, SM_THEME, TacticalActionBtn } from '@/ui/arena/arenaTheme';
import { IdentityHeading, useIdentityImport } from '@/ui/common/IdentityBackup';
import { IdentityBackupActions, IdentityDeleteConfirmation } from '@/ui/common/IdentityBackupControls';
import { IdentityBackupInput } from '@/ui/common/IdentityBackupInput';
import {
  createIdentityFromName,
  downloadIdentityBackup,
  restoreIdentityFromBackup,
  useIdentityPlatformUsername,
} from '@/ui/common/identityActions';

const CARD_SURFACE = 'rgba(11, 18, 31, 0.86)';
const CARD_BORDER = '#334964';

export interface SystemIdentityTabProps {
  onCopyText: (text: string, toastMsg: string) => Promise<boolean>;
}

/**
 * Tab 2 (`选手身份`): Inline display-name editing, nickname UID popover,
 * Ed25519 PKCS#8 `.pem` backup/copy/download/restore, and lazy identity creation.
 */
export function SystemIdentityTab({ onCopyText }: SystemIdentityTabProps) {
  const { t, language } = useI18n();
  const identity = useAppStore((s) => s.identity);
  const setIdentity = useAppStore((s) => s.setIdentity);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);

  const platformUsername = useIdentityPlatformUsername();

  const [nicknameDraft, setNicknameDraft] = useState(() => identity?.displayName ?? '');
  const [createNameDraft, setCreateNameDraft] = useState(() => platformUsername ?? '');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busyAction, setBusyAction] = useState<'rename' | 'create' | 'import' | 'delete' | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const draft = useIdentityImport(setError);
  const { importText, setImportText } = draft;

  useEffect(() => {
    if (identity) {
      setNicknameDraft(identity.displayName);
      setConfirmDelete(false);
    } else {
      setCreateNameDraft((prev) => prev || platformUsername || '');
    }
  }, [identity, platformUsername]);

  const currentPem = identity?.identityCode ?? '';

  function showError(err: unknown) {
    setError(localizeRuntimeError(err, t('web.common.operationFailed'), language));
  }

  const handleSaveNickname = async () => {
    if (!identity) return;
    const nextName = nicknameDraft.trim();
    if (!nextName) {
      setError(t('web.identity.errorEmptyName'));
      return;
    }
    setBusyAction('rename');
    setError(null);
    try {
      if (commands.renameIdentity) {
        await commands.renameIdentity(nextName);
      } else {
        const updated = identityService.updateDisplayName(nextName);
        if (!updated) throw new Error(t('web.identity.errorNotFound'));
        setIdentity(updated);
      }
      pushToast('success', t('web.identity.nicknameUpdated', nextName));
    } catch (err) {
      showError(err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateIdentity = async () => {
    setBusyAction('create');
    setError(null);
    try {
      const record = await createIdentityFromName(commands, createNameDraft);
      setIdentity(record);
    } catch (err) {
      showError(err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleImport = async () => {
    setBusyAction('import');
    setError(null);
    try {
      const record = await restoreIdentityFromBackup(commands, importText, '');
      setIdentity(record);
      setImportText('');
      setConfirmDelete(false);
      pushToast('success', t('web.identity.restored', record.displayName));
    } catch (err) {
      showError(err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownloadPem = () => {
    try {
      downloadIdentityBackup(identity, pushToast);
    } catch (err) {
      showError(err);
    }
  };

  const handleConfirmDelete = async () => {
    setBusyAction('delete');
    setError(null);
    try {
      await identityService.clearIdentityAsync();
      setIdentity(null);
      setConfirmDelete(false);
      setImportText('');
      setCreateNameDraft(platformUsername ?? '');
      pushToast('info', t('web.identity.deletedLocalKey'));
    } catch (err) {
      showError(err);
    } finally {
      setBusyAction(null);
    }
  };

  const restoreCard = (
    <ArenaChamferFrame
      cutSize={10}
      accentEdge="left"
      accentColor={SM_THEME.blue}
      surfaceColor={CARD_SURFACE}
      borderColor={CARD_BORDER}
      className="p-4 space-y-3"
    >
      <IdentityHeading icon={Upload}>
        {t(identity ? 'web.identity.restoreOrSwitchHeading' : 'web.identity.importBackupHeading')}
      </IdentityHeading>

      <IdentityBackupInput surface="settings" draft={draft} />

      <div className="flex flex-wrap items-center gap-2">
        <TacticalActionBtn
          variant="primary"
          className="py-1.5 px-3 text-[11.5px]"
          disabled={busyAction !== null || !importText.trim()}
          onClick={() => void handleImport()}
          data-system-identity-import-btn
        >
          {t(busyAction === 'import' ? 'web.identity.restoring' : 'web.identity.restoreBtn')}
        </TacticalActionBtn>
      </div>
    </ArenaChamferFrame>
  );

  return (
    <div
      className="flex-1 min-h-0 flex flex-col gap-3 overflow-y-auto sm-scroll pr-1"
      data-system-tab-panel="identity"
    >
      {error && (
        <div
          className="px-3 py-2 rounded-[3px] bg-[#E63946]/15 border border-[#E63946]/50 text-xs text-[#FF9BA4] shrink-0"
          role="alert"
        >
          {error}
        </div>
      )}

      {identity ? (
        <div className="grid grid-cols-1 lg:grid-cols-[0.95fr_1.05fr] gap-4">
          <div className="space-y-4">
            <ArenaChamferFrame
              cutSize={10}
              accentEdge="left"
              accentColor={SM_THEME.blue}
              surfaceColor={CARD_SURFACE}
              borderColor={CARD_BORDER}
              className="p-4 space-y-3.5"
            >
              <IdentityHeading>{t('web.identity.heading')}</IdentityHeading>
              {identity.algorithm !== 'Ed25519' && (
                <p role="status" className="text-xs text-[#FFE0B5]">
                  {t('web.identity.ed25519Required')}
                </p>
              )}

              {/* Editable Display Name */}
              <div className="space-y-1.5">
                <label
                  htmlFor="system-identity-nickname"
                  className="text-[11.5px] font-semibold text-[#B4C6DA]"
                >
                  {t('web.identity.myNickname')}
                </label>
                <div className="flex items-center gap-2">
                  <PlayerNameUidPopover embedded uid={identity.publicPlayerId} className="flex min-w-0 flex-1">
                    <input
                      id="system-identity-nickname"
                      type="text"
                      maxLength={32}
                      data-system-identity-nickname-input
                      value={nicknameDraft}
                      onChange={(e) => setNicknameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && busyAction === null) {
                          e.preventDefault();
                          void handleSaveNickname();
                        }
                      }}
                      placeholder={t('web.identity.displayNamePlaceholder')}
                      className="min-w-0 flex-1 h-[32px] px-2.5 rounded-[2px] bg-[#070C15] border border-[#2D425C] text-[12.5px] text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
                    />
                  </PlayerNameUidPopover>
                  <TacticalActionBtn
                    variant="primary"
                    className="h-[32px] py-0 px-3 text-[11.5px] leading-none shrink-0"
                    disabled={busyAction !== null || !nicknameDraft.trim()}
                    onClick={() => void handleSaveNickname()}
                    data-system-identity-nickname-save-btn
                  >
                    {t(busyAction === 'rename' ? 'web.common.saving' : 'web.common.save')}
                  </TacticalActionBtn>
                </div>
              </div>

              <IdentityBackupActions surface="settings" onDownload={handleDownloadPem}
                onCopy={() => void onCopyText(currentPem, t('web.identity.copiedPem'))} />
              {confirmDelete ? (
                <IdentityDeleteConfirmation
                  surface="settings"
                  name={identity.displayName}
                  busy={busyAction !== null}
                  deleting={busyAction === 'delete'}
                  onCancel={() => setConfirmDelete(false)}
                  onConfirm={() => void handleConfirmDelete()}
                />
              ) : (
                <div className="pt-1 flex justify-end">
                  <TacticalActionBtn
                    variant="danger"
                    className="py-1.5 px-3 text-[11px]"
                    onClick={() => setConfirmDelete(true)}
                    data-system-identity-delete-btn
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>{t('web.identity.deleteLocalBtn')}</span>
                  </TacticalActionBtn>
                </div>
              )}
            </ArenaChamferFrame>
          </div>

          {restoreCard}
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Lazy Identity Onboarding / Create Card */}
          <ArenaChamferFrame
            cutSize={10}
            accentEdge="left"
            accentColor={SM_THEME.blue}
            surfaceColor={CARD_SURFACE}
            borderColor={CARD_BORDER}
            className="p-4 space-y-3.5"
            data-system-identity-lazy-create
          >
            <IdentityHeading>{t('web.identity.heading')}</IdentityHeading>

            <p className="text-xs text-[#95ABC6] leading-relaxed">
              {t('web.identity.lazyCreateDesc')}
            </p>

            <div className="space-y-1.5">
              <label
                htmlFor="system-identity-create-name"
                className="text-[11.5px] font-semibold text-[#B4C6DA]"
              >
                {t('web.identity.myNickname')}
              </label>
              <input
                id="system-identity-create-name"
                type="text"
                maxLength={32}
                data-system-identity-create-name-input
                value={createNameDraft}
                onChange={(e) => setCreateNameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && busyAction === null) {
                    e.preventDefault();
                    void handleCreateIdentity();
                  }
                }}
                placeholder={t('web.identity.displayNamePlaceholder')}
                className="w-full h-[34px] px-3 rounded-[2px] bg-[#070C15] border border-[#2D425C] text-[12.5px] text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
              />
            </div>

            <div className="pt-1 flex justify-end">
              <TacticalActionBtn
                variant="primary"
                className="py-1.5 px-3.5 text-[12px]"
                disabled={busyAction !== null}
                onClick={() => void handleCreateIdentity()}
                data-system-identity-create-btn
              >
                <ShieldCheck className="w-4 h-4" />
                <span>{t(busyAction === 'create' ? 'web.identity.generating' : 'web.identity.generateBtn')}</span>
              </TacticalActionBtn>
            </div>
          </ArenaChamferFrame>

          {/* Restore Existing .pem Card */}
          {restoreCard}
        </div>
      )}
    </div>
  );
}
