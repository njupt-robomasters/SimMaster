import { Check, Copy, Download, Eye, EyeOff, Trash2 } from 'lucide-react';
import { TacticalActionBtn } from '@/ui/arena/arenaTheme';
import { IdentityHeading, MASKED_PEM_PREVIEW } from './IdentityBackup';

interface IdentityBackupPreviewProps {
  surface: 'modal' | 'settings';
  pem: string;
  revealed: boolean;
  copied: boolean;
  onToggle: () => void;
  onCopy: () => void;
  onDownload: () => void;
}

export function IdentityBackupPreview({
  surface, pem, revealed, copied, onToggle, onCopy, onDownload,
}: IdentityBackupPreviewProps) {
  const modal = surface === 'modal';
  const iconSize = modal ? 'w-3 h-3' : 'w-3.5 h-3.5';
  const buttonClass = modal ? 'py-1 px-2.5 text-[11px]' : 'py-1.5 px-3 text-[11.5px]';
  const toggleText = revealed ? '隐藏内容' : '查看内容';
  return (
    <>
      <div className={modal
        ? 'flex items-center justify-between text-[11px] text-[#95ABC6]'
        : 'flex items-center justify-between gap-2'}>
        {modal ? (
          <span className="inline-flex items-center gap-1.5">
            <span>身份备份文件 (.pem)</span>
          </span>
        ) : (
          <IdentityHeading>身份备份文件 (.pem)</IdentityHeading>
        )}
        <button
          type="button"
          onClick={onToggle}
          className={modal
            ? 'inline-flex items-center gap-1 text-[#7CE6FC] hover:text-white cursor-pointer'
            : 'inline-flex items-center gap-1 text-[11.5px] text-[#38C8E8] hover:text-white cursor-pointer'}
          data-system-identity-toggle-pem-btn={!modal || undefined}
        >
          {revealed ? <EyeOff className={iconSize} /> : <Eye className={iconSize} />}
          {modal ? toggleText : <span>{toggleText}</span>}
        </button>
      </div>
      <pre
        data-system-identity-pem-preview={!modal || undefined}
        className={modal
          ? 'w-full px-2.5 py-2 rounded-[2px] bg-[#0C1422] border border-[#24364C] text-[11px] leading-snug font-mono text-[#F4C461] whitespace-pre-wrap break-all max-h-28 overflow-y-auto m-0'
          : 'w-full px-3 py-2 rounded-[2px] bg-[#070C15] border border-[#243850] text-[11px] leading-snug font-mono text-[#F4C461] whitespace-pre-wrap break-all max-h-28 overflow-y-auto m-0'}
      >
        {revealed ? pem : MASKED_PEM_PREVIEW}
      </pre>
      <div className={modal ? 'flex flex-wrap items-center gap-2 pt-0.5' : 'flex flex-wrap items-center gap-2'}>
        <TacticalActionBtn
          variant="ghost"
          className={buttonClass}
          onClick={onCopy}
          data-copy-pem-btn={modal || undefined}
          data-system-identity-copy-pem-btn={!modal || undefined}
        >
          {copied ? <Check className={`${iconSize} text-[#36D97C]`} /> : <Copy className={iconSize} />}
          <span>复制 PEM 私钥</span>
        </TacticalActionBtn>
        <TacticalActionBtn
          variant="primary"
          className={buttonClass}
          onClick={onDownload}
          data-download-pem-btn={modal || undefined}
          data-system-identity-download-pem-btn={!modal || undefined}
        >
          <Download className={iconSize} />
          <span>下载 .pem 备份</span>
        </TacticalActionBtn>
      </div>
    </>
  );
}

interface IdentityDeleteConfirmationProps {
  surface: 'modal' | 'settings';
  uid: string;
  busy: boolean;
  deleting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function IdentityDeleteConfirmation({
  surface, uid, busy, deleting, onCancel, onConfirm,
}: IdentityDeleteConfirmationProps) {
  const modal = surface === 'modal';
  return (
    <div
      className="p-3 rounded-[3px] bg-[#E63946]/15 border border-[#E63946]/55 space-y-2"
      data-confirm-delete-identity={modal || undefined}
      data-system-identity-confirm-delete={!modal || undefined}
    >
      <div className="text-xs text-[#FFB3BA] leading-relaxed">
        {modal
          ? <>确定从本机永久删除身份私钥（UID {uid}）？若未备份 `.pem` 文件将无法恢复该身份。</>
          : <>确认从本机永久删除身份私钥（UID {uid}）？未备份 .pem 文件将无法找回原 UID。</>}
      </div>
      <div className="flex justify-end gap-2">
        <TacticalActionBtn variant="ghost" className="py-1 px-2.5 text-[11px]" disabled={busy} onClick={onCancel}>
          取消
        </TacticalActionBtn>
        <TacticalActionBtn
          variant="danger"
          className="py-1 px-2.5 text-[11px]"
          disabled={busy}
          onClick={onConfirm}
          data-confirm-delete-identity-btn={modal || undefined}
          data-system-identity-confirm-delete-btn={!modal || undefined}
        >
          <Trash2 className="w-3 h-3" />
          <span>{deleting ? '删除中…' : '确认永久删除'}</span>
        </TacticalActionBtn>
      </div>
    </div>
  );
}
