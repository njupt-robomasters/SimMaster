import { describe, expect, it } from 'vitest';
import type { ResolvedScopeChannel } from '@/sim/diagnostics/oscilloscopeTypes';
import { getRefereeSignalById } from '@/sim/diagnostics/refereeSignalCatalog';
import { formatScopeCsv, sampleAtCursor, samplesInWindow } from '@/sim/diagnostics/scopeSeries';

function channel(signalId: string): ResolvedScopeChannel {
  return { signalId, signal: getRefereeSignalById(signalId)!, visible: true, color: '#ffffff' };
}

describe('scope time window and export', () => {
  it('includes the start boundary, keeps the earlier point on ties, and uses the whole timebase', () => {
    const rows = [2, 3, 4, 6, 8].map(timestampS => ({ timestampS, values: {} }));
    const visible = samplesInWindow(rows, 5);
    expect(visible).toEqual(rows.slice(1));
    expect(sampleAtCursor(visible, 5, 0.4)).toBe(rows[2]);
    expect(sampleAtCursor(visible, 10, 0.65)).toBe(rows[2]);
    expect(sampleAtCursor(visible, 5, null)).toBe(rows[4]);
    expect(sampleAtCursor([], 5, 0)).toBeNull();
  });

  it('exports selected fields in display order with blank missing values and signed speeds', () => {
    const csv = formatScopeCsv([
      { timestampS: 1.23456, values: { current_HP: 120, wheel_left_rad_s: -12.5 } },
      { timestampS: 2, values: { current_HP: 0 } },
    ], [channel('motor.wheel_left_rad_s'), channel('ref.0x0201.current_HP')]);
    expect(csv).toBe('timestamp_s,wheel_left_rad_s,current_HP\n1.2346,-12.5,120\n2.0000,,0');
  });
});
