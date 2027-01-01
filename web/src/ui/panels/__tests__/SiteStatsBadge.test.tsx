// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/i18n';
import { SiteStatsBadge, useSiteStatsHeartbeat } from '../mainMenu/SiteStatsBadge';

function Page() {
  useSiteStatsHeartbeat();
  return <I18nProvider language="zh-CN"><SiteStatsBadge /></I18nProvider>;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it('pauses heartbeats while hidden, resumes immediately and hides on failure', async () => {
  vi.useFakeTimers();
  vi.stubEnv('DEV', false);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('location', new URL('https://simmaster.app/'));
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const fetchStats = vi.fn(async () => Response.json({ online: 2, todayDau: 3, totalUniqueVisitors: 5 }));
  vi.stubGlobal('fetch', (url: string) => url.startsWith('/api/stats') ? fetchStats() : Promise.resolve(Response.json({})));
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Page />));
    expect(host.textContent).toBe('在线 2 · 今日 3 · 累计 5');
    expect(fetchStats).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(45_000));
    expect(fetchStats).toHaveBeenCalledTimes(3);
    hidden.mockReturnValue(true);
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => vi.advanceTimersByTimeAsync(90_000));
    expect(fetchStats).toHaveBeenCalledTimes(3);
    hidden.mockReturnValue(false);
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(fetchStats).toHaveBeenCalledTimes(4);
    fetchStats.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await act(async () => vi.advanceTimersByTimeAsync(45_000));
    expect(host.textContent).toBe('');
  } finally {
    act(() => root.unmount());
  }
});
