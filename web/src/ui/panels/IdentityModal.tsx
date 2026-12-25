import React, { useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileKey2,
  KeyRound,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { IDENTITY_CODE_PREFIX, type PlayerIdentityRecord } from '@/contracts';
import {
  exportIdentityPem,
  identityService,
  isPkcs8Pem,
  PEM_PRIVATE_KEY_FOOTER,
  PEM_PRIVATE_KEY_HEADER,
} from '@/identity';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import {
  ArenaChamferFrame,
  NativeSegmentedSelector,
  SM_THEME,
  TacticalActionBtn,
} from '@/ui/arena';

type IdentityTab = 'create' | 'import' | 'profile';

const MASKED_PEM_PREVIEW = [
  PEM_PRIVATE_KEY_HEADER,
  '••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••',
  PEM_PRIVATE_KEY_FOOTER,
].join('\n');

function downloadPemFile(pemText: string, publicPlayerId: string): void {
  const safeUid = publicPlayerId.replace(/[^0-9A-Za-z_-]/g, '') || 'key';
  const fileName = `simmaster-identity-${safeUid}.pem`;
  const blob = new Blob([`${pemText.trim()}\n`], {
    type: 'application/x-pem-file;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function readTextFile(file: File): Promise<string> {
  if (typeof file.text === 'function') {
    return file.text();
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsText(file);
  });
}

/**
 * Identity Modal aligned 1:1 with native `TacticalTheme.axaml` & TR+BL `ChamferFrame`.
 * Uses standard PKCS#8 PEM private keys (`.pem` export/import + legacy `SMID-1` import migration)
 * and 12-digit grouped numeric UID (`XXXX-XXXX-XXXX`).
 */
export interface IdentityModalProps {
  isOpen?: boolean;
  onClose?: () => void;
  /** Optional initial tab override (useful for SSR/unit tests). */
  defaultTab?: IdentityTab;
  /** Optional identity override (useful for SSR/unit tests). */
  identityOverride?: PlayerIdentityRecord | null;
}

export function IdentityModal({
  isOpen: controlledOpen,
  onClose: controlledClose,
  defaultTab,
  identityOverride,
}: IdentityModalProps) {
  const { t } = useI18n();
  const storeOpen = useAppStore((s) => s.openOverlays.identityModal);
  const isOpen = controlledOpen ?? storeOpen;
  const storeIdentity = useAppStore((s) => s.identity);
  const identity = identityOverride !== undefined ? identityOverride : storeIdentity;
  const pendingMultiplayerEntry = useAppStore((s) => s.pendingMultiplayerEntry);
  const setIdentity = useAppStore((s) => s.setIdentity);
  const closeOverlayStore = useAppStore((s) => s.closeOverlay);
  const closeOverlay = (id: 'identityModal') =>
    controlledClose ? controlledClose() : closeOverlayStore(id);
  const pushToast = useAppStore((s) => s.pushToast);
  const commands = useAppStore((s) => s.commands);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [tab, setTab] = useState<IdentityTab>(() => defaultTab ?? (identity ? 'profile' : 'create'));
  const [displayName, setDisplayName] = useState(() => identity?.displayName ?? '');
  const [importText, setImportText] = useState('');
  const [importName, setImportName] = useState('');
  const [loadedFileName, setLoadedFileName] = useState<string | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [revealPem, setRevealPem] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<'id' | 'pem' | null>(null);

  if (!isOpen) return null;

  const currentPem = identity ? (exportIdentityPem(identity) ?? identity.identityCode) : '';

  const copyText = async (text: string, field: 'id' | 'pem') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      pushToast('success', field === 'pem' ? '已复制 PKCS#8 PEM 私钥' : t('web.common.copied'));
      window.setTimeout(() => setCopiedField(null), 1600);
    } catch {
      pushToast('info', text);
    }
  };

  const handleDownloadPem = () => {
    if (!identity || !currentPem) return;
    try {
      downloadPemFile(currentPem, identity.publicPlayerId);
      pushToast('success', `已下载私钥备份：simmaster-identity-${identity.publicPlayerId}.pem`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreate = async () => {
    const cleanName = displayName.trim() || `Pilot-${Math.floor(1000 + Math.random() * 9000)}`;
    setBusy(true);
    setError(null);
    setConfirmDelete(false);
    try {
      const record = commands.createIdentity
        ? await commands.createIdentity(cleanName)
        : await identityService.createIdentity(cleanName);
      setIdentity(record);
      setRevealPem(true);
      setTab('profile');
      pushToast('success', t('web.identity.createdToast', record.displayName));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleFileLoad = async (file: File | null | undefined) => {
    if (!file) return;
    setError(null);
    try {
      const text = (await readTextFile(file)).trim();
      if (!text) {
        setError('所选文件内容为空，请选择有效的 .pem 私钥文件');
        return;
      }
      setImportText(text);
      setLoadedFileName(file.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleImport = async () => {
    const clean = importText.replace(/^\uFEFF/, '').trim();
    if (!isPkcs8Pem(clean) && !clean.startsWith(IDENTITY_CODE_PREFIX)) {
      setError('格式无效：请粘贴有效的 PEM 私钥或拖入 .pem 备份文件');
      return;
    }
    setBusy(true);
    setError(null);
    setConfirmDelete(false);
    try {
      const record = commands.importIdentity
        ? await commands.importIdentity(clean, importName.trim() || undefined)
        : await identityService.importIdentityPem(clean, importName.trim() || undefined);
      setIdentity(record);
      setImportText('');
      setLoadedFileName(null);
      setTab('profile');
      pushToast('success', t('web.identity.importedToast', record.displayName));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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
      setRevealPem(false);
      setTab('create');
      pushToast('info', '已从本机删除身份私钥');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const activeTab: IdentityTab = tab === 'profile' && !identity ? 'create' : tab;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#070B12]/80 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      data-identity-modal
    >
      <ArenaChamferFrame
        cutSize={14}
        accentEdge="top"
        accentColor={SM_THEME.blue}
        showBrackets
        surfaceColor={SM_THEME.surfacePopover}
        borderColor={SM_THEME.borderBright}
        className="w-full max-w-[548px] overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-5 py-3 border-b border-[#253852] bg-[#0B121F]/90">
          <div className="flex items-center gap-2 font-bold text-[13.5px] text-[#F1F6FC]">
            <KeyRound className="w-4 h-4 text-[#00B4D8]" />
            <span>选手身份与私钥 (PKCS#8 PEM)</span>
          </div>
          <button
            type="button"
            onClick={() => closeOverlay('identityModal')}
            className="text-[#95ABC6] hover:text-white cursor-pointer"
            aria-label={t('web.common.close')}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4">
          <p className="text-xs text-[#95ABC6] leading-relaxed">{t('web.identity.subtitle')}</p>

          <NativeSegmentedSelector<IdentityTab>
            height={30}
            value={activeTab}
            options={[
              ...(identity ? [{ value: 'profile' as const, label: t('web.identity.tabProfile') }] : []),
              { value: 'create', label: t('web.identity.tabCreate') },
              { value: 'import', label: '导入私钥 (.pem)' },
            ]}
            onChange={(next) => {
              setTab(next);
              setError(null);
              setConfirmDelete(false);
            }}
          />

          {error && (
            <div className="px-3 py-2 rounded-[3px] bg-[#E63946]/15 border border-[#E63946]/50 text-xs text-[#FF9BA4]">
              {error}
            </div>
          )}

          {activeTab === 'create' && (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-[#C2D4E8]">
                  {t('web.identity.displayName')}
                </label>
                <input
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder={t('web.identity.displayNamePlaceholder')}
                  className="w-full px-3 py-2 rounded-[2px] bg-[#090F18] border border-[#2D425C] text-sm text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
                />
              </div>

              <div className="flex justify-end gap-2">
                <TacticalActionBtn variant="ghost" onClick={() => closeOverlay('identityModal')}>
                  {t('web.common.cancel')}
                </TacticalActionBtn>
                <TacticalActionBtn
                  variant="primary"
                  disabled={busy}
                  onClick={() => void handleCreate()}
                >
                  <ShieldCheck className="w-4 h-4" />
                  <span>{busy ? '生成中…' : '生成身份密钥 (.pem)'}</span>
                </TacticalActionBtn>
              </div>
            </div>
          )}

          {activeTab === 'import' && (
            <div className="space-y-3.5">
              {/* Drag & drop / browse .pem file */}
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
                className={`flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-[3px] border border-dashed transition-colors ${
                  isDraggingFile
                    ? 'bg-[#00B4D8]/15 border-[#00B4D8]'
                    : 'bg-[#090F18]/90 border-[#2D425C]'
                }`}
                data-pem-dropzone
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <FileKey2 className="w-4 h-4 shrink-0 text-[#7CE6FC]" />
                  <div className="text-xs text-[#C2D4E8] truncate">
                    {loadedFileName ? `已载入：${loadedFileName}` : '拖入 .pem 私钥文件，或点击右侧选择文件'}
                  </div>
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

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-[#C2D4E8]">
                  PEM 私钥文本
                </label>
                <textarea
                  rows={4}
                  value={importText}
                  onChange={(e) => setImportText(e.target.value)}
                  placeholder={`${PEM_PRIVATE_KEY_HEADER}\n...\n${PEM_PRIVATE_KEY_FOOTER}\n粘贴 PEM 私钥或拖入 .pem 备份文件`}
                  className="w-full px-3 py-2 rounded-[2px] bg-[#090F18] border border-[#2D425C] text-xs font-mono text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-[#C2D4E8]">
                  {t('web.identity.displayName')}（可选）
                </label>
                <input
                  type="text"
                  value={importName}
                  onChange={(e) => setImportName(e.target.value)}
                  placeholder={t('web.identity.displayNamePlaceholder')}
                  className="w-full px-3 py-2 rounded-[2px] bg-[#090F18] border border-[#2D425C] text-sm text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
                />
              </div>

              <div className="flex justify-end gap-2">
                <TacticalActionBtn variant="ghost" onClick={() => closeOverlay('identityModal')}>
                  {t('web.common.cancel')}
                </TacticalActionBtn>
                <TacticalActionBtn
                  variant="primary"
                  disabled={busy}
                  onClick={() => void handleImport()}
                >
                  {busy ? '导入中…' : t('web.identity.importBtn')}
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
                    <span>{identity.displayName}</span>
                  </div>
                  <span className="px-2 py-0.5 rounded-[2px] bg-[#00B4D8]/15 border border-[#00B4D8]/40 text-[10px] font-mono text-[#7CE6FC]">
                    {identity.algorithm}
                  </span>
                </div>

                {/* 12-Digit Grouped UID */}
                <div className="space-y-1">
                  <div className="text-[11px] text-[#95ABC6]">公开选手 UID（12 位）</div>
                  <div className="flex items-center gap-2">
                    <code className="flex-1 px-2.5 py-1.5 rounded-[2px] bg-[#0C1422] border border-[#24364C] text-xs font-mono tracking-wider text-[#36D97C] truncate">
                      {identity.publicPlayerId}
                    </code>
                    <TacticalActionBtn
                      variant="ghost"
                      className="py-1 px-2.5 text-[11px]"
                      onClick={() => void copyText(identity.publicPlayerId, 'id')}
                    >
                      {copiedField === 'id' ? <Check className="w-3 h-3 text-[#36D97C]" /> : <Copy className="w-3 h-3" />}
                      <span>{t('web.common.copy')}</span>
                    </TacticalActionBtn>
                  </div>
                </div>

                {/* Standard PKCS#8 PEM Private Key */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] text-[#95ABC6]">
                    <span>私钥备份 (PKCS#8 PEM)</span>
                    <button
                      type="button"
                      onClick={() => setRevealPem((v) => !v)}
                      className="inline-flex items-center gap-1 text-[#7CE6FC] hover:text-white cursor-pointer"
                    >
                      {revealPem ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                      {revealPem ? '隐藏私钥' : '显示私钥'}
                    </button>
                  </div>
                  <pre className="w-full px-2.5 py-2 rounded-[2px] bg-[#0C1422] border border-[#24364C] text-[11px] leading-snug font-mono text-[#F4C461] whitespace-pre-wrap break-all max-h-28 overflow-y-auto m-0">
                    {revealPem ? currentPem : MASKED_PEM_PREVIEW}
                  </pre>
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <TacticalActionBtn
                      variant="ghost"
                      className="py-1 px-2.5 text-[11px]"
                      onClick={() => void copyText(currentPem, 'pem')}
                      data-copy-pem-btn
                    >
                      {copiedField === 'pem' ? <Check className="w-3 h-3 text-[#36D97C]" /> : <Copy className="w-3 h-3" />}
                      <span>复制 PEM 私钥</span>
                    </TacticalActionBtn>
                    <TacticalActionBtn
                      variant="primary"
                      className="py-1 px-2.5 text-[11px]"
                      onClick={handleDownloadPem}
                      data-download-pem-btn
                    >
                      <Download className="w-3 h-3" />
                      <span>下载 .pem 备份</span>
                    </TacticalActionBtn>
                  </div>
                </div>
              </div>

              {/* Concise Prominent Private-Key Warning */}
              <div
                className="flex items-start gap-2 text-[11.5px] text-[#FFE0B5] bg-[#F4A261]/15 border border-[#F4A261]/50 rounded-[3px] px-3 py-2"
                role="alert"
              >
                <ShieldAlert className="w-4 h-4 shrink-0 text-[#F4A261] mt-0.5" />
                <span>
                  该文件/文本为您的<strong>私钥</strong>，请妥善保管切勿公开分享。
                </span>
              </div>

              {/* Two-step Confirmed Local Identity Deletion */}
              {confirmDelete ? (
                <div
                  className="p-3 rounded-[3px] bg-[#E63946]/15 border border-[#E63946]/55 space-y-2"
                  data-confirm-delete-identity
                >
                  <div className="text-xs text-[#FFB3BA] leading-relaxed">
                    确定从本机永久删除身份私钥（UID {identity.publicPlayerId}）？若未备份 `.pem` 文件将无法恢复该身份。
                  </div>
                  <div className="flex justify-end gap-2">
                    <TacticalActionBtn
                      variant="ghost"
                      className="py-1 px-2.5 text-[11px]"
                      disabled={busy}
                      onClick={() => setConfirmDelete(false)}
                    >
                      取消
                    </TacticalActionBtn>
                    <TacticalActionBtn
                      variant="danger"
                      className="py-1 px-2.5 text-[11px]"
                      disabled={busy}
                      onClick={() => void handleConfirmDeleteIdentity()}
                      data-confirm-delete-identity-btn
                    >
                      <Trash2 className="w-3 h-3" />
                      <span>{busy ? '删除中…' : '确认永久删除'}</span>
                    </TacticalActionBtn>
                  </div>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-2 pt-1">
                  <TacticalActionBtn
                    variant="danger"
                    className="py-1.5 px-3 text-[11.5px]"
                    onClick={() => setConfirmDelete(true)}
                    data-delete-identity-btn
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>删除本机身份</span>
                  </TacticalActionBtn>

                  <TacticalActionBtn variant="primary" onClick={() => closeOverlay('identityModal')}>
                    {pendingMultiplayerEntry ? t('web.identity.continueToLobby') : t('web.common.close')}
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
