import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileKey2,
  Fingerprint,
  KeyRound,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import { getPlatformSystemUsername } from '@/app/PlatformShellAdapter';
import { IDENTITY_CODE_PREFIX } from '@/contracts';
import {
  exportIdentityPem,
  identityService,
  isPkcs8Pem,
  PEM_PRIVATE_KEY_FOOTER,
  PEM_PRIVATE_KEY_HEADER,
} from '@/identity';
import { useAppStore } from '@/store';
import { ArenaChamferFrame, SM_THEME, TacticalActionBtn } from '@/ui/arena/arenaTheme';

const CARD_SURFACE = 'rgba(11, 18, 31, 0.86)';
const CARD_BORDER = '#334964';

const MASKED_PEM_PREVIEW = [
  PEM_PRIVATE_KEY_HEADER,
  '••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••',
  PEM_PRIVATE_KEY_FOOTER,
].join('\n');

function downloadPemBackup(pemText: string, publicPlayerId: string): void {
  const safeUid = publicPlayerId.replace(/[^0-9A-Za-z_-]/g, '') || 'key';
  const blob = new Blob([`${pemText.trim()}\n`], {
    type: 'application/x-pem-file;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `simmaster-identity-${safeUid}.pem`;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function readPemTextFile(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsText(file);
  });
}

export interface SystemIdentityTabProps {
  onCopyText: (text: string, toastMsg: string) => void;
}

/**
 * Tab 2 (`选手身份`): Inline display-name editing, 12-digit grouped numeric UID,
 * Ed25519 PKCS#8 `.pem` backup/copy/download/restore, and lazy identity creation.
 */
