import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import type { AssetCacheSummary, EngineLogsBundleResp } from '@/contracts';
import {
  clampLogMaxMb,
  clampLogRetentionDays,
  DEFAULT_LOG_MAX_BYTES,
  DEFAULT_LOG_RETENTION_DAYS,
  formatLogEventJsonLine,
  formatLogLine,
  LEGACY_LOG_LEVEL_STORAGE_KEY,
  LOG_LEVEL_STORAGE_KEY,
  LOG_MAX_BYTES_STORAGE_KEY,
  LOG_RETENTION_DAYS_STORAGE_KEY,
  OfflineLogger,
} from '../OfflineLogger';
import { APP_BUILD_VERSION } from '@/version';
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
    const fatalLine = formatLogLine(fatalRec!);
    expect(fatalLine).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} ERROR \[FATAL\] \[WebGL\] context lost permanently$/);
    expect(fatalLine).not.toContain('[SimMaster]');

    const infoRec = records.find((r) => r.category === 'Boot')!;
    expect(formatLogLine(infoRec)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} INFO  \[Boot\] app started$/);
    const warnRec = records.find((r) => r.category === 'Assets')!;
    expect(formatLogLine(warnRec)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} WARN  \[Assets\] slow download$/);
    const errRec = records.find((r) => r.category === 'Physics')!;
    expect(formatLogLine(errRec)).toContain('ERROR [Physics] step error | {"dt":0.002}');

    // Switching level to Debug starts capturing Debug records.
    logger.setLevel('Debug');
    logger.debug('Net', 'debug now enabled');
    const updated = await logger.getRecords();
    const dbgRec = updated.find((r) => r.category === 'Net' && r.message === 'debug now enabled');
    expect(dbgRec).toBeDefined();
    expect(formatLogLine(dbgRec!)).toMatch(/DEBUG \[Net\] debug now enabled$/);

    // Defaults aligned: 10 MB, 7 days, real APP_BUILD_VERSION
    expect(DEFAULT_LOG_MAX_BYTES).toBe(10 * 1024 * 1024);
    expect(DEFAULT_LOG_RETENTION_DAYS).toBe(7);
    expect(logger.getMaxBytes()).toBe(10 * 1024 * 1024);
    expect(logger.getRetentionDays()).toBe(7);
    expect(logger.getEnvironment().buildVersion).toBe(APP_BUILD_VERSION);
    expect(clampLogRetentionDays(0)).toBe(1);
    expect(clampLogRetentionDays(999)).toBe(365);
    expect(clampLogRetentionDays(Number.NaN)).toBe(7);
    expect(clampLogMaxMb(0)).toBe(1);
    expect(clampLogMaxMb(2048)).toBe(1024);
    expect(clampLogMaxMb(Number.NaN)).toBe(10);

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

  it('exports AI-friendly pure Web ZIP and merged Local Engine ZIP with SUMMARY.md, events.jsonl, logs/*, and redacted state/*', async () => {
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
      buildVersion: '0.1.0',
      forceMemory: true,
      persistLevel: false,
      mirrorConsole: false,
      getAssetCacheSummary: async () => mockCacheSummary,
      getRuntimeState: () => ({
        screen: 'arena',
        arenaId: 'rmuc2027_7v7',
        venueId: 'shenzhen_bay_sports_center_gymnasium',
        selectedProfileId: 'wheel_leg',
        selectedTeam: 'red',
        selectedRobotId: 3,
        controlSource: 'direct',
        cameraMode: 1,
        renderPreset: 'high',
        matchStage: 'InProgress',
        matchTimeRemainingSec: 185,
        room: {
          roomCode: '654321',
          format: '7V7',
          memberCount: 4,
          hasPassword: true,
        },
        // Deliberately inject secrets to verify strict redaction
        privateKeyB64: 'super-secret-private-key',
        identityCode: '-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----',
        password: 'room-password-123',
        token: 'bearer-tok-999',
      }),
      environment: {
        platform: 'Win32',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0',
        isSecureContext: true,
        renderBackend: 'three-webgl2',
        gpuName: 'NVIDIA RTX 4090',
        sessionMode: 'standalone',
        connectionPath: 'none',
        cachedBundlesCount: 1,
      },
      now: () => Date.UTC(2026, 11, 25, 17, 40, 12),
    });

    logger.info('Boot', 'ready for export');
    // Log 35 user actions (with sensitive keys on one) and 25 warns/errors to verify tail-30 / tail-20 slicing + redaction
    for (let i = 1; i <= 35; i += 1) {
      logger.userAction(`action.${i}`, {
        step: i,
        hasPassword: true,
        password: `pw-${i}`,
        pem: '-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----',
      });
    }
    for (let i = 1; i <= 24; i += 1) {
      logger.warn('Assets', `warn-item-${i}`);
    }
    logger.fatal('Render', 'simulated fatal');

    // Pure Web export
    const webBundle = await logger.exportDiagnosticBundle(null, { autoDownload: false });
    expect(webBundle.fileName).toMatch(/^SimMaster-diag-\d{8}-\d{6}\.zip$/);
    expect(webBundle.includedFiles).toEqual([
      'SUMMARY.md',
      'events.jsonl',
      'logs/frontend.log',
      'state/environment.json',
      'state/runtime-state.json',
      'state/asset-cache.json',
      'state/samples.json',
    ]);

    const webZip = unzipSync(webBundle.zipBytes);
    const summaryMd = strFromU8(webZip['SUMMARY.md']);
    expect(summaryMd).toContain('# SimMaster Diagnostic Summary');
    expect(summaryMd).toContain('NVIDIA RTX 4090');
    expect(summaryMd).toContain('Chrome 134');
    expect(summaryMd).toContain('rmuc2027_7v7 / shenzhen_bay_sports_center_gymnasium');
    expect(summaryMd).toContain('code=[anon-1] (4 members');
    expect(summaryMd).toContain('Recent Errors & Warnings (Last 20)');
    expect(summaryMd).toContain('ERROR [FATAL] [Render] simulated fatal');
    expect(summaryMd).toContain('warn-item-24');
    expect(summaryMd).not.toContain('warn-item-1\n');
    expect(summaryMd).toContain('Recent User Actions (Last 30)');
    expect(summaryMd).toContain('INFO  [USER] action.35');
    expect(summaryMd).not.toContain('INFO  [USER] action.1 ');
    // Zero secret leakage across summary, jsonl, text log, and runtime-state.json
    expect(summaryMd).not.toContain('super-secret-private-key');
    expect(summaryMd).not.toContain('room-password-123');
    expect(summaryMd).not.toContain('BEGIN PRIVATE KEY');
    expect(summaryMd).not.toContain('pw-35');

    const eventsJsonl = strFromU8(webZip['events.jsonl']).trim().split('\n');
    expect(eventsJsonl.length).toBeGreaterThanOrEqual(61);
    const parsedEvents = eventsJsonl.map((line) => JSON.parse(line));
    const lastUserEvent = parsedEvents.filter((e) => e.cat === 'USER').at(-1);
    expect(lastUserEvent.lvl).toBe('INFO');
    expect(lastUserEvent.msg).toBe('action.35');
    expect(lastUserEvent.ctx.step).toBe(35);
    expect(lastUserEvent.ctx.hasPassword).toBe(true);
    expect(lastUserEvent.ctx.password).toBe('[REDACTED]');
    expect(lastUserEvent.ctx.pem).toBe('[REDACTED]');

    const fatalEvent = parsedEvents.find((e) => e.fatal === true);
    expect(fatalEvent).toMatchObject({ lvl: 'ERROR', fatal: true, cat: 'Render', msg: 'simulated fatal' });
    expect(() => JSON.parse(formatLogEventJsonLine({
      timestampMs: 1_766_680_000_000,
      level: 'Info',
      category: 'USER',
      message: 'ping',
      sessionId: 's',
    }))).not.toThrow();

    const frontendLog = strFromU8(webZip['logs/frontend.log']);
    expect(frontendLog).toContain('SimMaster v0.1.0 Diagnostic Log');
    expect(frontendLog).toContain('gpu=NVIDIA RTX 4090');
    expect(frontendLog).toContain('ERROR [FATAL] [Render] simulated fatal');
    expect(frontendLog).not.toContain('[SimMaster]');

    const envJson = JSON.parse(strFromU8(webZip['state/environment.json']));
    expect(envJson.localEngineAttached).toBe(false);
    expect(envJson.cachedBundlesCount).toBe(1);
    expect(envJson.browser).toBe('Chrome 134.0');

    const runtimeStateText = strFromU8(webZip['state/runtime-state.json']);
    expect(runtimeStateText).not.toContain('super-secret-private-key');
    expect(runtimeStateText).not.toContain('room-password-123');
    expect(runtimeStateText).not.toContain('bearer-tok-999');
    expect(runtimeStateText).not.toContain('BEGIN PRIVATE KEY');
    const runtimeStateJson = JSON.parse(runtimeStateText);
    expect(runtimeStateJson.state.screen).toBe('arena');
    expect(runtimeStateJson.state.room.hasPassword).toBe(true);
    expect(runtimeStateJson.state.privateKeyB64).toBe('[REDACTED]');
    expect(runtimeStateJson.state.password).toBe('[REDACTED]');

    // Merged Local Engine export (with Electron desktop.log attached)
    const backendLogs: EngineLogsBundleResp = {
      engineLogText: '2026-12-25 17:40:12.000 INFO  [BOOT] SimMaster.Engine online\n',
      mcuLogText: '2026-12-25 17:40:12.000 INFO  [QEMU] QEMU 9.2.4 booted\n',
      renderLogText: '2026-12-25 17:40:12.000 INFO  [RENDER] Render D3D12 initialized\n',
      desktopLogText: '2026-12-25 17:40:11.500 INFO  [DESKTOP] Spawning SimMaster.Engine\n',
      generatedAtIso: '2026-12-25T17:40:12.000Z',
    };

    const mergedBundle = await logger.exportDiagnosticBundle(backendLogs, { autoDownload: false });
    expect(mergedBundle.includedFiles).toEqual([
      'SUMMARY.md',
      'events.jsonl',
      'logs/frontend.log',
      'logs/engine.log',
      'logs/render.log',
      'logs/mcu.log',
      'logs/desktop.log',
      'state/environment.json',
      'state/runtime-state.json',
      'state/asset-cache.json',
      'state/samples.json',
    ]);

    const mergedZip = unzipSync(mergedBundle.zipBytes);
    expect(strFromU8(mergedZip['logs/engine.log'])).toContain('SimMaster.Engine online');
    expect(strFromU8(mergedZip['logs/mcu.log'])).toContain('QEMU 9.2.4 booted');
    expect(strFromU8(mergedZip['logs/render.log'])).toContain('Render D3D12 initialized');
    expect(strFromU8(mergedZip['logs/desktop.log'])).toContain('Spawning SimMaster.Engine');

    // Standalone engine export without desktop.log omits logs/desktop.log cleanly
    const standaloneEngineBundle = await logger.exportDiagnosticBundle(
      { ...backendLogs, desktopLogText: '' },
      { autoDownload: false },
    );
    expect(standaloneEngineBundle.includedFiles).not.toContain('logs/desktop.log');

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
      target.addEventListener('webglcontextlost', event => event.preventDefault(), { once: true });
      target.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
      target.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
      await new Promise(resolve => setTimeout(resolve, 0));

      const records = await logger.getRecords();
      expect(records.some((r) => r.fatal && r.category === 'WindowError' && r.message.includes('boom'))).toBe(true);
      expect(records.some((r) => r.level === 'Error' && r.category === 'UnhandledRejection' && r.message.includes('async boom'))).toBe(true);
      expect(records.filter(r => r.fatal && r.category === 'WebGL')).toHaveLength(2);
      expect(records.filter(r => r.level === 'Warn' && r.category === 'WebGL')).toHaveLength(1);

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

  it('prunes IDB and memory fallback records separately without ID collision after QuotaExceededError', async () => {
    const idbRows = new Map<number, Record<string, unknown>>();
    let nextId = 1;
    let simulateQuotaExceeded = false;
    let failRead = false;

    const mockIdb = {
      deleteDatabase() {
        idbRows.clear();
        const req = {
          onsuccess: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onblocked: null as (() => void) | null,
        };
        queueMicrotask(() => req.onsuccess?.());
        return req as unknown as IDBOpenDBRequest;
      },
      open() {
        const req = {
          result: null as unknown as IDBDatabase,
          error: null as Error | null,
          onupgradeneeded: null as ((ev: { oldVersion: number }) => void) | null,
          onsuccess: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onblocked: null as (() => void) | null,
        };
        queueMicrotask(() => {
          const storeNames = ['records'];
          const db = {
            objectStoreNames: Object.assign(storeNames, {
              contains: (s: string) => s === 'records',
            }),
            createObjectStore: () => ({ createIndex: () => {} }),
            deleteObjectStore: () => {},
            transaction: () => {
              const tx = {
                oncomplete: null as (() => void) | null,
                onerror: null as (() => void) | null,
                onabort: null as (() => void) | null,
                error: null as Error | null,
                objectStore: () => ({
                  add: (rec: unknown) => {
                    if (simulateQuotaExceeded) {
                      const err = new Error('QuotaExceededError');
                      err.name = 'QuotaExceededError';
                      tx.error = err;
                      queueMicrotask(() => tx.onerror?.());
                      return;
                    }
                    const id = nextId++;
                    idbRows.set(id, { ...(rec as Record<string, unknown>), id });
                    queueMicrotask(() => tx.oncomplete?.());
                  },
                  getAll: () => {
                    if (failRead) throw new Error('IndexedDB read failed');
                    const r = {
                      result: Array.from(idbRows.values()),
                      onsuccess: null as (() => void) | null,
                      onerror: null as (() => void) | null,
                    };
                    queueMicrotask(() => r.onsuccess?.());
                    return r;
                  },
                  delete: (id: number) => {
                    idbRows.delete(id);
                    queueMicrotask(() => tx.oncomplete?.());
                  },
                  clear: () => {
                    idbRows.clear();
                    queueMicrotask(() => tx.oncomplete?.());
                  },
                }),
              };
              return tx;
            },
            close: () => {},
          } as unknown as IDBDatabase;
          req.result = db;
          req.onsuccess?.();
        });
        return req as unknown as IDBOpenDBRequest;
      },
    } as unknown as IDBFactory;

    const store = new LogStore({ indexedDB: mockIdb });
    await store.init();
    const baseMs = 1_766_680_000_000;

    // 1) Write two older entries to IDB -> assigned IDB autoIncrement IDs 1 and 2
    await store.appendBatch([
      {
        timestampMs: baseMs,
        level: 'Info',
        category: 'IDB',
        message: `old-idb-1-${'a'.repeat(160)}`,
        sessionId: 's1',
      },
      {
        timestampMs: baseMs + 1000,
        level: 'Info',
        category: 'IDB',
        message: `old-idb-2-${'b'.repeat(160)}`,
        sessionId: 's1',
      },
    ]);

    // 2) Simulate QuotaExceededError -> newer entries fall back to memory with nextMemId 1 and 2 (colliding IDs!)
    simulateQuotaExceeded = true;
    await store.appendBatch([
      {
        timestampMs: baseMs + 2000,
        level: 'Error',
        fatal: true,
        category: 'MEM',
        message: `new-mem-1-${'c'.repeat(100)}`,
        sessionId: 's1',
      },
      {
        timestampMs: baseMs + 3000,
        level: 'Error',
        fatal: true,
        category: 'MEM',
        message: `new-mem-2-${'d'.repeat(100)}`,
        sessionId: 's1',
      },
    ]);

    const mixed = await store.snapshot(4096, 7, 'Info');
    expect(mixed.source).toBe('mixed');
    expect(mixed.stats.totalRecords).toBe(4);
    failRead = true;
    const incomplete = await store.snapshot(4096, 7, 'Info');
    expect(incomplete.source).toBe('read-error');
    expect(incomplete.records.map(record => record.category)).toEqual(['MEM', 'MEM']);
    failRead = false;

    // 3) Prune to a tight byte cap that drops ONLY the 2 older IDB records (IDs 1 & 2)
    //    and MUST keep BOTH newer memory fallback records (which ALSO have IDs 1 & 2)!
    const res = await store.prune(450, 7, baseMs + 5000);
    expect(res.removed).toBe(2);
    expect(res.totalRecords).toBe(2);

    const surviving = await store.getAllOrdered();
    expect(surviving.map((r) => r.category)).toEqual(['MEM', 'MEM']);
    expect(surviving.map((r) => r.message.slice(0, 9))).toEqual(['new-mem-1', 'new-mem-2']);
    expect(idbRows.size).toBe(0);

    store.dispose();
  });

  it('handles circular/BigInt context, oversized message truncation, NaN timestamps, legacy level key migration, and automatic rolling flush prune', async () => {
    const storageData = new Map<string, string>([
      [LEGACY_LOG_LEVEL_STORAGE_KEY, 'Debug'],
    ]);
    const g = globalThis as unknown as { localStorage?: Storage };
    const origStorage = g.localStorage;
    g.localStorage = {
      getItem: (k: string) => storageData.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageData.set(k, v);
      },
      removeItem: (k: string) => {
        storageData.delete(k);
      },
      clear: () => storageData.clear(),
      key: () => null,
      length: 0,
    } as Storage;

    try {
      const logger = new OfflineLogger({
        forceMemory: true,
        persistLevel: true,
        mirrorConsole: false,
        maxBytes: 128 * 1024,
        retentionDays: 7,
      });

      // Silent legacy key migration from simmaster.log.level.v1 -> simmaster.log.level
      expect(logger.getLevel()).toBe('Debug');
      expect(storageData.get(LOG_LEVEL_STORAGE_KEY)).toBe('Debug');
      expect(storageData.has(LEGACY_LOG_LEVEL_STORAGE_KEY)).toBe(false);

      // Circular object + BigInt + Error + oversized message
      const circular: Record<string, unknown> = { big: 12345678901234567890n };
      circular.self = circular;
      logger.error('Diag', 'M'.repeat(40_000), circular);
      logger.log('Warn', 'Clock', 'nan timestamp check', { timestampMs: Number.NaN });

      // Export must succeed cleanly without throwing JSON errors
      const exported = await logger.exportDiagnosticBundle(null, { autoDownload: false });
      const zip = unzipSync(exported.zipBytes);
      const frontendLog = strFromU8(zip['logs/frontend.log']);
      expect(frontendLog).toContain('[Circular]');
      expect(frontendLog).toContain('12345678901234567890');
      expect(frontendLog).toContain('truncated');
      expect(() => JSON.parse(strFromU8(zip['state/environment.json']))).not.toThrow();

      // Automatic rolling prune triggers during flush without calling pruneNow() once bytesSincePrune >= 4096 B
      const tightLogger = new OfflineLogger({
        forceMemory: true,
        persistLevel: false,
        mirrorConsole: false,
        maxBytes: 4096,
        retentionDays: 7,
      });
      const baseMs = 1_766_680_000_000;
      for (let i = 0; i < 30; i += 1) {
        tightLogger.log('Info', 'Burst', `burst-${i}-${'z'.repeat(200)}`, {
          timestampMs: baseMs + i * 100,
        });
      }
      await tightLogger.flush();
      const statsAfterBurst = await tightLogger.getStats();
      expect(statsAfterBurst.estimatedBytes).toBeLessThanOrEqual(4096);

      // Configurable 10 MB rolling retention policy
      await tightLogger.setRetentionPolicy(10 * 1024 * 1024, 7);
      const policyStats = await tightLogger.getStats();
      expect(policyStats.maxBytes).toBe(10 * 1024 * 1024);

      // Persistence of editable retentionDays & maxBytes across restarts
      const persistedLogger = new OfflineLogger({
        forceMemory: true,
        persistLevel: true,
        mirrorConsole: false,
      });
      await persistedLogger.setRetentionDays(30);
      await persistedLogger.setMaxBytes(100 * 1024 * 1024);
      expect(storageData.get(LOG_RETENTION_DAYS_STORAGE_KEY)).toBe('30');
      expect(storageData.get(LOG_MAX_BYTES_STORAGE_KEY)).toBe(String(100 * 1024 * 1024));

      const reloadedLogger = new OfflineLogger({
        forceMemory: true,
        persistLevel: true,
        mirrorConsole: false,
      });
      expect(reloadedLogger.getRetentionDays()).toBe(30);
      expect(reloadedLogger.getMaxBytes()).toBe(100 * 1024 * 1024);

      reloadedLogger.dispose();
      persistedLogger.dispose();
      tightLogger.dispose();
      logger.dispose();
    } finally {
      if (origStorage === undefined) delete g.localStorage;
      else g.localStorage = origStorage;
    }
  });
});
