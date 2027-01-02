import type { ArenaId } from '@/contracts';
import { useI18n } from '@/i18n';

interface F12ShortcutsHelpModalProps {
  arenaId: ArenaId;
  hudScale?: number;
}

export function F12ShortcutsHelpModal({ arenaId: _arenaId, hudScale = 1 }: F12ShortcutsHelpModalProps) {
  const { t } = useI18n();
  const shortcuts = [
    ['P', t('web.f12Help.keyP')],
    ['~', t('web.f12Help.keyTilde')],
    ['Tab', t('web.f12Help.keyTab')],
    ['O / I', t('web.f12Help.keyOI')],
  ];

  return (
    <div
      className="pointer-events-none fixed inset-0 z-[45] flex items-center justify-center p-4"
      data-official-aux-panel="f12"
      role="region"
      aria-label={t('web.f12Help.title')}
    >
      <div
        className="w-[820px] max-w-[94vw] rounded-[6px] border border-[#8AA8C4]/40 bg-[#0C121C]/90 px-6 py-5 text-[#F1F6FC] shadow-2xl"
        style={{ transform: `scale(${hudScale})` }}
      >
        <h2 className="mb-5 text-[16px] font-bold">{t('web.f12Help.title')}</h2>
        <div className="grid grid-cols-2 gap-x-8 gap-y-6">
          {shortcuts.map(([key, description]) => (
            <div key={key} data-shortcut-key={key} className="flex items-start gap-3">
              <kbd className="flex h-8 min-w-[58px] shrink-0 items-center justify-center rounded border border-[#63809F] bg-[#1A2535] font-mono text-sm font-bold">
                {key}
              </kbd>
              <span className="text-sm leading-relaxed">{description}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