export function SystemIdentityTab({ onCopyText }: SystemIdentityTabProps) {
  const identity = useAppStore((s) => s.identity);
  const setIdentity = useAppStore((s) => s.setIdentity);
  const localEngineConnected = useAppStore((s) => s.capabilities.localEngineConnected);
  const desktopSystemUsername = useAppStore((s) => s.desktopSystemUsername);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);

  const platformUsername = getPlatformSystemUsername(
    localEngineConnected ? desktopSystemUsername : null,
  );

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [nicknameDraft, setNicknameDraft] = useState(() => identity?.displayName ?? '');
  const [createNameDraft, setCreateNameDraft] = useState(() => platformUsername ?? '');
  const [importText, setImportText] = useState('');
  const [importNameDraft, setImportNameDraft] = useState('');
  const [loadedFileName, setLoadedFileName] = useState<string | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [revealPem, setRevealPem] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [copiedField, setCopiedField] = useState<'uid' | 'pem' | null>(null);
  const [busyAction, setBusyAction] = useState<'rename' | 'create' | 'import' | 'delete' | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (identity) {
      setNicknameDraft(identity.displayName);
      setConfirmDelete(false);
    } else {
      setCreateNameDraft((prev) => prev || platformUsername || '');
    }
  }, [identity, platformUsername]);

  const currentPem = identity ? (exportIdentityPem(identity) ?? identity.identityCode) : '';

  const copyField = (text: string, field: 'uid' | 'pem', toastMsg: string) => {
    onCopyText(text, toastMsg);
    setCopiedField(field);
    window.setTimeout(() => setCopiedField((cur) => (cur === field ? null : cur)), 1500);
  };

  const handleSaveNickname = async () => {
    if (!identity) return;
    const nextName = nicknameDraft.trim().slice(0, 32);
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
        setIdentity(updated ?? { ...identity, displayName: nextName });
      }
      const latest = useAppStore.getState().identity;
      if (latest && latest.displayName !== nextName) {
        const updated = identityService.updateDisplayName(nextName);
        setIdentity(updated ?? { ...latest, displayName: nextName });
      }
      pushToast('success', `已更新昵称：${nextName}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateIdentity = async () => {
    const cleanName =
      createNameDraft.trim().slice(0, 32) || `Pilot-${Math.floor(1000 + Math.random() * 9000)}`;
    setBusyAction('create');
    setError(null);
    try {
      const record = commands.createIdentity
        ? await commands.createIdentity(cleanName)
        : await identityService.createIdentity(cleanName);
      if (useAppStore.getState().identity?.publicPlayerId !== record.publicPlayerId) {
        setIdentity(record);
      }
      setRevealPem(true);
      pushToast('success', `已创建身份：${record.displayName}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleFileLoad = async (file: File | null | undefined) => {
    if (!file) return;
    setError(null);
    try {
      const text = (await readPemTextFile(file)).trim();
      if (!text) {
        setError('所选文件内容为空，请选择有效的 .pem 密钥文件');
        return;
      }
      setImportText(text);
      setLoadedFileName(file.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleImportPem = async () => {
    const clean = importText.replace(/^\uFEFF/, '').trim();
    if (!isPkcs8Pem(clean) && !clean.startsWith(IDENTITY_CODE_PREFIX)) {
      setError('格式无效：请提供标准 PKCS#8 .pem 私钥文件或身份码');
      return;
    }
    setBusyAction('import');
    setError(null);
    try {
      const overrideName = importNameDraft.trim() || undefined;
      const record = commands.importIdentity
        ? await commands.importIdentity(clean, overrideName)
        : await identityService.importIdentityPem(clean, overrideName);
      if (useAppStore.getState().identity?.publicPlayerId !== record.publicPlayerId) {
        setIdentity(record);
      }
      setImportText('');
      setImportNameDraft('');
      setLoadedFileName(null);
      setConfirmDelete(false);
      pushToast('success', `已恢复身份：${record.displayName}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownloadPem = () => {
    if (!identity || !currentPem) return;
    try {
      downloadPemBackup(currentPem, identity.publicPlayerId);
      pushToast('success', `已下载私钥备份：simmaster-identity-${identity.publicPlayerId}.pem`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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
      setCreateNameDraft(platformUsername ?? '');
      pushToast('info', '已从本机删除身份私钥');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const restoreCard = (
    <ArenaChamferFrame
      cutSize={10}
      accentEdge="left"
      accentColor="#38C8E8"
      surfaceColor={CARD_SURFACE}
      borderColor={CARD_BORDER}
      className="p-4 space-y-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Upload className="w-4 h-4 text-[#38C8E8]" />
          <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">
            {identity ? '从身份备份 (.pem) 恢复 / 切换' : '导入身份备份 (.pem)'}
          </h2>
        </div>
        <span className="px-1.5 py-0.5 rounded-[2px] bg-[#142336] border border-[#2B415C] text-[10px] font-mono text-[#89A5C4]">
          PKCS#8
        </span>
      </div>

      <div
        onDragOver={(e) => {
          e.preventDefault();
          setIsDraggingFile(true);
        }}
        onDragLeave={() => setIsDraggingFile(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDraggingFile(false);
          void handleFileLoad(e.dataTransfer?.files?.[0]);
        }}
        className={`flex items-center justify-between gap-3 px-3 py-2 rounded-[3px] border border-dashed transition-colors ${
          isDraggingFile
            ? 'bg-[#00B4D8]/15 border-[#00B4D8]'
            : 'bg-[#070C15]/85 border-[#2C425D]'
        }`}
        data-system-pem-dropzone
      >
        <div className="flex items-center gap-2 min-w-0">
          <FileKey2 className="w-4 h-4 shrink-0 text-[#7CE6FC]" />
          <span className="text-[11.5px] text-[#C2D4E8] truncate">
            {loadedFileName ? `已载入：${loadedFileName}` : '拖拽或选择 .pem 私钥文件'}
          </span>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept=".pem,.key,.txt,application/x-pem-file,text/plain"
          className="hidden"
          onChange={(e) => {
            void handleFileLoad(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <TacticalActionBtn
          variant="ghost"
          className="py-1 px-2.5 text-[11px] shrink-0"
          onClick={() => fileInputRef.current?.click()}
        >
          <Upload className="w-3 h-3" />
          <span>选择 .pem 文件</span>
        </TacticalActionBtn>
      </div>

      <div className="space-y-1">
        <label className="text-[11.5px] text-[#95ABC6]">
          身份备份文本
          <span className="ml-1.5 text-[10px] font-mono text-[#6E88A6]">PKCS#8 PEM</span>
        </label>
        <textarea
          rows={3}
          data-system-identity-import-text
          value={importText}
          onChange={(e) => setImportText(e.target.value)}
          placeholder={`${PEM_PRIVATE_KEY_HEADER}\n...\n${PEM_PRIVATE_KEY_FOOTER}`}
          className="w-full px-2.5 py-2 rounded-[2px] bg-[#070C15] border border-[#2D425C] text-[11px] font-mono text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          maxLength={32}
          data-system-identity-import-name
          value={importNameDraft}
          onChange={(e) => setImportNameDraft(e.target.value)}
          placeholder="显示昵称（可选，留空沿用默认）"
          className="flex-1 min-w-[160px] h-[30px] px-2.5 rounded-[2px] bg-[#070C15] border border-[#2D425C] text-[12px] text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
        />
        <TacticalActionBtn
          variant="primary"
          className="py-1.5 px-3 text-[11.5px]"
          disabled={busyAction !== null || !importText.trim()}
          onClick={() => void handleImportPem()}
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
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Fingerprint className="w-4 h-4 text-[#00B4D8]" />
                  <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">选手身份与备份</h2>
                </div>
                <span className="px-2 py-0.5 rounded-[2px] bg-[#00B4D8]/16 border border-[#00B4D8]/45 text-[10px] font-mono text-[#7CE6FC]">
                  {identity.algorithm}
                </span>
              </div>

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
                    placeholder="输入联机显示昵称"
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
                      copyField(identity.publicPlayerId, 'uid', '已复制公开选手 UID')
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
                  Ed25519 私钥仅保存在本机隔离存储中，清空缓存时不会删除。更换设备前请先下载
                  <code className="mx-1 text-[#FFD89C]">.pem</code>备份。
                </span>
              </div>

              {/* 2-Step Permanent Delete */}
              {confirmDelete ? (
                <div
                  className="p-3 rounded-[3px] bg-[#E63946]/15 border border-[#E63946]/55 space-y-2"
                  data-system-identity-confirm-delete
                >
                  <div className="text-xs text-[#FFB3BA] leading-relaxed">
                    确认从本机永久删除身份私钥（UID {identity.publicPlayerId}）？未备份 .pem
                    文件将无法找回原 UID。
                  </div>
                  <div className="flex justify-end gap-2">
                    <TacticalActionBtn
                      variant="ghost"
                      className="py-1 px-2.5 text-[11px]"
                      disabled={busyAction !== null}
                      onClick={() => setConfirmDelete(false)}
                    >
                      取消
                    </TacticalActionBtn>
                    <TacticalActionBtn
                      variant="danger"
                      className="py-1 px-2.5 text-[11px]"
                      disabled={busyAction !== null}
                      onClick={() => void handleConfirmDelete()}
                      data-system-identity-confirm-delete-btn
                    >
                      <Trash2 className="w-3 h-3" />
                      <span>{busyAction === 'delete' ? '删除中…' : '确认永久删除'}</span>
                    </TacticalActionBtn>
                  </div>
                </div>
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
              accentColor={SM_THEME.amber}
              surfaceColor={CARD_SURFACE}
              borderColor={CARD_BORDER}
              className="p-4 space-y-3"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <KeyRound className="w-4 h-4 text-[#F4C461]" />
                  <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">
                    身份备份文件 (.pem)
                  </h2>
                  <span className="px-1.5 py-0.5 rounded-[2px] bg-[#142336] border border-[#2B415C] text-[10px] font-mono text-[#89A5C4]">
                    Ed25519 · PKCS#8
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setRevealPem((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11.5px] text-[#38C8E8] hover:text-white cursor-pointer"
                  data-system-identity-toggle-pem-btn
                >
                  {revealPem ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  <span>{revealPem ? '隐藏内容' : '查看内容'}</span>
                </button>
              </div>

              <pre
                data-system-identity-pem-preview
                className="w-full px-3 py-2 rounded-[2px] bg-[#070C15] border border-[#243850] text-[11px] leading-snug font-mono text-[#F4C461] whitespace-pre-wrap break-all max-h-28 overflow-y-auto m-0"
              >
                {revealPem ? currentPem : MASKED_PEM_PREVIEW}
              </pre>

              <div className="flex flex-wrap items-center gap-2">
                <TacticalActionBtn
                  variant="ghost"
                  className="py-1.5 px-3 text-[11.5px]"
                  onClick={() => copyField(currentPem, 'pem', '已复制 PKCS#8 PEM 私钥')}
                  data-system-identity-copy-pem-btn
                >
                  {copiedField === 'pem' ? (
                    <Check className="w-3.5 h-3.5 text-[#36D97C]" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  <span>复制 PEM 私钥</span>
                </TacticalActionBtn>
                <TacticalActionBtn
                  variant="primary"
                  className="py-1.5 px-3 text-[11.5px]"
                  onClick={handleDownloadPem}
                  data-system-identity-download-pem-btn
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>下载 .pem 备份</span>
                </TacticalActionBtn>
              </div>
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
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-[#00B4D8]" />
                <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">选手身份与备份</h2>
              </div>
              <span className="px-2 py-0.5 rounded-[2px] bg-[#142336] border border-[#334964] text-[10px] font-mono text-[#9BB0C9]">
                Ed25519 · PKCS#8
              </span>
            </div>

            <p className="text-xs text-[#95ABC6] leading-relaxed">
              单机训练无需身份密钥；首次联机时将生成本机身份，也可在此提前生成 Ed25519 私钥与 12 位专属 UID。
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
                placeholder="输入联机显示昵称（如 RM-Infantry03）"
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
