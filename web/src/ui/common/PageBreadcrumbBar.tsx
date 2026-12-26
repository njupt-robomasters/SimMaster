import React from 'react';
import { ArrowLeft } from 'lucide-react';
import { useI18n } from '@/i18n';
import { ChamferPanel } from './ChamferPanel';
import { TacticalButton } from './TacticalButton';

const DEFAULT_BREADCRUMB_EYEBROW = 'SIMMASTER';

function normalizeTitleToken(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Normalizes the eyebrow trail above `<h1>pageTitle</h1>` so it NEVER repeats `pageTitle`
 * (e.g. `'SimMaster / 开始比赛'` -> `'SIMMASTER'`, `'主菜单 / 加入比赛'` -> `'主菜单'`).
 */
export function resolvePageBreadcrumbEyebrow(
  breadcrumbTrail: string | undefined,
  pageTitle: string,
): string {
  const raw = breadcrumbTrail?.trim();
  if (!raw) return DEFAULT_BREADCRUMB_EYEBROW;

  const segments = raw
    .split(/[/／]/)
    .map((seg) => seg.trim())
    .filter(Boolean);

  const normalizedTitle = normalizeTitleToken(pageTitle);
  while (
    segments.length > 0 &&
    normalizedTitle.length > 0 &&
    normalizeTitleToken(segments[segments.length - 1]) === normalizedTitle
  ) {
    segments.pop();
  }

  if (segments.length === 0) return DEFAULT_BREADCRUMB_EYEBROW;

  return segments
    .map((seg) => (normalizeTitleToken(seg) === 'simmaster' ? DEFAULT_BREADCRUMB_EYEBROW : seg))
    .join(' / ');
}

export type BackButtonExtraProps = React.ButtonHTMLAttributes<HTMLButtonElement> &
  Record<`data-${string}`, string | boolean | undefined>;

export interface PageBreadcrumbBarProps {
  breadcrumbTrail?: string;
  pageTitle: string;
  backLabel?: string;
  showBackButton?: boolean;
  onBack?: () => void;
  backButtonProps?: BackButtonExtraProps;
  statusNote?: string;
  rightSlot?: React.ReactNode;
  className?: string;
}

/**
 * Shared Main-Menu Sub-Page Header (`开始比赛` / `加入比赛` / `系统设置`):
 * Top-left chamfered `← 返回` button + non-duplicated uppercase cyan eyebrow + bold 24px `<h1>` title.
 */
export function PageBreadcrumbBar({
  breadcrumbTrail,
  pageTitle,
  backLabel,
  showBackButton = true,
  onBack,
  backButtonProps,
  statusNote,
  rightSlot,
  className = '',
}: PageBreadcrumbBarProps) {
  const { language } = useI18n();
  const resolvedBackLabel = backLabel ?? (language === 'en-US' ? 'Back' : '返回');
  const resolvedEyebrow = resolvePageBreadcrumbEyebrow(breadcrumbTrail, pageTitle);

  return (
    <header
      data-page-breadcrumb-bar
      className={`flex flex-wrap items-center justify-between gap-4 pb-3 border-b border-[#2A3D57]/85 ${className}`}
    >
      <div className="flex items-center gap-4 min-w-0">
        {showBackButton && onBack && (
          <TacticalButton
            variant="ghost"
            size="sm"
            cutSize={7}
            leftIcon={<ArrowLeft className="w-3.5 h-3.5" />}
            onClick={onBack}
            {...backButtonProps}
          >
            {resolvedBackLabel}
          </TacticalButton>
        )}

        <div className="min-w-0">
          {onBack && !showBackButton ? (
            <button
              type="button"
              onClick={onBack}
              data-page-breadcrumb-eyebrow
              className="text-[11px] font-bold uppercase tracking-[0.16em] leading-none text-[#00B4D8] hover:text-[#6EE7FF] transition-colors truncate cursor-pointer focus:outline-none text-left"
              title={resolvedBackLabel}
            >
              {resolvedEyebrow}
            </button>
          ) : (
            <div
              data-page-breadcrumb-eyebrow
              className="text-[11px] font-bold uppercase tracking-[0.16em] leading-none text-[#00B4D8] truncate"
            >
              {resolvedEyebrow}
            </div>
          )}
          <h1 className="text-[24px] font-bold leading-tight text-[#F1F6FC] tracking-wide truncate mt-1">
            {pageTitle}
          </h1>
        </div>
      </div>

      {(statusNote || rightSlot) && (
        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {statusNote && (
            <ChamferPanel
              accent="cyan"
              accentEdge="left"
              cutSize={8}
              surfaceColor="rgba(13, 22, 36, 0.75)"
              borderColor="#2F4766"
              bodyClassName="px-3.5 py-1.5"
            >
              <span className="text-[11.5px] sm-mono text-[#A8C0DC]">{statusNote}</span>
            </ChamferPanel>
          )}
          {rightSlot}
        </div>
      )}
    </header>
  );
}
