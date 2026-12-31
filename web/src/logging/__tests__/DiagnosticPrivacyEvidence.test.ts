import { describe, expect, it } from 'vitest';
import { captureZip, createLog } from './diagnosticFixture';

function excludeFromEveryFile(files: Record<string, string>, ...privateValues: string[]) {
  for (const [file, text] of Object.entries(files)) {
    for (const value of privateValues) expect(text, file).not.toContain(value);
  }
}

describe('diagnostic evidence after redaction', () => {
  it('removes only the affected multiline native entries, including SDP and private-key continuations', async () => {
    const log = createLog();
    const multiline = [
      '2027-01-01 12:00:00.000 INFO  [BOOT] launch',
      '2027-01-01 12:00:00.001 INFO  [WS] offer',
      'v=0',
      'a=ice-pwd:opaque-user-value',
      'a=mid:0',
      'unknown-continuation-value',
      '2027-01-01 12:00:00.002 INFO  [WS] -----BEGIN PRIVATE KEY-----',
      'second-sensitive-value',
      '-----END PRIVATE KEY-----',
      '2027-01-01 12:00:00.003 ERROR [SERVER] BACKEND_FAULT code=893210',
      '',
    ].join('\r\n');
    const { files, env, summary } = await captureZip(log, { engineLogText: multiline });
    excludeFromEveryFile(files, 'v=0', 'ice-pwd', 'opaque-user-value', 'a=mid:', 'unknown-continuation-value',
      'BEGIN PRIVATE', 'second-sensitive-value');
    expect(files['logs/engine.log']).toContain('INFO  [BOOT] launch');
    expect(files['logs/engine.log']).toContain('ERROR [SERVER] BACKEND_FAULT code=893210');
    expect(files['logs/engine.log'].split('\n')[3]).toContain('BACKEND_FAULT');
    expect(summary).toContain('logs/engine.log:4');
    expect(env.nativeCapture.sources[0]).toMatchObject({ source: 'engine', entries: 4, redacted: 2 });
  });

  it('retains labelled numerical codes and state while linking anonymized member and node IDs', async () => {
    const log = createLog();
    log.getPrivateLabels = () => [{ displayName: 'ready' }, { displayName: 'state' }, { displayName: 'host' }];
    const memberId = 'hidden-member-value', nodeId = 'hidden-node-value';
    const message = 'code=443322 status=ready epoch=320019 hasPassword=true GPU-179392';
    log.error('NET', message, {
      nodeId, memberId, mapByNodeId: { [nodeId]: { memberId, peerId: memberId } },
      status: 'ready', state: 'ready', localCandidateType: 'host', role: 'host',
      code: '443322', errorCode: 934823, epoch: 320019, tokenExpired: true, hasPassword: true,
      roomCode: '713956', passwordHash: 'credential-digest',
    });
    const { events, files, runtime, summary } = await captureZip(log, {
      engineLogText: `2027-01-01 12:00:00.004 INFO  [WS] memberId=${memberId} nodeId=${nodeId}\n`,
      desktopLogText: `Event for ${memberId} via ${nodeId}`,
    }, { runtimeState: { members: { [memberId]: { nodeId } }, phase: 'ready', room: { roomCode: '713956' } } });
    excludeFromEveryFile(files, memberId, nodeId, '713956', 'credential-digest');
    const { msg, ctx } = events.at(-1);
    expect(msg).toBe(message);
    expect(ctx).toMatchObject({
      status: 'ready', state: 'ready', localCandidateType: 'host', role: 'host',
      code: '443322', errorCode: 934823, epoch: 320019, tokenExpired: true, hasPassword: true,
      passwordHash: '[REDACTED]',
    });
    expect(ctx.memberId).toMatch(/^\[anon-\d+\]$/);
    expect(ctx.nodeId).toMatch(/^\[anon-\d+\]$/);
    expect(ctx.memberId).not.toBe(ctx.nodeId);
    expect(ctx.mapByNodeId[ctx.nodeId]).toEqual({ memberId: ctx.memberId, peerId: ctx.memberId });
    expect(runtime.members[ctx.memberId].nodeId).toBe(ctx.nodeId);
    expect(runtime.room.roomCode).toBe(ctx.roomCode);
    expect(files['logs/engine.log']).toContain('memberId=' + ctx.memberId + ' nodeId=' + ctx.nodeId);
    expect(files['logs/desktop.log']).toContain('Event for ' + ctx.memberId + ' via ' + ctx.nodeId);
    expect(summary).toContain(message);
  });

  it('scrubs credentials and private paths from every source while keeping source locations', async () => {
    const log = createLog();
    const text = [
      'Session failed. hasPassword=true status=online',
      'sessionSalt=sensitive-salt --password "CLI secret with spaces" --port 0',
      'passphrase="private phrase" 配对口令=口令内容',
      'file:///C:/Users/Operator_Name/WorkFolder/draw.worker.ts:12:4',
      'D:\\Other Folder\\MyPrivateProject\\bridge.cpp:83:7',
      '\\\\PrivateHost\\SharedHome\\Logs\\desktop.log',
      '/tmp/PrivateTemp/build/main.cjs:13:5',
      '../PrivateRelative/render.wgsl:16:8',
      'https://secretuser:secretpwd@localhost/health',
    ].join('\n');
    log.updateEnvironment({ gpuName: 'Test GPU', platform: '/opt/PrivatePlatform/platform.js:6:1' });
    log.log('Error', 'ENGINE', text, { contextJson: JSON.stringify({
      privateKeyJwk: { d: 'private-key-data' }, credentials: 'outside-marker',
      other: { kty: 'OKP', d: 'embedded-key-data' }, path: '/volume/PrivateBuild/build.js:2:8',
      code: 'ENGINE_TIMEOUT',
    }) });
    const native = { engineLogText: text, renderLogText: text, desktopLogText: text, mcuLogText: text };
    const { files, events } = await captureZip(log, native, {
      runtimeState: { physicsError: text },
      assetCacheSummary: {
        totalCachedBytes: 1, totalCachedFiles: 1,
        bundles: [{
          bundleId: '/tmp/PrivateBundle/cache', cachedFiles: 1, totalFiles: 1,
          cachedBytes: 1, totalBytes: 1, isComplete: true,
        }],
      },
    });
    excludeFromEveryFile(files, 'sensitive-salt', 'private phrase', 'CLI secret', '口令内容', 'Operator_Name',
      'WorkFolder', 'Other Folder', 'MyPrivateProject', 'PrivateHost', 'SharedHome', 'PrivateTemp',
      'PrivateRelative', 'secretuser', 'secretpwd', 'PrivateBuild', 'PrivatePlatform', 'PrivateBundle',
      'embedded-key-data', 'outside-marker', 'private-key-data');
    for (const file of ['logs/engine.log', 'logs/render.log', 'logs/desktop.log', 'logs/mcu.log', 'logs/frontend.log']) {
      expect(files[file]).toContain('[path]/draw.worker.ts:12:4');
      expect(files[file]).toContain('[path]/bridge.cpp:83:7');
      expect(files[file]).toContain('[path]/desktop.log');
      expect(files[file]).toContain('--port 0');
    }
    expect(events.at(-1).ctx).toMatchObject({ code: 'ENGINE_TIMEOUT', path: '[path]/build.js:2:8' });
  });

  it('keeps error-like user text inside its Markdown block', async () => {
    const log = createLog();
    log.error('RENDER', 'frame failed\n```\n## Injected section', { stack: 'trace\n````\n    at draw' });
    const { summary } = await captureZip(log);
    const first = summary.split('## First Error')[1].split('## Frequent Errors')[0];
    expect(first).toContain('`````log\n');
    expect(first).toContain('## Injected section');
    expect(first).toContain('\n`````\n');
  });

  it('redacts structured and embedded private keys without removing adjacent fault evidence', async () => {
    const log = createLog();
    const payload = 'setup {"kty":"OKP","d":"private-seed"} {"sdp":"private-offer"} ROOM-945612 GPU-734819';
    log.error('ENGINE', payload, {
      key: { kty: 'RSA', d: 'private-exponent', p: 'private-factor', dq: 'private-component' },
      code: 'KEY_INVALID', status: 'failed',
    });
    const { files, summary, events } = await captureZip(log, {
      engineLogText: '2027-01-01 12:00:00.003 ERROR [SERVER] ' + payload,
    });
    excludeFromEveryFile(files, 'private-seed', 'private-offer', 'private-exponent', 'private-factor',
      'private-component', '945612');
    expect(events.at(-1).ctx).toMatchObject({ code: 'KEY_INVALID', status: 'failed' });
    expect(files['logs/engine.log']).toContain('GPU-734819');
    expect(summary).toContain('KEY_INVALID');
  });

  it('keeps metadata between adjacent paths but drops quoted directories and a whole passphrase', async () => {
    const log = createLog();
    const message = [
      'files /Users/SecretOwner/file.wgsl:7:20 ERROR GPU-837923 and /tmp/OtherSecret/next.cpp:15',
      'dir="/Users/Private Folder Name" network=//ServerName/SharedName/secret',
      'file:///C:/Users/PrivateOwner/Program Files (x86)/PrivateProject/src.ts:16:11',
      'passphrase=several private words status=failed',
      'Room code: 982312. Error code: 172839',
    ].join('\n');
    log.error('ENGINE', message);
    const { files, events } = await captureZip(log, { desktopLogText: message });
    excludeFromEveryFile(files, 'SecretOwner', 'OtherSecret', 'Folder Name', 'ServerName', 'SharedName',
      'PrivateOwner', 'Program Files', 'PrivateProject', 'private words', '982312');
    const clean = events.at(-1).msg;
    expect(clean).toContain('[path]/file.wgsl:7:20 ERROR GPU-837923 and [path]/next.cpp:15');
    expect(clean).toContain('[path]/src.ts:16:11');
    expect(clean).toContain('passphrase=[REDACTED] status=failed');
    expect(clean).toMatch(/Room code: \[anon-\d+\]\. Error code: 172839/);
    expect(files['logs/desktop.log']).toBe(clean);
  });

  it('keeps existing anonymous IDs separate from new labels and map keys', async () => {
    const log = createLog();
    const name = 'long-private-label-'.repeat(9);
    log.warn('NET', `Node [anon-1] and ${name}`, {
      nodeId: '[anon-1]', peerId: 'private-peer', displayName: name,
      mapByNodeId: { '[anon-1]': 2, 'private-peer': 7 },
    });
    const { files, events } = await captureZip(log, {
      engineLogText: 'nodeId=[anon-1] peerId=private-peer.',
    });
    excludeFromEveryFile(files, name, 'private-peer');
    const { ctx } = events.at(-1);
    expect(ctx.nodeId).toBe('[anon-1]');
    expect(ctx.peerId).not.toBe(ctx.nodeId);
    expect(ctx.displayName).not.toBe(ctx.nodeId);
    expect(ctx.mapByNodeId).toEqual({ [ctx.nodeId]: 2, [ctx.peerId]: 7 });
    expect(files['logs/engine.log']).toBe('nodeId=[anon-1] peerId=' + ctx.peerId + '.');
  });
});
