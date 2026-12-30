import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { OfflineLogger } from '../OfflineLogger';

const create = () => new OfflineLogger({
  forceMemory: true, mirrorConsole: false, persistLevel: false,
  buildVersion: 'v0.1.0-alpha.9',
  environment: { manifestVersion: 'assets-v2', protocolVersion: '0.13.0', cachedBundlesCount: 8, webrtcPath: 'connecting' },
});

async function exportZip(logger: OfflineLogger) {
  const result = await logger.exportDiagnosticBundle(null, { autoDownload: false });
  const zip = unzipSync(result.zipBytes);
  return {
    env: JSON.parse(strFromU8(zip['state/environment.json'])),
    cache: JSON.parse(strFromU8(zip['state/asset-cache.json'])),
    samples: JSON.parse(strFromU8(zip['state/samples.json'])),
    summary: strFromU8(zip['summary.md']),
  };
}

describe('diagnostic exports', () => {
  it('uses one cache read and differentiates unavailable, rejected, and really empty', async () => {
    const logger = create();
    expect((await exportZip(logger)).cache.status).toBe('unavailable');
    const provider = vi.fn().mockRejectedValueOnce(new Error('blocked'))
      .mockResolvedValue({ totalCachedBytes: 0, totalCachedFiles: 0, bundles: [] });
    logger.setAssetCacheSummaryProvider(provider);
    const failed = await exportZip(logger);
    expect(failed.cache.status).toBe('error');
    expect(failed.env.cachedBundlesCount).toBeNull();
    expect(failed.summary).not.toContain('0 files');
    const empty = await exportZip(logger);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(empty.cache).toMatchObject({ status: 'ok', totalCachedFiles: 0, sampledAtIso: empty.env.sampledAtIso });
    expect(empty.summary).toContain('0 bundles · 0 files · 0 B');
    expect(empty.env).toMatchObject({
      buildVersion: 'v0.1.0-alpha.9', manifestVersion: 'assets-v2', protocolVersion: '0.13.0',
      webrtcPath: 'n/a', bootId: logger.sessionId, cachedBundlesCount: 0,
    });
    expect(empty.summary).toContain(empty.env.gitSha);
    for (const value of ['v0.1.0-alpha.9', 'assets-v2', '0.13.0', logger.sessionId]) expect(empty.summary).toContain(value);
    logger.dispose();
  });

  it('relates aliases across native logs, events, runtime and summary without sharing raw labels or credentials', async () => {
    const logger = create();
    logger.warn('NET', 'Room 456789 → Tiny Pilot 1234-5678-9012 token=top-secret at 192.168.1.51');
    logger.log('Warn', 'NET', 'auth', { contextJson: JSON.stringify({
      uid: '1234-5678-9012', displayName: 'Tiny Pilot', roomCode: '456789', privateKeyB64: 'private-key-test',
      connection: { password: 'password-test', turnSecret: 'turn-secret-test', sdp: 'test-session-descriptor' },
    }) });
    const result = await logger.exportDiagnosticBundle({
      generatedAtIso: new Date().toISOString(),
      desktopLogText: 'uid=1234-5678-9012 456789 Tiny Pilot at fd00:abcd:1234::1',
      mcuLogText: '-----BEGIN PRIVATE KEY-----\nabcdefg\n-----END PRIVATE KEY-----',
      engineLogText: 'turnCredential=credential-test at 172.22.31.55',
      renderLogText: 'v=0\r\na=ice-pwd:protected-credential\r\na=mid:0',
    }, { autoDownload: false, runtimeState: { room: { roomCode: '456789', roomName: 'Test Lobby' } } });
    const zip = unzipSync(result.zipBytes);
    const all = Object.values(zip).map(file => strFromU8(file)).join('\n');
    for (const raw of [
      '456789', 'Tiny Pilot', 'Test Lobby', '1234-5678-9012', 'private-key-test', 'turn-secret-test',
      'password-test', 'top-secret', '192.168.1.51', 'fd00:abcd:1234::1', 'abcdefg', 'BEGIN PRIVATE',
      'test-session-descriptor', 'protected-credential', '172.22.31.55', 'credential-test',
    ]) expect(all).not.toContain(raw);
    const events = strFromU8(zip['events.jsonl']).trim().split('\n').map(line => JSON.parse(line));
    const labels = events.at(-1).ctx;
    expect(labels.uid).not.toBe(labels.displayName);
    expect(labels.roomCode).toBe(JSON.parse(strFromU8(zip['state/runtime-state.json'])).state.room.roomCode);
    for (const alias of [labels.roomCode, labels.displayName, labels.uid]) {
      expect(events.at(-2).msg).toContain(alias);
      expect(strFromU8(zip['logs/desktop.log'])).toContain(alias);
      expect(strFromU8(zip['summary.md'])).toContain(alias);
    }
    logger.dispose();
  });

  it('removes complete HTTP header values, tickets and pairing credentials in every export format', async () => {
    const logger = create();
    const auth = [
      'Authorization: Basic sample-secret',
      'Cookie: session=session-value; other=other-value',
      'WS ws://127.0.0.1:18740/render?ticket=sample-ticket&pairingCode=sample-pair',
      'pairingPassphrase="two words" session-token=sample-token',
    ].join('\n');
    logger.warn('ENGINE', auth, {
      ticket: 'structured-ticket', pairingCode: 'structured-code', pairingPassphrase: 'structured-pass',
      'session-token': 'structured-token', nested: { Authorization: 'Basic nested-secret' },
    });
    const bundle = await logger.exportDiagnosticBundle({
      engineLogText: auth, renderLogText: auth, mcuLogText: auth, desktopLogText: auth,
      generatedAtIso: new Date().toISOString(),
    }, { autoDownload: false, runtimeState: { error: auth } });
    const all = Object.values(unzipSync(bundle.zipBytes)).map(file => strFromU8(file)).join('\n');
    for (const secret of [
      'sample-secret', 'session-value', 'other-value', 'sample-ticket', 'sample-pair', 'two words',
      'sample-token', 'structured-ticket', 'structured-code', 'structured-pass', 'structured-token', 'nested-secret',
    ]) expect(all).not.toContain(secret);
    logger.dispose();
  });

  it('bounds frame samples, records faults and attributes link statistics to the live generation', async () => {
    const logger = create();
    logger.samples.beginBackend('three-webgpu', 1);
    logger.samples.getLinkSample = () => ({
      signaling: 1, transport: 'webrtc-public', forwarded: 7, droppedNoRoute: 0,
      peers: [{ channelsOpen: 4, localCandidates: { host: 1 }, remoteCandidates: { host: 2 },
        route: 'lan-direct', rttMs: 4, relayOnly: false }],
    });
    for (let i = 1; i <= 70_001; i += 20) logger.samples.frame(i);
    logger.error('RENDER', 'device lost');
    logger.samples.beginBackend('three-webgl2', 71_000);
    const { samples } = await exportZip(logger);
    expect(samples.recent).toHaveLength(60);
    expect(samples.recent.at(-1)).toMatchObject({ generation: 1, frameP95Ms: 20 });
    expect(samples.current).toMatchObject({ generation: 2, backend: 'three-webgl2', link: { forwarded: 7 } });
    expect(samples.current.link.peers[0]).toMatchObject({ route: 'lan-direct', channelsOpen: 4 });
    expect(samples.faults[0]).toMatchObject({ generation: 1, category: 'RENDER' });
    logger.dispose();
  });
});
