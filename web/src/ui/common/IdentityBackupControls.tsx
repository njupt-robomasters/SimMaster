import { Copy, Download, Trash2 } from 'lucide-react';
import { useI18n } from '@/i18n';
import { TacticalActionBtn } from '@/ui/arena/arenaTheme';

interface IdentityBackupActionsProps {
  surface: 'modal' | 'settings';
  onCopy: () => void;
  onDownload: () => void;
}

export function IdentityBackupActions({ surface, onCopy, onDownload }: IdentityBackupActionsProps) {
  const modal = surface === 'modal';
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap gap-2">
      <TacticalActionBtn
        variant="primary" className="py-1.5 px-3 text-xs" onClick={onDownload}
        data-download-pem-btn={modal || undefined}
        data-system-identity-download-pem-btn={!modal || undefined}
      >
        <Download size={14} /> {t('web.identity.downloadKey')}
      </TacticalActionBtn>
      <TacticalActionBtn
        variant="ghost" className="py-1.5 px-3 text-xs" onClick={onCopy}
        data-copy-pem-btn={modal || undefined}
        data-system-identity-copy-pem-btn={!modal || undefined}
      >
        <Copy size={14} /> {t('web.identity.copyKey')}
      </TacticalActionBtn>
    </div>
  );
}

interface IdentityDeleteConfirmationProps {
  surface: 'modal' | 'settings';
  name: string;
  busy: boolean;
  deleting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function IdentityDeleteConfirmation({
  surface, name, busy, deleting, onCancel, onConfirm,
}: IdentityDeleteConfirmationProps) {
  const modal = surface === 'modal';
  const { t } = useI18n();
  return (
    <div
      className="p-3 rounded-[3px] bg-[#E63946]/15 border border-[#E63946]/55 space-y-2"
      data-confirm-delete-identity={modal || undefined}
      data-system-identity-confirm-delete={!modal || undefined}
    >
      <div className="text-xs text-[#FFB3BA] leading-relaxed">
        {t('web.identity.confirmDeletePrompt', name)}
      </div>
      <div className="flex justify-end gap-2">
        <TacticalActionBtn variant="ghost" className="py-1 px-2.5 text-[11px]" disabled={busy} onClick={onCancel}>
          {t('web.common.cancel')}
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
          <span>{t(deleting ? 'web.identity.deleting' : 'web.identity.confirmDeleteBtn')}</span>
        </TacticalActionBtn>
      </div>
    </div>
  );
}
