import React, { useRef, useState } from 'react';
import { KeyRound, type LucideIcon } from 'lucide-react';
import { BACKUP_MARKER, parseIdentityBackup, PEM_PRIVATE_KEY_FOOTER, PEM_PRIVATE_KEY_HEADER } from '@/identity';

export const MASKED_PEM_PREVIEW = [PEM_PRIVATE_KEY_HEADER, '••••••••••••••••••••••••••••••••', PEM_PRIVATE_KEY_FOOTER].join('\n');

export function IdentityHeading({ children, icon: Icon = KeyRound }: { children: React.ReactNode; icon?: LucideIcon }) {
  return (
    <h2 className="flex items-center gap-2 text-[13.5px] font-bold text-[#F1F6FC]">
      <Icon className="w-4 h-4 text-[#00B4D8]" />
      {children}
    </h2>
  );
}

export function downloadPemBackup(text: string, uid: string) {
  const url = URL.createObjectURL(new Blob([text + '\n'], { type: 'application/x-pem-file;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `simmaster-identity-${uid}.pem`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function useIdentityImport(setError: (message: string | null) => void) {
  const [importText, setText] = useState('');
  const [importName, setImportName] = useState('');
  const [loadedFileName, setFileName] = useState('');
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const revision = useRef(0);

  function setImportText(text: string, filename = '') {
    revision.current++;
    setText(text);
    setFileName(filename);
    setError(null);
    try {
      setImportName(text ? parseIdentityBackup(text).displayName : '');
    } catch {
      // A partly edited backup has no usable name. Report the exact error on submit.
      setImportName('');
    }
  }

  async function handleFileLoad(file?: File) {
    if (!file) return;
    // A previous backup must no longer be submittable while the replacement is read.
    setImportText('');
    const token = revision.current;
    try {
      const text = await file.text();
      if (token !== revision.current) return;
      setImportText(text, file.name);
      if (!text.trim()) setError('所选身份备份为空');
    } catch {
      if (token === revision.current) setError('无法读取身份备份');
    }
  }

  return {
    importText, setImportText, importName, setImportName, loadedFileName, isDraggingFile,
    setIsDraggingFile, fileInputRef, handleFileLoad, placeholder: BACKUP_MARKER + '\n…',
  };
}
