import { X } from 'lucide-react';
import type { MatchSnapshot } from '@/contracts';
import { useI18n } from '@/i18n';
import type { ScoreboardEditTarget } from '../hudTypes';
import { computeScoreboardEditBounds } from '../hudUtils';
import type { AnchorPos } from './scoreboardHelpers';

export interface ValueEditorState {
  target: ScoreboardEditTarget;
  pos: AnchorPos;
  draft: string;
}

export interface RoundEditorState {
  pos: AnchorPos;
  curDraft: string;
  totDraft: string;
}

export function ValueEditorPopup({
  snapshot,
  valEditor,
  onClose,
  onDraftChange,
  onCommit,
}: {
  snapshot: MatchSnapshot;
  valEditor: ValueEditorState;
  onClose: () => void;
  onDraftChange: (draft: string) => void;
  onCommit: (closeAfter: boolean, overrideVal?: number) => void;
}) {
  const { t, language } = useI18n();
  const bounds = computeScoreboardEditBounds(valEditor.target, snapshot, language);
  const draft = Number.parseInt(valEditor.draft, 10);
  const current = Number.isFinite(draft) ? draft : bounds.current;

  return (
    <div
      className="pointer-events-auto fixed z-50 w-[236px] rounded-[4px] border p-2.5 shadow-2xl"
      style={{
        left: valEditor.pos.left,
        top: valEditor.pos.top,
        background: 'rgba(11, 17, 28, 0.97)',
        borderColor: 'rgba(244, 162, 97, 0.58)',
      }}
      data-value-editor-popup
    >
      <div className="flex items-center justify-between">
        <span className="text-[11.5px] font-bold text-[#F4C461]">{bounds.title}</span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('web.common.close')}
          className="rounded p-0.5 text-[#95ABC6] hover:text-white"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="mt-2 flex items-center gap-1.5">
        {bounds.step > 0 && (
          <button
            type="button"
            aria-label={t('web.scoreboard.decreaseBy', bounds.step)}
            onClick={() => onCommit(false, current - bounds.step)}
            className="rounded-[3px] border border-[#E63946]/50 bg-[#E63946]/15 px-2 py-1 text-[10.5px] font-bold text-[#FF9BA4]"
          >
            -{bounds.step}
          </button>
        )}
        <input
          type="text"
          aria-label={bounds.title}
          value={valEditor.draft}
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              e.stopPropagation();
              onCommit(true);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }
          }}
          className="h-[28px] min-w-0 flex-1 rounded-[3px] border border-slate-600 bg-slate-950 px-2 text-center font-mono text-[11.5px] text-white outline-none focus:border-amber-400"
        />
        {bounds.step > 0 && (
          <button
            type="button"
            aria-label={t('web.scoreboard.increaseBy', bounds.step)}
            onClick={() => onCommit(false, current + bounds.step)}
            className="rounded-[3px] border border-[#36D97C]/50 bg-[#36D97C]/15 px-2 py-1 text-[10.5px] font-bold text-[#7CF0B0]"
          >
            +{bounds.step}
          </button>
        )}
      </div>
      <div className="mt-2 flex items-center justify-between">
        <span className="text-[9.8px] text-[#8FA8C6]">
          {Number.isFinite(bounds.max) ? t('web.scoreboard.rangeHint', bounds.min, bounds.max) : t('web.scoreboard.nonNegIntHint')}
        </span>
        <button
          type="button"
          onClick={() => onCommit(true)}
          className="rounded-[3px] bg-[#F4A261] px-3 py-1 text-[10.5px] font-bold text-[#081018]"
        >
          {t('web.common.confirm')}
        </button>
      </div>
    </div>
  );
}

export function RoundEditorPopup({
  roundEditor,
  onClose,
  onChange,
  onCommit,
}: {
  roundEditor: RoundEditorState;
  onClose: () => void;
  onChange: (updater: (prev: RoundEditorState | null) => RoundEditorState | null) => void;
  onCommit: () => void;
}) {
  const { t } = useI18n();
  const stepDraft = (field: 'curDraft' | 'totDraft', fallback: number, delta: number) => {
    onChange((prev) => {
      if (!prev) return null;
      const parsed = Number.parseInt(prev[field].trim(), 10);
      const base = Number.isFinite(parsed) ? parsed : fallback;
      const next = Math.max(1, Math.min(99, base + delta));
      return { ...prev, [field]: String(next) };
    });
  };

  return (
    <div
      className="pointer-events-auto fixed z-50 w-[252px] rounded-[4px] border p-2.5 shadow-2xl"
      style={{
        left: roundEditor.pos.left,
        top: roundEditor.pos.top,
        background: 'rgba(11, 17, 28, 0.97)',
        borderColor: 'rgba(56, 200, 232, 0.58)',
      }}
      data-round-editor-popup
    >
      <div className="flex items-center justify-between">
        <span className="text-[11.8px] font-bold text-[#7CE6FC]">{t('web.scoreboard.editRounds')}</span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('web.common.close')}
          className="rounded p-0.5 text-[#95ABC6] hover:text-white"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="mt-2 space-y-2">
        <RoundStepperRow
          label={t('web.scoreboard.currentRound')}
          value={roundEditor.curDraft}
          onStep={(delta) => stepDraft('curDraft', 1, delta)}
          onChange={(v) => onChange((prev) => (prev ? { ...prev, curDraft: v } : null))}
          onCommit={onCommit}
          onClose={onClose}
        />
        <RoundStepperRow
          label={t('web.scoreboard.totalRounds')}
          value={roundEditor.totDraft}
          onStep={(delta) => stepDraft('totDraft', 3, delta)}
          onChange={(v) => onChange((prev) => (prev ? { ...prev, totDraft: v } : null))}
          onCommit={onCommit}
          onClose={onClose}
        />
        <button
          type="button"
          onClick={onCommit}
          className="w-full rounded-[3px] bg-[#34C0EC] py-1 text-[11px] font-bold text-[#081018]"
        >
          {t('web.common.confirm')}
        </button>
      </div>
    </div>
  );
}

function RoundStepperRow({
  label,
  value,
  onStep,
  onChange,
  onCommit,
  onClose,
}: {
  label: string;
  value: string;
  onStep: (delta: number) => void;
  onChange: (value: string) => void;
  onCommit: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="grid grid-cols-[64px_24px_1fr_24px] items-center gap-1.5">
      <span className="text-[11px] text-[#B4C6DA]">{label}</span>
      <button
        type="button"
        aria-label={t('web.scoreboard.decreaseField', label)}
        onClick={() => onStep(-1)}
        className="h-6 w-6 rounded-[3px] border border-[#3B5270] bg-[#223146] text-xs font-bold text-[#E4EEF8]"
      >
        −
      </button>
      <input
        type="text"
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            onCommit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }
        }}
        className="h-6 min-w-0 rounded-[3px] border border-slate-600 bg-slate-950 text-center font-mono text-[11.5px] text-white outline-none"
      />
      <button
        type="button"
        aria-label={t('web.scoreboard.increaseField', label)}
        onClick={() => onStep(1)}
        className="h-6 w-6 rounded-[3px] border border-[#3B5270] bg-[#223146] text-xs font-bold text-[#E4EEF8]"
      >
        +
      </button>
    </div>
  );
}
