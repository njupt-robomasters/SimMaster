import { AlertTriangle } from 'lucide-react';
import type { SimPerformanceStats } from '@/contracts';

/** Only the formatted clock values affect the toolbar, not every physics sample. */
export function slowdownLabel(perf: SimPerformanceStats) {
  if (!perf.isLocalSlowdownActive) return undefined;
  return `本机降速 ${perf.localRobotTimeScale.toFixed(2)}× · 世界时钟 ${perf.worldTimeScale.toFixed(2)}×`;
}

export function SlowdownStatus({ label }: { label?: string }) {
  if (!label) return null;
  return (
    <div
      data-slowdown-status
      role="status"
      className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[3px] border px-2 py-0.5 text-[11px] font-bold"
      style={{
        background: 'rgba(68, 42, 12, 0.90)',
        borderColor: 'rgba(244, 162, 97, 0.8)',
        color: '#FFE0A3',
      }}
    >
      <AlertTriangle className="h-3.5 w-3.5 text-amber-400" />
      <span className="font-mono">{label}</span>
    </div>
  );
}
