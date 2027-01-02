import { FileKey2, Upload } from 'lucide-react';
import { useI18n } from '@/i18n';
import { TacticalActionBtn } from '@/ui/arena/arenaTheme';
import type { useIdentityImport } from './IdentityBackup';

interface IdentityBackupInputProps {
  surface: 'modal' | 'settings';
  draft: ReturnType<typeof useIdentityImport>;
}

// The host owns the draft so switching tabs does not interrupt an in-flight read.
export function IdentityBackupInput({ surface, draft }: IdentityBackupInputProps) {
  const { t } = useI18n();
  const {
    importText, setImportText, loadedFileName, isDraggingFile, setIsDraggingFile,
    fileInputRef, handleFileLoad, placeholder,
  } = draft;
  const modal = surface === 'modal';
  const idleStyle = modal ? 'bg-[#090F18]/90 border-[#2D425C]' : 'bg-[#070C15]/85 border-[#2C425D]';
  const FileLabel = modal ? 'div' : 'span';

  return (
    <>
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
        className={`flex items-center justify-between gap-3 ${modal ? 'px-3.5 py-2.5' : 'px-3 py-2'} rounded-[3px] border border-dashed transition-colors ${isDraggingFile ? 'bg-[#00B4D8]/15 border-[#00B4D8]' : idleStyle}`}
        data-pem-dropzone={modal || undefined}
        data-system-pem-dropzone={!modal || undefined}
      >
        <div className={`flex items-center ${modal ? 'gap-2.5' : 'gap-2'} min-w-0`}>
          <FileKey2 className="w-4 h-4 shrink-0 text-[#7CE6FC]" />
          <FileLabel className={`${modal ? 'text-xs' : 'text-[11.5px]'} text-[#C2D4E8] truncate`}>
            {loadedFileName ? t('web.identity.loadedFile', loadedFileName) : t('web.identity.dropOrSelectPem')}
          </FileLabel>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept=".pem,application/x-pem-file"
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
          <span>{t('web.identity.choosePemBtn')}</span>
        </TacticalActionBtn>
      </div>

      <div className={modal ? 'space-y-1.5' : 'space-y-1'}>
        <label className={modal ? 'text-xs font-semibold text-[#C2D4E8]' : 'text-[11.5px] text-[#95ABC6]'}>
          {t('web.identity.backupTextLabel')}
        </label>
        <textarea
          rows={3}
          data-identity-import-text={modal || undefined}
          data-system-identity-import-text={!modal || undefined}
          value={importText}
          onChange={(e) => setImportText(e.target.value)}
          placeholder={placeholder}
          className={modal
            ? 'w-full px-3 py-2 rounded-[2px] bg-[#090F18] border border-[#2D425C] text-xs font-mono text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]'
            : 'w-full px-2.5 py-2 rounded-[2px] bg-[#070C15] border border-[#2D425C] text-[11px] font-mono text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]'}
        />
      </div>
    </>
  );
}
