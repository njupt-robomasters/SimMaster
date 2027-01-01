import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LogStore } from '../logDb';
import { OfflineLogger, type OfflineLoggerOptions } from '../OfflineLogger';

const loggers: OfflineLogger[] = [];

function createLogger(options: OfflineLoggerOptions = {}): OfflineLogger {
  const logger = new OfflineLogger({
    forceMemory: true,
    mirrorConsole: false,
    persistLevel: false,
    ...options,
  });
  loggers.push(logger);
  return logger;
}

/** Hold a real flush in flight while the next operation runs. */
function holdFirstBatch() {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const append = vi.spyOn(LogStore.prototype, 'appendBatch').mockReturnValueOnce(held);
  return { append, release };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const logger of loggers.splice(0)) logger.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('offline log writes', () => {
  it('counts the banner toward the batch limit and keeps the first timer deadline', async () => {
    const logger = createLogger({ maxBatchSize: 3, flushIntervalMs: 1 });
    const append = vi.spyOn(LogStore.prototype, 'appendBatch');
    logger.info('Boot', 'first');
    logger.info('Boot', 'second');
    await vi.advanceTimersByTimeAsync(0);
    expect(append.mock.calls[0][0].map(record => record.category)).toEqual(['Session', 'Boot', 'Boot']);

    logger.info('UI', 'third');
    await vi.advanceTimersByTimeAsync(9);
    logger.info('UI', 'fourth');
    expect(append).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(append.mock.calls[1][0].map(record => record.message)).toEqual(['third', 'fourth']);

    logger.info('UI', 'pending at disposal');
    logger.dispose();
    await vi.advanceTimersByTimeAsync(20);
    expect(append).toHaveBeenCalledTimes(2);
  });

  it('serializes batches and lets subsequent writes proceed after an append failure', async () => {
    const logger = createLogger();
    const { append, release } = holdFirstBatch();
    append.mockRejectedValueOnce(new Error('write failed'));
    logger.error('Engine', 'first');
    logger.error('Engine', 'second');
    logger.info('Engine', 'third');
    const drained = logger.flush();
    expect(logger.flush()).toBe(drained);
    await vi.advanceTimersByTimeAsync(0);
    expect(append).toHaveBeenCalledTimes(1);
    release();
    await drained;
    expect(append.mock.calls.map(([batch]) => batch.at(-1)?.message)).toEqual(['first', 'second', 'third']);
    expect((await logger.getRecords()).map(record => record.message)).toEqual(['third']);
  });

  it('drops pending records on clear but waits for writes already in flight', async () => {
    const logger = createLogger();
    const { append, release } = holdFirstBatch();
    const clear = vi.spyOn(LogStore.prototype, 'clear');
    logger.error('Crash', 'in flight');
    await vi.advanceTimersByTimeAsync(0);
    logger.info('UI', 'queued');
    const cleared = logger.clear();
    await vi.advanceTimersByTimeAsync(250);
    expect(clear).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledTimes(1);
    release();
    await cleared;
    expect(clear).toHaveBeenCalledOnce();
    expect(await logger.getRecords()).toEqual([]);
    logger.info('UI', 'after clear');
    expect((await logger.getRecords()).map(record => record.message)).toEqual(['after clear']);
  });

  it('uses the latest retention policy when an earlier batch reaches pruning', async () => {
    const logger = createLogger({ maxBytes: 4096, now: () => 1234 });
    const { release } = holdFirstBatch();
    const prune = vi.spyOn(LogStore.prototype, 'prune');
    logger.error('Renderer', 'x'.repeat(4096));
    await vi.advanceTimersByTimeAsync(0);
    const updated = logger.setRetentionPolicy(65_536, 14);
    expect(prune).not.toHaveBeenCalled();
    release();
    await updated;
    // Automatic pruning and the explicit policy update both use the new limits.
    expect(prune.mock.calls).toEqual([[65_536, 14, 1234], [65_536, 14, 1234]]);
  });

  it('allows listeners to flush the current record even when another listener throws', async () => {
    const logger = createLogger();
    const append = vi.spyOn(LogStore.prototype, 'appendBatch');
    logger.onRecord(() => { throw new Error('listener failed'); });
    const stop = logger.onRecord(() => { void logger.flush(); });
    logger.info('UI', 'first');
    stop();
    logger.info('UI', 'second');
    await logger.flush();
    expect(append.mock.calls.map(([batch]) => batch.map(record => record.category)))
      .toEqual([['Session'], ['UI'], ['UI']]);
  });
});

describe('browser log lifecycle', () => {
  it('flushes on page hide and hidden visibility, and isolates stale uninstall handles', () => {
    const target = new EventTarget();
    const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    vi.stubGlobal('addEventListener', target.addEventListener.bind(target));
    vi.stubGlobal('removeEventListener', target.removeEventListener.bind(target));
    vi.stubGlobal('document', page);
    const logger = createLogger();
    const flush = vi.spyOn(logger, 'flush');
    const first = logger.installGlobalErrorHooks();
    page.dispatchEvent(new Event('visibilitychange'));
    expect(flush).not.toHaveBeenCalled();
    page.visibilityState = 'hidden';
    page.dispatchEvent(new Event('visibilitychange'));
    expect(flush).toHaveBeenCalledOnce();

    first();
    const second = logger.installGlobalErrorHooks();
    first();
    expect(logger.installGlobalErrorHooks()).toBe(second);
    target.dispatchEvent(new Event('pagehide'));
    expect(flush).toHaveBeenCalledTimes(2);
    logger.dispose();
    target.dispatchEvent(new Event('pagehide'));
    page.dispatchEvent(new Event('visibilitychange'));
    expect(flush).toHaveBeenCalledTimes(2);
  });

  it('respects explicit settings and keeps updates in memory when persistence is denied', async () => {
    const getItem = vi.fn((key: string) => key === 'profile.level' ? 'Debug' : '31');
    const setItem = vi.fn(() => { throw new Error('storage denied'); });
    vi.stubGlobal('localStorage', { getItem, setItem });
    const logger = createLogger({ persistLevel: true, levelStorageKey: 'profile.level', maxBytes: 1000 });
    expect(logger.getLevel()).toBe('Debug');
    expect(logger.getMaxBytes()).toBe(1000);
    expect(logger.getRetentionDays()).toBe(31);
    logger.setLevel('Warn');
    expect(setItem).toHaveBeenCalledWith('profile.level', 'Warn');
    await logger.setRetentionPolicy(-10, 7);
    expect(await logger.getStats()).toMatchObject({ currentLevel: 'Warn', maxBytes: 0, retentionDays: 7 });
  });
});
