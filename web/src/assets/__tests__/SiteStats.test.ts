import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { onRequest } from '../../../../functions/api/stats';
import { SiteStats } from '../../../../workers/stats/index';

const url = 'https://simmaster.app/api/stats';

describe('Pages site stats', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('degrades silently for optional probes and returns CORS on errors and preflight', async () => {
    const get = (request: Request) => onRequest({ request, env: {} });
    expect((await get(new Request(url))).status).toBe(503);
    expect((await get(new Request(url + '?optional=1'))).status).toBe(204);
    expect((await get(new Request(url, { method: 'DELETE' }))).status).toBe(405);
    const preflight = await get(new Request(url, { method: 'OPTIONS' }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toBe('X-Stats-Client');
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  function fixture() {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T15:59:59Z'));
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE visitors(hash TEXT PRIMARY KEY, day INTEGER NOT NULL);
      CREATE TABLE sessions(id TEXT PRIMARY KEY, seen INTEGER NOT NULL);
      INSERT INTO visitors VALUES ('legacy', 0);`);
    const exec = vi.fn((query: string, ...bindings: (string | number)[]) => {
      const rows = db.prepare(query).all(...bindings);
      return { one: () => rows[0] as Record<string, number>, toArray: () => rows as Record<string, string>[] };
    });
    const storage = { sql: { exec } };
    let object = new SiteStats({ storage });
    const env = { SITE_STATS: { idFromName: String, get: () => object } };
    const heartbeat = async (client: string, ip = '192.0.2.1') => {
      const request = new Request(url, {
        method: 'POST', headers: { 'CF-Connecting-IP': ip, 'X-Stats-Client': client },
      });
      const result = await onRequest({ request, env });
      expect(result.headers.get('Cache-Control')).toBe('no-store');
      return result.json();
    };
    const read = async () => (await onRequest({ request: new Request(url), env })).json();
    return { heartbeat, read, db, exec, restart: () => { object = new SiteStats({ storage }); } };
  }

  it('deduplicates tabs and IP changes without SQL, rolls DAU at Beijing midnight, expires at 130 s', async () => {
    const { db, heartbeat, read, restart, exec } = fixture();
    try {
      const first = crypto.randomUUID();
      await Promise.all([heartbeat(first), heartbeat(first)]);
      expect(await heartbeat(crypto.randomUUID())).toEqual({ online: 2, todayDau: 2, totalUniqueVisitors: 3 });
      const salt = db.prepare('SELECT value FROM meta').get()?.value;
      expect(salt).toMatch(/^[a-f0-9]{64}$/);
      const row = db.prepare('SELECT hash, ip FROM visitors WHERE ip IS NOT NULL').get();
      expect(row?.hash).toMatch(/^[a-f0-9]{64}$/);
      expect(row?.ip).toMatch(/^[a-f0-9]{64}$/);
      exec.mockClear();
      expect(await heartbeat(first, '192.0.2.2')).toEqual({ online: 2, todayDau: 2, totalUniqueVisitors: 3 });
      expect(exec).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1000);
      expect(await read()).toEqual({ online: 2, todayDau: 0, totalUniqueVisitors: 3 });
      expect(await heartbeat(first)).toEqual({ online: 2, todayDau: 1, totalUniqueVisitors: 3 });
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(129_000);
      expect(await read()).toMatchObject({ online: 1 });
      vi.advanceTimersByTime(1000);
      expect(await read()).toMatchObject({ online: 0 });
      expect(vi.getTimerCount()).toBe(0);
      restart();
      expect(db.prepare('SELECT value FROM meta').get()?.value).toBe(salt);
      expect(await read()).toEqual({ online: 0, todayDau: 1, totalUniqueVisitors: 3 });
      exec.mockClear();
      expect(await heartbeat(first)).toMatchObject({ online: 1, todayDau: 1 });
      expect(exec).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it('enforces both IP quotas independently and restores daily counts after a cold start', async () => {
    const { db, heartbeat, restart } = fixture();
    try {
      const clients = Array.from({ length: 64 }, () => crypto.randomUUID());
      await Promise.all(clients.map(id => heartbeat(id)));
      const extra = crypto.randomUUID();
      expect(await heartbeat(extra)).toMatchObject({ online: 64, todayDau: 64 });
      expect(await heartbeat(extra, '192.0.2.2')).toMatchObject({ online: 65, todayDau: 65 });
      vi.advanceTimersByTime(1000);
      expect(await heartbeat(crypto.randomUUID())).toMatchObject({ online: 65, todayDau: 0 });
      vi.advanceTimersByTime(130_000);
      await Promise.all(clients.map(id => heartbeat(id)));
      restart();
      expect(await heartbeat(extra)).toMatchObject({ online: 0, todayDau: 64 });
      expect(await heartbeat(clients[0])).toMatchObject({ online: 1, todayDau: 64 });
    } finally { db.close(); }
  });
});
