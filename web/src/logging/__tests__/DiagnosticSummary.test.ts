import { describe, expect, it, vi } from 'vitest';
import type { LogRecord } from '@/contracts';
import { LogStore } from '../logDb';
import { START, captureZip, createLog } from './diagnosticFixture';

describe('diagnostic summary', () => {
  it('reports the first error and ranks repetitions with readable nested stacks, codes and evidence', async () => {
    const log = createLog();
    log.warn('BOOT', 'recoverable warning');
    const cause = new Error('device reset');
    cause.stack = 'Error: device reset\n    at submit (/opt/simmaster/private-path/submit.ts:10:2)';
    const error = Object.assign(new Error('frame rejected', { cause }), { code: 'GPU_LOST', revision: 7 });
    error.stack = 'Error: frame rejected\n    at draw (file:///Users/PrivateName/repo/frame.ts:42:9)';
    for (let i = 1; i <= 3; i++) log.error('RENDER', 'draw attempt ' + i, error);
    log.error('RENDER', 'separate fault', { code: 'GPU_MEMORY' });
    log.error('NET', 'bad response', { code: 'NET_INVALID', state: 'closed', extra: { frame: 2 } });
    log.error('NET', 'bad response', { code: 'NET_INVALID' });
    const { summary, files } = await captureZip(log, undefined, { runtimeState: {
      activeRenderBackendId: 'three-webgpu', renderPreset: 'high',
      render: {
        backendId: 'three-webgl2', backendBadge: 'WebGL2', contextRevision: 3, gpuName: 'Second GPU',
        fps: 58, frameTimeMs: 17.24, renderWorkMs: 3, gpuUtilizationPct: 23.1,
      },
    } });
    expect(Object.keys(files)[0]).toBe('SUMMARY.md');
    expect(summary).toContain('**6 Error**');
    expect(summary).toContain('**1 Warn**');
    expect(summary).toContain('three-webgpu');
    expect(summary).toContain('WebGL2 · three-webgl2 · Second GPU · revision 3');
    expect(summary).toContain('58 FPS · 17.24 ms/frame · 3.00 ms work · 23.1% GPU');
    const first = summary.split('## First Error')[1].split('## Frequent Errors')[0];
    expect(first).toContain('events.jsonl:3');
    expect(first).toContain('draw attempt 1');
    expect(first).toContain('"revision": 7');
    expect(first).toContain('Error: frame rejected\n    at draw ([path]/frame.ts:42:9)');
    expect(first).toContain('Error: device reset\n    at submit ([path]/submit.ts:10:2)');
    const groups = summary.split('## Frequent Errors')[1].split('## Lifecycle Timeline')[0];
    expect(groups).toContain('| 3 | Error | frontend | RENDER | GPU_LOST |');
    expect(groups).toContain('| 2 | Error | frontend | NET | NET_INVALID |');
    expect(groups).toContain('| frontend | RENDER | 0 | 4 | 0 |');
    expect(groups).toContain('| frontend | BOOT | 0 | 0 | 1 |');
    expect(groups.indexOf('GPU_LOST')).toBeLessThan(groups.indexOf('NET_INVALID'));
    expect(groups).toContain('"frame": 2');
    expect(groups).not.toContain('GPU_MEMORY');
    for (const text of Object.values(files)) expect(text).not.toMatch(/PrivateName|private-path/);
  });

  it('keeps cross-component lifecycle events and ICE types despite a signaling burst', async () => {
    const log = createLog();
    log.info('BOOT', 'SimMaster runtime starting');
    log.userAction('arena.enter', { arenaId: 'arena-7' });
    log.info('RENDER', 'Presented WebGPU');
    log.warn('RENDER', 'WebGL fallback', { from: 'three-webgpu', to: 'three-webgl2', reason: 'device lost' });
    log.userAction('room.join', { roomCode: '739182' });
    log.info('NET', 'MQTT #1 ready');
    log.info('NET', 'PC path relay', { localCandidateType: 'host', remoteCandidateType: 'relay', epoch: 7 });
    log.info('NET', 'WELCOME', { epoch: 7, phase: 'joined' });
    log.info('NET', 'Follow host', { fromEpoch: 7, epoch: 8, reason: 'reclaimed' });
    log.info('NET', 'PC closed', { reason: 'host departed' });
    log.info('ENGINE', 'Engine connection', { phase: 'connected', mode: 'local' });
    log.info('MCU', 'Starting MCU HIL');
    for (let i = 0; i < 60; i++) log.warn('NET', 'MQTT offline', { reason: 'network', silentMs: i });
    const { summary } = await captureZip(log, {
      mcuLogText: '2027-01-01 12:00:00.300 INFO  [MCU] HIL stopped reason=request\n',
    });
    const timeline = summary.split('## Lifecycle Timeline')[1].split('## Native Log Capture')[0];
    let at = 0;
    for (const value of [
      'SimMaster runtime starting', 'arena.enter', 'Presented WebGPU', 'WebGL fallback', 'device lost',
      'room.join', 'MQTT #1 ready', 'PC path relay', '"localCandidateType":"host"', '"remoteCandidateType":"relay"',
      'WELCOME', 'Follow host', '"fromEpoch":7,"epoch":8', 'PC closed', 'host departed',
      'Engine connection', 'Starting MCU HIL', 'MQTT offline', 'HIL stopped reason=request', 'logs/mcu.log:1',
    ]) {
      const pos = timeline.indexOf(value, at);
      expect(pos, value).toBeGreaterThanOrEqual(at);
      at = pos + value.length;
    }
    expect(timeline).toContain('Showing');
    expect(timeline).not.toContain('739182');
    expect(timeline.match(/MQTT offline/g)!.length).toBeLessThan(15);
  });

  it('separates previous-boot failures and derives records and storage counts from one snapshot', async () => {
    const log = createLog();
    const earlier: LogRecord = {
      sessionId: 'previous-boot', timestampMs: START - 1000, level: 'Error', category: 'RENDER',
      message: 'previous failure', contextJson: JSON.stringify({ code: 'PREVIOUS_FAULT' }),
    };
    const current: LogRecord = { ...earlier, sessionId: log.sessionId, timestampMs: START,
      level: 'Info', category: 'BOOT', message: 'ready', contextJson: undefined };
    const read = vi.spyOn(LogStore.prototype, 'readOrdered')
      .mockResolvedValueOnce({ records: [earlier, current], source: 'indexeddb' })
      .mockResolvedValueOnce({ records: [earlier, current, current], source: 'indexeddb' });
    const { summary, env, events, recordCount } = await captureZip(log);
    expect(read).toHaveBeenCalledOnce();
    expect(recordCount).toBe(2);
    expect(events).toHaveLength(recordCount);
    expect(env.storageStats.totalRecords).toBe(recordCount);
    expect(summary).toContain('**0 Error**');
    expect(summary.split('## Previous Frontend Failure')[0]).not.toContain('previous failure');
    expect(summary.split('## Previous Frontend Failure')[1]).toContain('previous-boot · events.jsonl:1');
    expect(summary).toContain('PREVIOUS_FAULT');
  });

  it('attributes a native-only fault and retains its full multiline stack and source line', async () => {
    const log = createLog();
    log.info('BOOT', 'No frontend error');
    const { env, summary, files } = await captureZip(log, {
      engineLogText: [
        '2027-01-01 12:00:00.001 INFO  [SERVER] engine running',
        '2027-01-01 12:00:00.002 ERROR [WS] HANDLER_ERROR failure',
        '    at parse (/home/SecretName/project/channel.cpp:21:12)',
        '2027-01-01 12:00:00.004 ERROR [WS] HANDLER_ERROR failure',
        '',
      ].join('\n'),
      renderLogText: '2027-01-01 12:00:00.003 WARN  [RENDER] slow startup\n',
      capture: { truncated: ['render'], desktopReadErrors: 2, engineWriteErrors: 1 },
    });
    expect(summary).toContain('**2 Error**, **1 Warn**');
    expect(summary).toContain('logs/engine.log:2');
    expect(summary).toContain('    at parse ([path]/channel.cpp:21:12)');
    expect(summary).toContain('| 2 | Error | engine | WS | HANDLER_ERROR |');
    expect(summary).toContain('| render | available | 1 | 0 | yes |');
    expect(summary).toContain('Desktop file read failures — 2');
    expect(summary).toContain('Engine file write failures — 1');
    expect(env.nativeCapture).toMatchObject({ status: 'partial', desktopReadErrors: 2, engineWriteErrors: 1 });
    expect(files['logs/engine.log']).not.toContain('SecretName');
  });

  it('distinguishes empty and unparsed native replies from missing captures', async () => {
    const log = createLog();
    const empty = await captureZip(log, {});
    expect(empty.env.localEngineAttached).toBe(false);
    expect(empty.env.nativeCapture.status).toBe('empty');
    expect(empty.summary).toContain('engine responded with no log records');
    const legacyText = await captureZip(log, { engineLogText: 'no severity marker' });
    expect(legacyText.summary).toContain('| engine | unparsed | 0 | 0 | no |');
    expect(legacyText.files['logs/engine.log']).toBe('no severity marker');
    const missing = await captureZip(log);
    expect(missing.env.nativeCapture.status).toBe('unavailable');
    expect(missing.files['logs/engine.log']).toBeUndefined();
  });

  it('flags an incomplete frontend read and level filtering even when no issues survived', async () => {
    const log = createLog();
    log.setLevel('Error');
    vi.spyOn(LogStore.prototype, 'readOrdered').mockResolvedValue({ records: [], source: 'read-error' });
    const { summary, env } = await captureZip(log);
    expect(env.frontendStorage).toBe('read-error');
    expect(summary).toContain('IndexedDB read failed');
    expect(summary).toContain('Info-level lifecycle events may be missing');
  });

  it('keeps the frontend stack visible when an engine error happened earlier', async () => {
    const log = createLog();
    log.error('RENDER', 'present failed', { stack: 'Error: present failed\n    at submit (frame.ts:1:2)' });
    const { summary } = await captureZip(log, {
      engineLogText: '2027-01-01 11:59:59.000 ERROR [WS] preexisting error\n',
    });
    const first = summary.split('## First Error')[1].split('## Frequent Errors')[0];
    expect(first).toContain('**engine** · `logs/engine.log:1`');
    expect(first).toContain('**frontend** · `events.jsonl:2`');
    expect(first.indexOf('preexisting error')).toBeLessThan(first.indexOf('present failed'));
    expect(first).toContain('Error: present failed\n    at submit (frame.ts:1:2)');
  });

  it('uses the real render stderr header and only the sanitized GPU and driver report', async () => {
    const log = createLog();
    const { files, env, summary } = await captureZip(log, {
      renderLogText: [
        '2027-01-01 12:00:00.001 INFO  [RENDER] SIMMASTER_GRAPHICS {"gpu":"Test Adapter","driver":"556677","extra":"host-private"}',
        '2027-01-01 12:00:00.002 INFO  [RENDER] configured threshold=ERROR',
        '2027-01-01 12:00:00.006 INFO  [RENDER] 2027-01-01 12:00:00.003 ERROR [FATAL] [RENDER] version=v1 device lost',
        '2027-01-01 12:00:00.010 ERROR [RENDER] [FATAL] Unhandled exception: driver failed',
        '',
      ].join('\n'),
    });
    expect(summary).toContain('**2 Fatal**, **0 Error**');
    expect(summary).toContain('2027-01-01 12:00:00.003 · logs/render.log:3');
    expect(summary).toContain('| Native GPU | Test Adapter |');
    expect(summary).toContain('| Native driver | 556677 |');
    expect(env.nativeCapture.graphics).toEqual({ gpu: 'Test Adapter', driver: '556677' });
    for (const text of Object.values(files)) expect(text).not.toContain('host-private');
  });
});
