import { useEffect } from 'react';
import { create } from 'zustand';
import { useI18n } from '@/i18n';

interface Stats {
  online: number;
  todayDau: number;
  totalUniqueVisitors: number;
}

const useStats = create<{ stats: Stats | null }>(() => ({ stats: null }));
const CLIENT_KEY = 'simmaster.stats.client';

function statsClient() {
  try {
    const saved = localStorage.getItem(CLIENT_KEY);
    if (saved && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(saved)) return saved;
    const client = crypto.randomUUID();
    localStorage.setItem(CLIENT_KEY, client);
    return client;
  } catch {
    // Storage can be disabled for embedded views. Keep an ID for this page.
    return crypto.randomUUID();
  }
}

async function requestStats(signal: AbortSignal, client?: string): Promise<Stats | null> {
  const origin = /^https?:$/.test(location.protocol) ? '' : 'https://simmaster.app';
  const response = await fetch(origin + '/api/stats?optional=1', {
    method: client ? 'POST' : 'GET',
    headers: client ? { 'X-Stats-Client': client } : {},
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
    if (import.meta.env.DEV || location.protocol === 'http:' ||
      /^(localhost|127\.|\[::1\])/.test(location.hostname)) return;
    const client = statsClient();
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
        const stats = await requestStats(signal, client);
        if (!signal.aborted) useStats.setState({ stats });
      } catch {
        if (!controller.signal.aborted) useStats.setState({ stats: null });
      }
    }

    function stopPolling() {
      pending?.abort();
      pending = undefined;
      window.clearInterval(interval);
      interval = undefined;
    }
    function pauseOffline() {
      stopPolling();
      useStats.setState({ stats: null });
    }
    function resume() {
      // Preserve the last valid online count across background/foreground tab switches
      // so returning to the tab never flashes blank before the fresh heartbeat lands.
      stopPolling();
      if (document.hidden || !navigator.onLine) return;
      interval = window.setInterval(beat, 60_000);
      void beat();
    }
    resume();
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    window.addEventListener('offline', pauseOffline);
    return () => {
      pauseOffline();
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
      window.removeEventListener('offline', pauseOffline);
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
