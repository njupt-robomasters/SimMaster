import { useI18n } from '@/i18n';
import { X } from 'lucide-react';

export type RoomPanelTabId = 'members' | 'settings' | 'formation';

export const ROOM_PANEL_TABS: ReadonlyArray<readonly [RoomPanelTabId, string]> = [
  ['members', 'web.roomPanel.tab.members'],
  ['settings', 'web.roomPanel.tab.settings'],
  ['formation', 'web.roomPanel.tab.formation'],
];

export interface EnclosedSegmentedOption<T extends string | number> {
  value: T;
  label: string;
  disabled?: boolean;
  title?: string;
}

export interface EnclosedSegmentedControlProps<T extends string | number> {
  value: T;
  options: ReadonlyArray<EnclosedSegmentedOption<T>>;
  onChange: (value: T) => void;
  height?: number;
  className?: string;
}

/**
 * Full-enclosed bordered pill segmented control (全包裹) for the top-left Room Panel.
 * Active option uses a crisp 4-sided cyan border + soft translucent cyan fill (zero bottom underline hairlines).
 */
export function EnclosedSegmentedControl<T extends string | number>({
  value,
  options,
  onChange,
  height = 26,
  className = '',
}: EnclosedSegmentedControlProps<T>) {
  return (
    <div
      role="tablist"
      data-enclosed-segmented="true"
      className={`flex w-full items-center gap-1 p-1 rounded-md border border-[#2C415C] bg-[#08101C]/95 ${className}`}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={String(opt.value)}
            type="button"
            role="tab"
            aria-selected={active}
            data-segmented-active={active ? 'true' : 'false'}
            disabled={opt.disabled}
            title={opt.title}
            onClick={() => {
              if (!opt.disabled) onChange(opt.value);
            }}
            className={`flex-1 inline-flex items-center justify-center px-2 rounded-[4px] border text-[11px] font-semibold transition-colors cursor-pointer whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed ${
              active
                ? 'border-[#38BDF8] bg-[rgba(0,180,216,0.22)] text-white shadow-[inset_0_1px_0_rgba(124,230,252,0.18)]'
                : 'border-[#1E3148] bg-[#101C2D]/80 text-[#9EB5CE] hover:border-[#3A5678] hover:text-white'
            }`}
            style={{ height }}
          >
            <span className="truncate">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export interface RoomPopoverHeaderProps {
  settingsTitle?: string;
  activeTab: RoomPanelTabId;
  onTabChange: (tab: RoomPanelTabId) => void;
  onClose?: () => void;
}

export function RoomPopoverHeader({
  activeTab, onTabChange, onClose, settingsTitle,
}: RoomPopoverHeaderProps) {
  const { t } = useI18n();
  return (
    <div className="mb-2.5 shrink-0" data-room-header-row>
      <div className="flex items-center justify-between gap-1.5">
        {settingsTitle ? (
          <h2 className="text-sm font-bold text-slate-100" data-room-tab="settings">{settingsTitle}</h2>
        ) : <div className="flex-1 grid grid-cols-3 gap-1 p-1 rounded-md border border-[#2C415C] bg-[#08101C]/95">
          {ROOM_PANEL_TABS.map(([tabId, labelKey]) => (
            <button
              key={tabId} type="button" onClick={() => onTabChange(tabId)} aria-pressed={activeTab === tabId}
              data-room-tab={tabId} data-tab-active={activeTab === tabId ? 'true' : 'false'}
              className={`h-[26px] w-full text-[11.2px] rounded-[4px] border font-bold whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                activeTab === tabId
                  ? 'border-[#38BDF8] bg-[rgba(0,180,216,0.22)] text-white shadow-[inset_0_1px_0_rgba(124,230,252,0.2)]'
                  : 'border-[#1E3148] bg-[#101C2D]/85 text-[#B4C6DC] hover:border-[#3A5678] hover:text-white'
              }`}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>}
        {onClose && <button type="button" onClick={onClose} aria-label={t('web.roomPanel.closePanel')}
          className="inline-flex items-center justify-center w-[28px] h-[28px] rounded-md border border-[#2C415C] bg-[#0B1422]/90 text-[#95ABC6] hover:border-[#38BDF8] hover:text-white cursor-pointer shrink-0 transition-colors">
          <X className="w-3.5 h-3.5" />
        </button>}
      </div>
    </div>
  );
}

export function GuestConnectionBanner({ error, onRetry }: { error: string | null; onRetry: () => void }) {
  const { t } = useI18n();
  const isError = !!error;
  return (
    <div
      data-guest-connection-banner
      data-guest-connection-state={isError ? 'error' : 'joining'}
      className={`mb-2 px-2.5 py-2 rounded-md border flex items-center justify-between gap-2 text-[10.8px] shrink-0 ${
        isError
          ? 'bg-[#36151D]/90 border-[#E63946]/70 text-[#FFD0D5]'
          : 'bg-[#102438]/90 border-[#38BDF8]/55 text-[#CBEBFF]'
      }`}
    >
      <div className="flex items-center gap-2 min-w-0">
        <span
          className={`w-2 h-2 rounded-full shrink-0 ${
            isError ? 'bg-[#E63946]' : 'bg-[#38BDF8] animate-pulse'
          }`}
        />
        <span className="leading-snug">{error ?? t('web.roomPanel.connectingHost')}</span>
      </div>
      {isError && (
        <button
          type="button"
          data-retry-join-btn
          onClick={onRetry}
          className="px-2 py-1 rounded-[4px] border border-[#38BDF8]/75 bg-[#0E253B] text-[10.2px] font-bold text-[#7CE6FC] hover:border-[#7CE6FC] hover:text-white cursor-pointer shrink-0 whitespace-nowrap"
        >
          {t('web.roomPanel.retryConnection')}
        </button>
      )}
    </div>
  );
}
