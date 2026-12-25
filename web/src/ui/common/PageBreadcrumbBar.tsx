import React from 'react';
import { ArrowLeft } from 'lucide-react';
import { useI18n } from '@/i18n';
import { ChamferPanel } from './ChamferPanel';
import { TacticalButton } from './TacticalButton';

export interface PageBreadcrumbBarProps {
  breadcrumbTrail: string;
  pageTitle: string;
  backLabel?: string;
  showBackButton?: boolean;
  onBack?: () => void;
  statusNote?: string;
  rightSlot?: React.ReactNode;
  className?: string;
}

/**
 * 1:1 Web port of native `SimMaster.DesignSystem.Controls.PageBreadcrumbBar`:
 * Chamfered `← 返回主菜单` button + cyan breadcrumb trail + bold 24px page title.
 */
export function PageBreadcrumbBar({
  breadcrumbTrail,
  pageTitle,
  backLabel,
  showBackButton = true,
  onBack,
  statusNote,
  rightSlot,
  className = '',
}: PageBreadcrumbBarProps) {
  const { language } = useI18n();
  const resolvedBackLabel =
    backLabel ?? (language === 'en-US' ? 'Back to Main Menu' : '返回主菜单');

  return (
    <header
      className={`flex flex-wrap items-center justify-between gap-4 pb-3 border-b border-[#2A3D57] ${className}`}
    >
      <div className="flex items-center gap-4 min-w-0">
        {showBackButton && onBack && (
          <TacticalButton
            variant="ghost"
            size="sm"
            cutSize={7}
            leftIcon={<ArrowLeft className="w-3.5 h-3.5" />}
            onClick={onBack}
          >
            {resolvedBackLabel}
          </TacticalButton>
        )}

        <div className="min-w-0">
          {onBack && !showBackButton ? (
            <button
              type="button"
              onClick={onBack}
              className="text-[11px] font-bold tracking-[0.16em] text-[#00B4D8] hover:text-[#6EE7FF] transition-colors truncate cursor-pointer focus:outline-none text-left"
              title={resolvedBackLabel}
            >
              {breadcrumbTrail}
            </button>
          ) : (
            <div className="text-[11px] font-bold tracking-[0.16em] text-[#00B4D8] truncate">
              {breadcrumbTrail}
            </div>
          )}
          <h1 className="text-[24px] font-bold leading-tight text-[#F1F6FC] tracking-wide truncate mt-0.5">
            {pageTitle}
          </h1>
        </div>
      </div>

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
    </header>
  );
}
