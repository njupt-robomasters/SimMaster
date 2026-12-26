import React, { useEffect, useRef, useState } from 'react';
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
import { getPlatformSystemUsername } from '@/app/PlatformShellAdapter';
import { IDENTITY_CODE_PREFIX, type PlayerIdentityRecord } from '@/contracts';
import {
  exportIdentityPem,
  identityService,
  isPkcs8Pem,
  PEM_PRIVATE_KEY_FOOTER,
  PEM_PRIVATE_KEY_HEADER,
} from '@/identity';
import { useI18n } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { useAppStore } from '@/store';
import { ArenaChamferFrame, NativeSegmentedSelector, SM_THEME, TacticalActionBtn } from '@/ui/arena';

type IdentityTab = 'create' | 'import' | 'profile';

const MASKED_PEM_PREVIEW = [
  PEM_PRIVATE_KEY_HEADER,
  '••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••••',
  PEM_PRIVATE_KEY_FOOTER,
].join('\n');

function downloadPemFile(pemText: string, publicPlayerId: string): void {
  const safeUid = publicPlayerId.replace(/[^0-9A-Za-z_-]/g, '') || 'key';
  const blob = new Blob([`${pemText.trim()}\n`], { type: 'application/x-pem-file;charset=utf-8' });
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

async function readTextFile(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsText(file);
  });
}

export interface IdentityModalProps {
  isOpen?: boolean;
  onClose?: () => void;
  defaultTab?: IdentityTab;
  identityOverride?: PlayerIdentityRecord | null;
  onIdentityReady?: (identity: PlayerIdentityRecord) => void | Promise<void>;
}

