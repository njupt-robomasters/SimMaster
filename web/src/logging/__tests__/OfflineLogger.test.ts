import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import type { AssetCacheSummary, EngineLogsBundleResp } from '@/contracts';
import { formatLogLine, OfflineLogger } from '../OfflineLogger';
import { LOG_DB_NAME, LOG_DB_SCHEMA_VERSION, LogStore } from '../logDb';

describe('OfflineLogger', () => {
  it('filters Debug at default Info level and preserves [FATAL] markers', async () => {
    let clock = 1_766_680_000_000;
    const logger = new OfflineLogger({
      initialLevel: 'Info',
      forceMemory: true,
      persistLevel: false,
      mirrorConsole: false,
      now: () => (clock += 10),
    });

    logger.debug('Net', 'noisy debug message');
    logger.info('Boot', 'app started');
    logger.warn('Assets', 'slow download');
    logger.error('Physics', 'step error', { dt: 0.002 });
    logger.fatal('WebGL', 'context lost permanently');

    const records = await logger.getRecords();
    const categories = records.map((r) => r.category);

    // First record is the automatic session banner.
    expect(categories[0]).toBe('Session');
    expect(categories).not.toContain('Net');
    expect(categories).toContain('Boot');
    expect(categories).toContain('Assets');
    expect(categories).toContain('Physics');
    expect(categories).toContain('WebGL');

    const fatalRec = records.find((r) => r.fatal);
    expect(fatalRec).toBeDefined();
    expect(formatLogLine(fatalRec!)).toContain('[ERROR][FATAL][SimMaster.Web] [WebGL]');

    // Switching level to Debug starts capturing Debug records.
    logger.setLevel('Debug');
    logger.debug('Net', 'debug now enabled');
    const updated = await logger.getRecords();
    expect(updated.some((r) => r.category === 'Net' && r.message === 'debug now enabled')).toBe(true);

    logger.dispose();
  });

  it('flushes Error and fatal logs immediately without waiting for batch interval', async () => {
    const logger = new OfflineLogger({
      flushIntervalMs: 60_000,
      maxBatchSize: 500,
      forceMemory: true,
      persistLevel: false,
      mirrorConsole: false,
    });

    logger.error('Crash', 'immediate flush test');
    await Promise.resolve();
    await Promise.resolve();

    const stats = await logger.getStats();
    expect(stats.totalRecords).toBeGreaterThanOrEqual(2); // banner + error
    logger.dispose();
  });

  it('enforces retentionDays and maxBytes rolling caps', async () => {
    const baseMs = 1_766_680_000_000;
    let nowMs = baseMs;
    const msPerDay = 86_400_000;

    const logger = new OfflineLogger({
      forceMemory: true,
      persistLevel: false,
      mirrorConsole: false,
      retentionDays: 7,
      maxBytes: 1024,
      now: () => nowMs,
    });

    // Insert an expired entry (10 days old).
    logger.log('Info', 'Old', 'expired record', { timestampMs: baseMs - 10 * msPerDay });

    // Insert several recent entries that exceed maxBytes (1024 B).
    for (let i = 0; i < 12; i += 1) {
      logger.log('Info', 'Spam', `entry-${i}-${'x'.repeat(120)}`, {
        timestampMs: baseMs + i * 1000,
      });
    }

    const removed = await logger.pruneNow();
    expect(removed).toBeGreaterThan(0);

    const remaining = await logger.getRecords();
    expect(remaining.some((r) => r.category === 'Old')).toBe(false);
    expect(remaining.some((r) => r.message.startsWith('entry-11-'))).toBe(true);

    const stats = await logger.getStats();
    expect(stats.estimatedBytes).toBeLessThanOrEqual(1024);

    logger.dispose();
  });

  it('exports pure Web ZIP and merged Local Engine ZIP containing frontend.log and backend logs', async () => {
    const mockCacheSummary: AssetCacheSummary = {
      totalCachedBytes: 2048,
      totalCachedFiles: 2,
      bundles: [
        {
          bundleId: 'core',
          cachedFiles: 2,
          totalFiles: 2,
          cachedBytes: 2048,
          totalBytes: 2048,
          isComplete: true,
        },
      ],
    };

    const logger = new OfflineLogger({
      appVersion: '0.13.0',
      forceMemory: true,
      persistLevel: false,
      mirrorConsole: false,
      getAssetCacheSummary: async () => mockCacheSummary,
      environment: {
        platform: 'Win32',
        userAgent: 'Vitest',
        isSecureContext: true,
        renderBackend: 'three-webgl2',
        gpuName: 'NVIDIA RTX 4090',
        sessionMode: 'standalone',
        webrtcPath: 'none',
        cachedBundlesCount: 1,
      },
      now: () => Date.UTC(2026, 11, 25, 17, 40, 12),
    });

    logger.info('Boot', 'ready for export');
    logger.fatal('Render', 'simulated fatal');

    // Pure Web export
    const webBundle = await logger.exportDiagnosticBundle(null, { autoDownload: false });
    expect(webBundle.fileName).toMatch(/^simmaster-diag-\d{8}-\d{6}\.zip$/);
    expect(webBundle.includedFiles).toEqual(['frontend.log', 'environment.json', 'asset-cache.json']);

    const webZip = unzipSync(webBundle.zipBytes);
    const frontendLog = strFromU8(webZip['frontend.log']);
    expect(frontendLog).toContain('SimMaster.Web v0.13.0 Diagnostic Log');
    expect(frontendLog).toContain('gpu=NVIDIA RTX 4090');
    expect(frontendLog).toContain('[ERROR][FATAL][SimMaster.Web] [Render] simulated fatal');

    const envJson = JSON.parse(strFromU8(webZip['environment.json']));
    expect(envJson.localEngineAttached).toBe(false);
    expect(envJson.cachedBundlesCount).toBe(1);

    // Merged Local Engine export
    const backendLogs: EngineLogsBundleResp = {
      engineLogText: '[INFO] SimMaster.Engine online\n',
      renodeLogText: '[INFO] Renode 1.17.1 booted\n',
      simRenderLogText: '[INFO] SimRender D3D12 initialized\n',
      generatedAtIso: '2026-12-25T17:40:12.000Z',
    };

    const mergedBundle = await logger.exportDiagnosticBundle(backendLogs, { autoDownload: false });
    expect(mergedBundle.includedFiles).toEqual([
      'frontend.log',
      'environment.json',
      'asset-cache.json',
      'engine.log',
      'renode.log',
      'simrender.log',
    ]);

    const mergedZip = unzipSync(mergedBundle.zipBytes);
    expect(strFromU8(mergedZip['engine.log'])).toContain('SimMaster.Engine online');
    expect(strFromU8(mergedZip['renode.log'])).toContain('Renode 1.17.1 booted');
    expect(strFromU8(mergedZip['simrender.log'])).toContain('SimRender D3D12 initialized');

    logger.dispose();
  });

  it('captures global window error, unhandledrejection, and webglcontextlost events', async () => {
    const logger = new OfflineLogger({
      forceMemory: true,
      persistLevel: false,
      mirrorConsole: false,
    });

    const target = new EventTarget();
    const g = globalThis as unknown as {
      addEventListener?: typeof EventTarget.prototype.addEventListener;
      removeEventListener?: typeof EventTarget.prototype.removeEventListener;
    };
    const origAdd = g.addEventListener;
    const origRemove = g.removeEventListener;
    const removeSpy = vi.fn(target.removeEventListener.bind(target));
    g.addEventListener = target.addEventListener.bind(target);
    g.removeEventListener = removeSpy as unknown as typeof EventTarget.prototype.removeEventListener;

    try {
      const uninstall = logger.installGlobalErrorHooks();
      // Calling twice must be idempotent and return the same uninstall handle.
      expect(logger.installGlobalErrorHooks()).toBe(uninstall);

      const errEvent = new Event('error') as Event & {
        message: string;
        filename: string;
        lineno: number;
        colno: number;
        error: Error;
      };
      errEvent.message = 'boom';
      errEvent.filename = 'main.ts';
      errEvent.lineno = 12;
      errEvent.colno = 4;
      errEvent.error = new Error('boom');
      target.dispatchEvent(errEvent);

      const rejEvent = new Event('unhandledrejection') as Event & { reason: unknown };
      rejEvent.reason = new Error('async boom');
      target.dispatchEvent(rejEvent);

      target.dispatchEvent(new Event('webglcontextlost'));

      const records = await logger.getRecords();
      expect(records.some((r) => r.fatal && r.category === 'WindowError' && r.message.includes('boom'))).toBe(true);
      expect(records.some((r) => r.level === 'Error' && r.category === 'UnhandledRejection' && r.message.includes('async boom'))).toBe(true);
      expect(records.some((r) => r.fatal && r.category === 'WebGL')).toBe(true);

      uninstall();
      expect(removeSpy).toHaveBeenCalledTimes(4);
    } finally {
      if (origAdd === undefined) delete g.addEventListener;
      else g.addEventListener = origAdd;
      if (origRemove === undefined) delete g.removeEventListener;
      else g.removeEventListener = origRemove;
      logger.dispose();
    }
  });

  it('uses unified simmaster-logs IndexedDB and silently rebuilds on schema version mismatch', async () => {
    expect(LOG_DB_NAME).toBe('simmaster-logs');
    expect(LOG_DB_SCHEMA_VERSION).toBe(1);

    const deletedDbs: string[] = [];
    const stores = new Map<string, unknown[]>();
    let failOnce = true;

    const mockIdb = {
      deleteDatabase(name: string) {
        deletedDbs.push(name);
        stores.clear();
        const req = {
          onsuccess: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onblocked: null as (() => void) | null,
        };
        queueMicrotask(() => req.onsuccess?.());
        return req as unknown as IDBOpenDBRequest;
      },
      open(name: string) {
        const req = {
          result: null as unknown as IDBDatabase,
          error: null as Error | null,
          onupgradeneeded: null as ((ev: { oldVersion: number }) => void) | null,
          onsuccess: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onblocked: null as (() => void) | null,
        };
        queueMicrotask(() => {
          if (failOnce) {
            failOnce = false;
            const err = new Error(`VersionError opening ${name}`);
            err.name = 'VersionError';
            req.error = err;
            req.onerror?.();
            return;
          }
          const db = {
            get objectStoreNames() {
              const names = Array.from(stores.keys());
              return Object.assign(names, {
                contains: (s: string) => stores.has(s),
              });
            },
            createObjectStore: (s: string) => {
              if (!stores.has(s)) stores.set(s, []);
              return { createIndex: () => {} };
            },
            deleteObjectStore: (s: string) => {
              stores.delete(s);
            },
            transaction: (s: string) => {
              const arr = stores.get(s)!;
              const tx = {
                oncomplete: null as (() => void) | null,
                onerror: null as (() => void) | null,
                onabort: null as (() => void) | null,
                objectStore: () => ({
                  add: (rec: unknown) => {
                    arr.push({ ...(rec as Record<string, unknown>), id: arr.length + 1 });
                    queueMicrotask(() => tx.oncomplete?.());
                  },
                  getAll: () => {
                    const r = {
                      result: [...arr],
                      onsuccess: null as (() => void) | null,
                      onerror: null as (() => void) | null,
                    };
                    queueMicrotask(() => r.onsuccess?.());
                    return r;
                  },
                  clear: () => {
                    arr.length = 0;
                    queueMicrotask(() => tx.oncomplete?.());
                  },
                }),
              };
              return tx;
            },
            close: () => {},
          } as unknown as IDBDatabase;
          req.result = db;
          req.onupgradeneeded?.({ oldVersion: 0 });
          req.onsuccess?.();
        });
        return req as unknown as IDBOpenDBRequest;
      },
    } as unknown as IDBFactory;

    const store = new LogStore({ indexedDB: mockIdb });
    await store.init();
    expect(store.getDbName()).toBe('simmaster-logs');
    expect(store.isUsingIndexedDb()).toBe(true);
    expect(deletedDbs).toEqual(['simmaster-logs']);

    await store.appendBatch([
      {
        timestampMs: Date.now(),
        level: 'Info',
        category: 'Boot',
        message: 'rebuilt ok',
        fatal: false,
        sessionId: 'test-session',
      },
    ]);
    const records = await store.getAllOrdered();
    expect(records).toHaveLength(1);
    expect(records[0].message).toBe('rebuilt ok');
    store.dispose();
  });
});
