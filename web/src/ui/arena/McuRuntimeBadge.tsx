import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { SM_THEME } from './arenaTheme';

export function getMcuRtfColor(rtf: number): string {
  if (!Number.isFinite(rtf) || rtf < 0.6) return SM_THEME.red;
  if (rtf < 0.95) return SM_THEME.gold;
  return SM_THEME.greenBright;
}

/** Subscribe here so RTF, CPU and load changes leave the form and board controls untouched. */
export function McuRuntimeBadge() {
  const { t } = useI18n();
  const runtime = useAppStore((s) => s.mcuRuntime);
  const runningBoardSpeed = useAppStore((s) => {
    if (s.mcuRuntime.phase !== 'idle') return null;
    const active = s.mcuBoards.find((board) => board.running);
    return active ? active.simSpeedRatio : null;
  });
  let rate = t('web.topChrome.mcuStarting');
  let color: string = SM_THEME.gold;
  if (runtime.phase === 'running') {
    rate = `${runtime.rtf.toFixed(2)}×`;
    color = getMcuRtfColor(runtime.rtf);
  } else if (runtime.phase === 'error') {
    rate = t('web.topChrome.mcuError');
    color = SM_THEME.red;
  } else if (runningBoardSpeed !== null) {
    rate = `${runningBoardSpeed.toFixed(2)}×`;
    color = getMcuRtfColor(runningBoardSpeed);
  }
  const load = runtime.loadPct >= 0 ? t('globalTopChrome.LoadPct', runtime.loadPct) : t('globalTopChrome.LoadEmpty');
  const cpu = runtime.systemCpuPct >= 0 ? `CPU ${Math.round(runtime.systemCpuPct)}%` : 'CPU --';
  return (
    <div
      className="bg-[#101C2B]/85 border border-[#344C68] rounded-[3px] px-[7px] py-[2px] flex items-center gap-1.5 font-mono text-[10.5px] tabular-nums whitespace-nowrap"
      data-mcu-telemetry-pill
    >
      <span className="font-semibold" style={{ color }} data-mcu-header-rate>{rate}</span>
      <span className="text-[#5D7B9B]">·</span>
      <span className="text-[#7CE6FC]" data-mcu-header-load>{load}</span>
      <span className="text-[#5D7B9B]">·</span>
      <span className="text-[#7CE6FC]" data-mcu-header-cpu>{cpu}</span>
    </div>
  );
}