/**
 * Identity Modal: standard 3-line PKCS#8 PEM private keys (`.pem` export/import),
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
  const isEn = language === 'en-US';
  const storeOpen = useAppStore((s) => s.openOverlays.identityModal);
  const isOpen = controlledOpen ?? storeOpen;
  const storeIdentity = useAppStore((s) => s.identity);
  const identity = identityOverride !== undefined ? identityOverride : storeIdentity;
  const pendingMultiplayerEntry = useAppStore((s) => s.pendingMultiplayerEntry);
  const pendingIdentityAction = useAppStore((s) => s.pendingIdentityAction);
  const localEngineConnected = useAppStore((s) => s.capabilities.localEngineConnected);
  const desktopSystemUsername = useAppStore((s) => s.desktopSystemUsername);
  const setIdentity = useAppStore((s) => s.setIdentity);
  const consumePendingIdentityAction = useAppStore((s) => s.consumePendingIdentityAction);
  const closeOverlayStore = useAppStore((s) => s.closeOverlay);
  const pushToast = useAppStore((s) => s.pushToast);
  const commands = useAppStore((s) => s.commands);

  const platformSystemUsername = getPlatformSystemUsername(
    localEngineConnected ? desktopSystemUsername : null,
  );
  const hasContinuationAction = Boolean(onIdentityReady || pendingIdentityAction);

  const closeOverlay = (id: 'identityModal') =>
    controlledClose ? controlledClose() : closeOverlayStore(id);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const hasUserEditedNameRef = useRef(false);
  const hasUserEditedImportNameRef = useRef(false);
  const prevOpenRef = useRef(isOpen);
  const [tab, setTab] = useState<IdentityTab>(() => defaultTab ?? (identity ? 'profile' : 'create'));
  const [displayName, setDisplayName] = useState(
    () => identity?.displayName ?? platformSystemUsername ?? '',
  );
  const [importText, setImportText] = useState('');
  const [importName, setImportName] = useState(
    () => identity?.displayName ?? platformSystemUsername ?? '',
  );
  const [loadedFileName, setLoadedFileName] = useState<string | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [revealPem, setRevealPem] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<'id' | 'pem' | null>(null);

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = isOpen;

    if (!isOpen) {
      hasUserEditedNameRef.current = false;
      hasUserEditedImportNameRef.current = false;
      return;
    }

    if (!wasOpen) {
      hasUserEditedNameRef.current = false;
      hasUserEditedImportNameRef.current = false;
      const initialName = identity?.displayName ?? platformSystemUsername ?? '';
      setDisplayName(initialName);
      setImportName(initialName);
      setTab(defaultTab ?? (identity ? 'profile' : 'create'));
      setError(null);
      setConfirmDelete(false);
      return;
    }

    if (!identity && platformSystemUsername) {
      if (!hasUserEditedNameRef.current && !displayName) {
        setDisplayName(platformSystemUsername);
      }
      if (!hasUserEditedImportNameRef.current && !importName) {
        setImportName(platformSystemUsername);
      }
    }
  }, [isOpen, identity, platformSystemUsername, displayName, importName, defaultTab]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' && e.code !== 'Escape') return;
      if (busy) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      if (controlledClose) controlledClose();
      else closeOverlayStore('identityModal');
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, busy, controlledClose, closeOverlayStore]);

  if (!isOpen) return null;

  const currentPem = identity ? (exportIdentityPem(identity) ?? identity.identityCode) : '';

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
      closeOverlay('identityModal');
    }

    try {
      if (onIdentityReady) {
        await onIdentityReady(record);
      }
      if (pendingAction) {
        await pendingAction(record);
      }
    } catch (err) {
      pushToast('error', localizeRuntimeError(err));
    }
    return true;
  };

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
      setError(localizeRuntimeError(err));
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
      const resumed = await completeIdentityReady(record);
      if (!resumed) {
        setRevealPem(true);
        setTab('profile');
      }
    } catch (err) {
      setError(localizeRuntimeError(err));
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
        setError('所选文件内容为空，请选择有效的 .pem 密钥文件');
        return;
      }
      setImportText(text);
      setLoadedFileName(file.name);
    } catch (err) {
      setError(localizeRuntimeError(err));
    }
  };

  const handleImport = async () => {
    const clean = importText.replace(/^\uFEFF/, '').trim();
    if (!isPkcs8Pem(clean) && !clean.startsWith(IDENTITY_CODE_PREFIX)) {
      setError(
        isEn
          ? 'Invalid format: provide a .pem private key file or identity code'
          : '格式无效：支持 .pem 密钥文件或身份码导入',
      );
      return;
    }
    const cleanImportName = importName.trim().slice(0, 32);
    if (!cleanImportName) {
      setError(t('web.identity.nicknameRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    setConfirmDelete(false);
    try {
      const record = commands.importIdentity
        ? await commands.importIdentity(clean, cleanImportName)
        : await identityService.importIdentityPem(clean, cleanImportName);
      setImportText('');
      setLoadedFileName(null);
      const resumed = await completeIdentityReady(
        record,
        t('web.identity.importedToast', record.displayName),
      );
      if (!resumed) {
        setTab('profile');
      }
    } catch (err) {
      setError(localizeRuntimeError(err));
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
      hasUserEditedNameRef.current = false;
      hasUserEditedImportNameRef.current = false;
      setDisplayName(platformSystemUsername ?? '');
      setImportName(platformSystemUsername ?? '');
      setTab('create');
      pushToast('info', '已从本机删除身份私钥');
    } catch (err) {
      setError(localizeRuntimeError(err));
    } finally {
      setBusy(false);
    }
  };

  const activeTab: IdentityTab = tab === 'profile' && !identity ? 'create' : tab;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-[#070B12]/80 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      data-identity-modal
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) closeOverlay('identityModal');
      }}
    >
      <ArenaChamferFrame cutSize={14} accentEdge="top" accentColor={SM_THEME.blue} showBrackets surfaceColor={SM_THEME.surfacePopover} borderColor={SM_THEME.borderBright} className="w-full max-w-[548px] overflow-hidden">
        <div className="flex items-center justify-between gap-3 px-5 py-3 border-b border-[#253852] bg-[#0B121F]/90">
          <div className="flex items-center gap-2 font-bold text-[13.5px] text-[#F1F6FC]">
            <KeyRound className="w-4 h-4 text-[#00B4D8]" />
            <span>选手身份与备份</span>
            <span className="px-1.5 py-0.5 rounded-[2px] bg-[#142336] border border-[#2B415C] text-[10px] font-mono font-normal text-[#89A5C4]">
              Ed25519 · PKCS#8
            </span>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => closeOverlay('identityModal')}
            data-identity-modal-close
            className="inline-flex items-center justify-center w-7 h-7 rounded-[3px] text-[#95ABC6] hover:bg-[#1B2A3E] hover:text-white transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
            aria-label={t('web.common.close')}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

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
                  data-identity-display-name-input
                  value={displayName}
                  onChange={(e) => {
                    hasUserEditedNameRef.current = true;
                    setDisplayName(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !busy) {
                      e.preventDefault();
                      void handleCreate();
                    }
                  }}
                  placeholder={t('web.identity.displayNamePlaceholder')}
                  className="w-full px-3 py-2 rounded-[2px] bg-[#090F18] border border-[#2D425C] text-sm text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
                />
              </div>
              <div className="flex justify-end gap-2">
                <TacticalActionBtn variant="ghost" onClick={() => closeOverlay('identityModal')}>{t('web.common.cancel')}</TacticalActionBtn>
                <TacticalActionBtn variant="primary" disabled={busy} onClick={() => void handleCreate()} data-identity-create-btn>
                  <ShieldCheck className="w-4 h-4" />
                  <span>{busy ? '生成中…' : hasContinuationAction ? '确认身份并继续' : '生成选手身份'}</span>
                </TacticalActionBtn>
              </div>
            </div>
          )}

          {activeTab === 'import' && (
            <div className="space-y-3.5">
              <div
                onDragOver={(e) => { e.preventDefault(); setIsDraggingFile(true); }}
                onDragLeave={() => setIsDraggingFile(false)}
                onDrop={(e) => { e.preventDefault(); setIsDraggingFile(false); void handleFileLoad(e.dataTransfer?.files?.[0]); }}
                className={`flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-[3px] border border-dashed transition-colors ${isDraggingFile ? 'bg-[#00B4D8]/15 border-[#00B4D8]' : 'bg-[#090F18]/90 border-[#2D425C]'}`}
                data-pem-dropzone
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <FileKey2 className="w-4 h-4 shrink-0 text-[#7CE6FC]" />
                  <div className="text-xs text-[#C2D4E8] truncate">
                    {loadedFileName ? `已载入：${loadedFileName}` : '支持 .pem 密钥文件或身份码导入'}
                  </div>
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pem,.key,.txt,application/x-pem-file,text/plain"
                  className="hidden"
                  onChange={(e) => { void handleFileLoad(e.target.files?.[0]); e.target.value = ''; }}
                />
                <TacticalActionBtn variant="ghost" className="py-1 px-2.5 text-[11px] shrink-0" onClick={() => fileInputRef.current?.click()}>
                  <Upload className="w-3 h-3" />
                  <span>选择 .pem 文件</span>
                </TacticalActionBtn>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-[#C2D4E8]">
                  身份备份文本
                  <span className="ml-1.5 text-[10px] font-mono font-normal text-[#6E88A6]">PKCS#8 PEM</span>
                </label>
                <textarea
                  rows={4}
                  data-identity-import-text
                  value={importText}
                  onChange={(e) => setImportText(e.target.value)}
                  placeholder={`${PEM_PRIVATE_KEY_HEADER}\n...\n${PEM_PRIVATE_KEY_FOOTER}\n支持 .pem 密钥文件或身份码导入`}
                  className="w-full px-3 py-2 rounded-[2px] bg-[#090F18] border border-[#2D425C] text-xs font-mono text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="identity-import-name-input"
                  className="text-xs font-semibold text-[#C2D4E8]"
                >
                  {t('web.identity.displayName')}
                  <span className="ml-1 text-[#FF6B74]" aria-hidden="true">*</span>
                  <span className="ml-1 text-[10.5px] font-normal text-[#8FA8C4]">
                    {isEn ? '(Required)' : '（必填）'}
                  </span>
                </label>
                <input
                  id="identity-import-name-input"
                  type="text"
                  required
                  maxLength={32}
                  data-identity-import-name-input
                  value={importName}
                  onChange={(e) => {
                    hasUserEditedImportNameRef.current = true;
                    setImportName(e.target.value);
                    if (error) setError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !busy) {
                      e.preventDefault();
                      void handleImport();
                    }
                  }}
                  placeholder={t('web.identity.displayNamePlaceholder')}
                  className="w-full px-3 py-2 rounded-[2px] bg-[#090F18] border border-[#2D425C] text-sm text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
                />
              </div>

              <div className="flex justify-end gap-2">
                <TacticalActionBtn variant="ghost" onClick={() => closeOverlay('identityModal')}>{t('web.common.cancel')}</TacticalActionBtn>
                <TacticalActionBtn variant="primary" disabled={busy} onClick={() => void handleImport()} data-identity-import-btn>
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

                <div className="space-y-1">
                  <div className="text-[11px] text-[#95ABC6]">公开选手 UID（12 位）</div>
                  <div className="flex items-center gap-2">
                    <code
                      data-identity-modal-uid
                      className="flex-1 inline-flex items-center h-[30px] px-2.5 rounded-[2px] bg-[#081322] border border-[#00B4D8]/40 text-xs leading-none font-mono font-semibold tracking-wider text-[#7CE6FC] select-all truncate"
                    >
                      {identity.publicPlayerId}
                    </code>
                    <TacticalActionBtn variant="ghost" className="h-[30px] py-0 px-2.5 text-[11px] leading-none shrink-0" onClick={() => void copyText(identity.publicPlayerId, 'id')}>
                      {copiedField === 'id' ? <Check className="w-3 h-3 text-[#36D97C]" /> : <Copy className="w-3 h-3" />}
                      <span>{t('web.common.copy')}</span>
                    </TacticalActionBtn>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] text-[#95ABC6]">
                    <span className="inline-flex items-center gap-1.5">
                      <span>身份备份文件 (.pem)</span>
                      <span className="text-[10px] font-mono text-[#6E88A6]">PKCS#8</span>
                    </span>
                    <button type="button" onClick={() => setRevealPem((v) => !v)} className="inline-flex items-center gap-1 text-[#7CE6FC] hover:text-white cursor-pointer">
                      {revealPem ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                      {revealPem ? '隐藏内容' : '查看内容'}
                    </button>
                  </div>
                  <pre className="w-full px-2.5 py-2 rounded-[2px] bg-[#0C1422] border border-[#24364C] text-[11px] leading-snug font-mono text-[#F4C461] whitespace-pre-wrap break-all max-h-28 overflow-y-auto m-0">
                    {revealPem ? currentPem : MASKED_PEM_PREVIEW}
                  </pre>
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <TacticalActionBtn variant="ghost" className="py-1 px-2.5 text-[11px]" onClick={() => void copyText(currentPem, 'pem')} data-copy-pem-btn>
                      {copiedField === 'pem' ? <Check className="w-3 h-3 text-[#36D97C]" /> : <Copy className="w-3 h-3" />}
                      <span>复制 PEM 私钥</span>
                    </TacticalActionBtn>
                    <TacticalActionBtn variant="primary" className="py-1 px-2.5 text-[11px]" onClick={handleDownloadPem} data-download-pem-btn>
                      <Download className="w-3 h-3" />
                      <span>下载 .pem 备份</span>
                    </TacticalActionBtn>
                  </div>
                </div>
              </div>

              <div className="flex items-start gap-2 text-[11.5px] text-[#FFE0B5] bg-[#F4A261]/15 border border-[#F4A261]/50 rounded-[3px] px-3 py-2" role="alert">
                <ShieldAlert className="w-4 h-4 shrink-0 text-[#F4A261] mt-0.5" />
                <span>该文件/文本为<strong>本机私钥</strong>，请妥善保管切勿公开分享。</span>
              </div>

              {confirmDelete ? (
                <div className="p-3 rounded-[3px] bg-[#E63946]/15 border border-[#E63946]/55 space-y-2" data-confirm-delete-identity>
                  <div className="text-xs text-[#FFB3BA] leading-relaxed">
                    确定从本机永久删除身份私钥（UID {identity.publicPlayerId}）？若未备份 `.pem` 文件将无法恢复该身份。
                  </div>
                  <div className="flex justify-end gap-2">
                    <TacticalActionBtn variant="ghost" className="py-1 px-2.5 text-[11px]" disabled={busy} onClick={() => setConfirmDelete(false)}>取消</TacticalActionBtn>
                    <TacticalActionBtn variant="danger" className="py-1 px-2.5 text-[11px]" disabled={busy} onClick={() => void handleConfirmDeleteIdentity()} data-confirm-delete-identity-btn>
                      <Trash2 className="w-3 h-3" />
                      <span>{busy ? '删除中…' : '确认永久删除'}</span>
                    </TacticalActionBtn>
                  </div>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-2 pt-1">
                  <TacticalActionBtn variant="danger" className="py-1.5 px-3 text-[11.5px]" onClick={() => setConfirmDelete(true)} data-delete-identity-btn>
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
