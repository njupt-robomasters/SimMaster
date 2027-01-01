import React from 'react';
import type { HudNoticeEntry } from '../hudTypes';
import { NON_MATCH_LOG_CLOCK, OFFICIAL_SYS_LOG_COLORS } from '../utils/officialBattleMessageFormatter';

function battleMessageShadow(tone: HudNoticeEntry['tone'], neutralOnly: boolean): string {
  if (neutralOnly || tone === 'info') return '1px 1px 0 rgba(0, 0, 0, 0.5)';
  if (tone === 'success') return '1px 1px 0 rgba(0, 46, 28, 0.55)';
  return '1px 1px 0 rgba(56, 8, 8, 0.55)';
}

function formatLogClock(raw: string, requireClockPrefix = false): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '--:--' || trimmed === '--') {
    return requireClockPrefix ? NON_MATCH_LOG_CLOCK : '';
  }
  const mmss = trimmed.match(/^(\d{1,2}):(\d{2})$/);
  if (mmss) {
    return `${mmss[1].padStart(2, '0')}:${mmss[2]}`;
  }
  return trimmed;
}

/** Official RoboMaster Compact Vertical-Tab Log Box (`26px` tab + `2px` gap + dark glass body, aligned `MM:SS` / `00:00` clock). */
export const OfficialBattleLogBox = React.memo(function OfficialBattleLogBox({
  tab, entries, testAttr, bodyHeight = 106, neutralOnly = false, requireClockPrefix = false,
}: {
  tab: string; entries: readonly HudNoticeEntry[]; testAttr: string; bodyHeight?: number; neutralOnly?: boolean; requireClockPrefix?: boolean;
}) {
  return (
    <div className="grid w-[456px] grid-cols-[26px_1fr] gap-[2px]">
      <div
        className="flex flex-col items-center justify-center self-start rounded-[3px] px-[2px] py-[6px] text-[12.5px] font-semibold leading-[16px] text-[#EEF4FA]"
        style={{
          background: 'rgba(20, 29, 41, 0.62)',
          border: '1px solid rgba(176, 192, 206, 0.53)',
        }}
      >
        {Array.from(tab).map((ch, idx) => <span key={idx}>{ch}</span>)}
      </div>
      <div
        className="flex flex-col justify-start gap-[4px] overflow-hidden rounded-[3px] p-[8px]"
        style={{
          height: `${bodyHeight}px`,
          background: 'rgba(15, 22, 32, 0.55)',
          border: '1px solid rgba(168, 184, 198, 0.50)',
        }}
        {...{ [testAttr]: true }}
      >
        {entries.slice(-4).map((entry) => {
          const clockPrefix = formatLogClock(entry.timestamp24h, requireClockPrefix);
          return (
            <div
              key={entry.id}
              className="flex min-w-0 items-baseline text-[14.5px] leading-[1.3]"
              style={{
                color: OFFICIAL_SYS_LOG_COLORS[neutralOnly ? 'info' : entry.tone],
                textShadow: battleMessageShadow(entry.tone, neutralOnly),
              }}
            >
              {clockPrefix && (
                <span className="shrink-0 whitespace-pre font-mono tabular-nums" data-log-clock>
                  {`${clockPrefix} `}
                </span>
              )}
              <span className="min-w-0 truncate">{entry.message}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
});
