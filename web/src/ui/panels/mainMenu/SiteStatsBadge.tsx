import { useEffect } from 'react';
import { create } from 'zustand';
import { isElectronShell } from '@/app/PlatformShellAdapter';
import { useI18n } from '@/i18n';

interface Stats {
  online: number;
  todayDau: number;
  totalUniqueVisitors: number;
}

const useStats = create<{ stats: Stats | null }>(() => ({ stats: null }));
const STATS_URL = '/api/stats?optional=1';

async function requestStats(signal: AbortSignal, session?: string): Promise<Stats | null> {
  const response = await fetch(STATS_URL, {
    method: session ? 'POST' : 'GET',
    headers: session ? { 'X-Stats-Session': session } : {},
    credentials: 'omit',
    signal,
  });
  if (response.status !== 200 || !response.headers.get('Content-Type')?.includes('application/json')) return null;
  const stats = await response.json() as Stats;
  return [stats.online, stats.todayDau, stats.totalUniqueVisitors].every(n => Number.isSafeInteger(n) && n >= 0)
    ? stats : null;
}

export function useSiteStatsHeartbeat() {
  useEffect(() => {
    if (import.meta.env.DEV || isElectronShell() || location.protocol !== 'https:' ||
      /^(localhost|127\.|\[::1\])/.test(location.hostname)) return;
    const session = crypto.randomUUID();
    let enabled = false;
    let interval: number | undefined;
    let pending: AbortController | undefined;

    async function beat() {
      const controller = new AbortController();
      pending = controller;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
      try {
        if (!enabled) {
          const probe = await requestStats(signal);
          if (signal.aborted) return;
          if (!probe) {
            window.clearInterval(interval);
            return;
          }
          enabled = true;
        }
        const stats = await requestStats(signal, session);
        if (!signal.aborted) useStats.setState({ stats });
      } catch {
        if (!controller.signal.aborted) useStats.setState({ stats: null });
      }
    }

    function pause() {
      pending?.abort();
      window.clearInterval(interval);
      useStats.setState({ stats: null });
    }
    function resume() {
      pause();
      if (document.hidden || !navigator.onLine) return;
      interval = window.setInterval(beat, 45_000);
      void beat();
    }
    resume();
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    window.addEventListener('offline', pause);
    return () => {
      pause();
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
      window.removeEventListener('offline', pause);
    };
  }, []);
}

export function SiteStatsBadge() {
  const { language } = useI18n();
  const { stats } = useStats();
  if (!stats) return null;
  const { online, todayDau, totalUniqueVisitors } = stats;
  return (
    <p data-site-stats className="pl-[18px] text-[11px] tabular-nums text-[#94A9C4]">
      {language === 'en-US'
        ? `Online ${online} · Today ${todayDau} · Total ${totalUniqueVisitors}`
        : `在线 ${online} · 今日 ${todayDau} · 累计 ${totalUniqueVisitors}`}
    </p>
  );
}
