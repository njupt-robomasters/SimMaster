import { useEffect, useState } from 'react';
import { Check, Copy, ShieldAlert, ShieldCheck, Trash2, Upload } from 'lucide-react';
import { useI18n } from '@/i18n';
import { identityService } from '@/identity';
import { useAppStore } from '@/store';
import { ArenaChamferFrame, SM_THEME, TacticalActionBtn } from '@/ui/arena/arenaTheme';
import { IdentityHeading, useIdentityImport } from '@/ui/common/IdentityBackup';
import { IdentityBackupPreview, IdentityDeleteConfirmation } from '@/ui/common/IdentityBackupControls';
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
 * Tab 2 (`选手身份`): Inline display-name editing, 12-digit grouped numeric UID,
 * Ed25519 PKCS#8 `.pem` backup/copy/download/restore, and lazy identity creation.
 */
export function SystemIdentityTab({ onCopyText }: SystemIdentityTabProps) {
  const { t } = useI18n();
  const identity = useAppStore((s) => s.identity);
  const setIdentity = useAppStore((s) => s.setIdentity);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);

  const platformUsername = useIdentityPlatformUsername();

  const [nicknameDraft, setNicknameDraft] = useState(() => identity?.displayName ?? '');
  const [createNameDraft, setCreateNameDraft] = useState(() => platformUsername ?? '');
  const [revealPem, setRevealPem] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [copiedField, setCopiedField] = useState<'uid' | 'pem' | null>(null);
  const [busyAction, setBusyAction] = useState<'rename' | 'create' | 'import' | 'delete' | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const draft = useIdentityImport(setError);
  const { importText, setImportText, importName, setImportName } = draft;

  useEffect(() => {
    if (identity) {
      setNicknameDraft(identity.displayName);
      setConfirmDelete(false);
    } else {
      setCreateNameDraft((prev) => prev || platformUsername || '');
    }
  }, [identity, platformUsername]);

  const currentPem = identity?.identityCode ?? '';

  const copyField = async (text: string, field: 'uid' | 'pem', toastMsg: string) => {
    if (!await onCopyText(text, toastMsg)) return;
    setCopiedField(field);
    window.setTimeout(() => setCopiedField((cur) => (cur === field ? null : cur)), 1500);
  };

  function showError(err: unknown) {
    setError(err instanceof Error ? err.message : String(err));
  }

  const handleSaveNickname = async () => {
    if (!identity) return;
    const nextName = nicknameDraft.trim();
    if (!nextName) {
      setError('昵称不能为空');
      return;
    }
    setBusyAction('rename');
    setError(null);
    try {
      if (commands.renameIdentity) {
        await commands.renameIdentity(nextName);
      } else {
        const updated = identityService.updateDisplayName(nextName);
        if (!updated) throw new Error('未找到本机身份');
        setIdentity(updated);
      }
      pushToast('success', `已更新昵称：${nextName}`);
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
      setRevealPem(false);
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
      const record = await restoreIdentityFromBackup(commands, importText, importName);
      setIdentity(record);
      setImportText('');
      setRevealPem(false);
      setConfirmDelete(false);
      pushToast('success', `已恢复身份：${record.displayName}`);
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
      setRevealPem(false);
      setImportText('');
      setCreateNameDraft(platformUsername ?? '');
      pushToast('info', '已从本机删除身份私钥');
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
        {identity ? '从身份备份 (.pem) 恢复 / 切换' : '导入身份备份 (.pem)'}
      </IdentityHeading>

      <IdentityBackupInput surface="settings" draft={draft} />

      <div className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          maxLength={32}
          data-system-identity-import-name
          value={importName}
          onChange={(e) => setImportName(e.target.value)}
          placeholder={t('web.identity.displayNamePlaceholder')}
          className="flex-1 min-w-[160px] h-[30px] px-2.5 rounded-[2px] bg-[#070C15] border border-[#2D425C] text-[12px] text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
        />
        <TacticalActionBtn
          variant="primary"
          className="py-1.5 px-3 text-[11.5px]"
          disabled={busyAction !== null || !importText.trim()}
          onClick={() => void handleImport()}
          data-system-identity-import-btn
        >
          {busyAction === 'import' ? '恢复中…' : '导入并恢复身份'}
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
          {/* Left column: Nickname + 12-digit UID + Security & Delete */}
          <div className="space-y-4">
            <ArenaChamferFrame
              cutSize={10}
              accentEdge="left"
              accentColor={SM_THEME.blue}
              surfaceColor={CARD_SURFACE}
              borderColor={CARD_BORDER}
              className="p-4 space-y-3.5"
            >
              <IdentityHeading>选手身份与备份</IdentityHeading>
              {identity.algorithm !== 'Ed25519' && (
                <p role="status" className="text-xs text-[#FFE0B5]">
                  联机需使用 Ed25519 身份，请先备份当前身份再切换。
                </p>
              )}

              {/* Editable Display Name */}
              <div className="space-y-1.5">
                <label
                  htmlFor="system-identity-nickname"
                  className="text-[11.5px] font-semibold text-[#B4C6DA]"
                >
                  我的昵称
                </label>
                <div className="flex items-center gap-2">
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
                    className="flex-1 h-[32px] px-2.5 rounded-[2px] bg-[#070C15] border border-[#2D425C] text-[12.5px] text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
                  />
                  <TacticalActionBtn
                    variant="primary"
                    className="h-[32px] py-0 px-3 text-[11.5px] leading-none shrink-0"
                    disabled={busyAction !== null || !nicknameDraft.trim()}
                    onClick={() => void handleSaveNickname()}
                    data-system-identity-nickname-save-btn
                  >
                    {busyAction === 'rename' ? '保存中…' : '保存'}
                  </TacticalActionBtn>
                </div>
              </div>

              {/* 12-Digit Grouped Numeric UID */}
              <div className="space-y-1.5">
                <div className="text-[11.5px] font-semibold text-[#B4C6DA]">
                  公开选手 UID（12 位纯数字）
                </div>
                <div className="flex items-center gap-2">
                  <code
                    data-system-identity-uid
                    className="flex-1 inline-flex items-center h-[32px] px-3 rounded-[2px] bg-[#07111E] border border-[#00B4D8]/40 font-mono text-[13px] leading-none font-semibold tracking-[0.12em] text-[#7CE6FC] select-all truncate"
                  >
                    {identity.publicPlayerId}
                  </code>
                  <TacticalActionBtn
                    variant="ghost"
                    className="h-[32px] py-0 px-2.5 text-[11px] leading-none shrink-0"
                    onClick={() =>
                      void copyField(identity.publicPlayerId, 'uid', '已复制公开选手 UID')
                    }
                    data-system-identity-copy-uid-btn
                  >
                    {copiedField === 'uid' ? (
                      <Check className="w-3.5 h-3.5 text-[#36D97C]" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>复制 UID</span>
                  </TacticalActionBtn>
                </div>
              </div>

              <div
                className="flex items-start gap-2 text-[11.5px] text-[#FFE0B5] bg-[#F4A261]/14 border border-[#F4A261]/45 rounded-[3px] px-3 py-2"
                role="alert"
              >
                <ShieldAlert className="w-4 h-4 shrink-0 text-[#F4A261] mt-0.5" />
                <span>
                  {identity.algorithm} 私钥仅保存在本机隔离存储中，清空缓存时不会删除。更换设备前请先下载
                  <code className="mx-1 text-[#FFD89C]">.pem</code>备份。
                </span>
              </div>

              {/* 2-Step Permanent Delete */}
              {confirmDelete ? (
                <IdentityDeleteConfirmation
                  surface="settings"
                  uid={identity.publicPlayerId}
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
                    <span>删除本机身份</span>
                  </TacticalActionBtn>
                </div>
              )}
            </ArenaChamferFrame>
          </div>

          {/* Right column: Ed25519 PKCS#8 PEM Backup + Restore */}
          <div className="space-y-4">
            <ArenaChamferFrame
              cutSize={10}
              accentEdge="left"
              accentColor={SM_THEME.blue}
              surfaceColor={CARD_SURFACE}
              borderColor={CARD_BORDER}
              className="p-4 space-y-3"
            >
              <IdentityBackupPreview
                surface="settings"
                pem={currentPem}
                revealed={revealPem}
                copied={copiedField === 'pem'}
                onToggle={() => setRevealPem((v) => !v)}
                onCopy={() => void copyField(currentPem, 'pem', '已复制 PKCS#8 PEM 私钥')}
                onDownload={handleDownloadPem}
              />
            </ArenaChamferFrame>

            {restoreCard}
          </div>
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
            <IdentityHeading>选手身份与备份</IdentityHeading>

            <p className="text-xs text-[#95ABC6] leading-relaxed">
              首次联机时可创建身份，生成 Ed25519 私钥与 12 位 UID。
            </p>

            <div className="space-y-1.5">
              <label
                htmlFor="system-identity-create-name"
                className="text-[11.5px] font-semibold text-[#B4C6DA]"
              >
                我的昵称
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
                <span>{busyAction === 'create' ? '生成中…' : '生成选手身份 (.pem)'}</span>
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
