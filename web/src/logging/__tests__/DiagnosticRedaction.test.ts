import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { OfflineLogger } from '../OfflineLogger';

function logger() {
  return new OfflineLogger({
    forceMemory: true, mirrorConsole: false, persistLevel: false,
    environment: { platform: 'Darwin', gpuName: 'Apple M4', userAgent: 'Test Camera 10.0.0' },
  });
}

async function unpack(log: OfflineLogger, text = '') {
  const result = await log.exportDiagnosticBundle({
    engineLogText: text, renderLogText: text, mcuLogText: text, desktopLogText: text,
    generatedAtIso: new Date().toISOString(),
  }, { autoDownload: false, runtimeState: { physicsError: text } });
  const files = unzipSync(result.zipBytes);
  const read = (name: string) => strFromU8(files[name]);
  return {
    read,
    all: Object.keys(files).map(read).join('\n'),
    events: read('events.jsonl').trim().split('\n').map(line => JSON.parse(line)),
  };
}

describe('privacy across diagnostic ZIP members', () => {
  it('removes engine handshake credentials, pairing codes, launch arguments and home directories', async () => {
    const log = logger();
    try {
      const token = 'F'.repeat(64), code = 'B'.repeat(64);
      const text = [
        'Sec-WebSocket-Protocol: simmaster, auth.' + token,
        'protocols=["simmaster","auth.' + code + '"]',
        'LAN 192.168.10.3:18740 · Pairing code: ' + code,
        'render --session-token ' + token + ' --port 0',
        'argv: ["--session-token","cli-json-value"]',
        'Open /Users/LocalTestUser/Library/SimMaster, /home/LocalLinuxUser/bin/render',
        'Windows C:\\Users\\Local Test User\\Engine\\logs\\engine.log',
      ].join('\n');
      log.warn('ENGINE', text, {
        headers: { 'Sec-WebSocket-Protocol': 'unsafe-header' },
        'pairing code': 'structured-code',
        path: '/Users/LocalTestUser/project/backend',
      });
      const { all, read } = await unpack(log, text);
      for (const raw of [token, code, 'unsafe-header', 'structured-code', 'cli-json-value',
        '192.168.10.3', 'LocalTestUser', 'Local Test User', 'LocalLinuxUser']) {
        expect(all).not.toContain(raw);
      }
      for (const name of ['logs/engine.log', 'logs/render.log', 'logs/mcu.log', 'logs/desktop.log']) {
        const output = read(name);
        expect(output).toContain('engine.log');
        expect(output).toContain('--port 0');
      }
    } finally {
      log.dispose();
    }
  });

  it('strips Render Protocol v2 tickets and HTTP asset sessions from headers and structured logs', async () => {
    const log = logger();
    try {
      const client = 'AC'.repeat(16), ticket = 'DE'.repeat(32);
      const text = [
        'X-SimMaster-Client: ' + client,
        'protocols=["simmaster-render-v2","ticket.' + ticket + '"]',
        'assetSession=' + client,
        JSON.stringify({ 'X-SimMaster-Client': client }),
      ].join('\n');
      log.warn('NET', text, { assetSession: client, headers: { 'X-SimMaster-Client': client } });
      const { all, events } = await unpack(log, text);
      expect(all).not.toContain(client);
      expect(all).not.toContain(ticket);
      expect(events.at(-1).ctx).toEqual({
        assetSession: '[REDACTED]', headers: { 'X-SimMaster-Client': '[REDACTED]' },
      });
      expect(all).toContain('simmaster-render-v2');
    } finally {
      log.dispose();
    }
  });

  it('recognizes single Han and Latin nicknames next to Chinese text in every ZIP member', async () => {
    const log = logger();
    try {
      log.getPrivateLabels = () => [{ displayName: '璐' }, { displayName: 'Lumen Fox' }];
      const line = '玩家璐已加入，观察员Lumen Fox已连接。';
      log.warn('NETWORK', line, { nickname: '璐', displayName: 'Lumen Fox' });
      const { all, events, read } = await unpack(log, line);
      expect(all).not.toMatch(/璐|Lumen Fox/u);
      const { nickname, displayName } = events.at(-1).ctx;
      expect(nickname).not.toBe(displayName);
      expect(events.at(-1).msg).toBe('玩家' + nickname + '已加入，观察员' + displayName + '已连接。');
      expect(read('logs/engine.log')).toBe(events.at(-1).msg);
    } finally {
      log.dispose();
    }
  });

  it('keeps keys distinct and aliases consistent across maps, free text and fields', async () => {
    const log = logger();
    try {
      log.getPrivateLabels = () => [{ displayName: 'a' }, { displayName: 'anon' }, { displayName: 'current' }];
      const uid = '1234-5678-9012', ip1 = '192.168.1.44', ip2 = '10.22.0.88';
      log.warn('USER', 'Shared Pilot connected, Old Pilot. 玩家折云已上线, Sky 612345.', { playerName: '折云', nickname: 'Sky 612345' });
      log.warn('CAMERA', 'nickname=Jane, User joined', { nickname: 'Jane' });
      log.warn('NET', 'hostName=Shared Pilot, nickname=Old Pilot', {
        routeByUid: { [uid]: 'TURN' },
        mapByIP: { [ip1]: 11, [ip2]: 22 }, uid,
        displayName: 'a', mapByName: { Jane: 'view' },
      });
      const { all, events, read } = await unpack(log, 'a joined from ' + ip2 + ', uid=' + uid);
      const join = events.at(-2), network = events.at(-1);
      for (const raw of [uid, ip1, ip2, 'Jane', '折云', 'Shared Pilot', 'Old Pilot', 'Pilot', 'Sky']) {
        expect(all).not.toContain(raw);
      }
      expect(join.msg).toBe('nickname=' + join.ctx.nickname + ', User joined');
      expect(join.ctx.nickname).toMatch(/^\[anon-\d+\]$/);
      expect(network.msg).toMatch(/^hostName=\[anon-\d+\], nickname=\[anon-\d+\]$/);
      expect(network.ctx.mapByName).toEqual({ [join.ctx.nickname]: 'view' });
      expect(network.ctx.routeByUid).toEqual({ [network.ctx.uid]: 'TURN' });
      expect(Object.values(network.ctx.mapByIP)).toEqual([11, 22]);
      const ipAlias = Object.keys(network.ctx.mapByIP)[1];
      expect(read('logs/engine.log')).toBe(network.ctx.displayName + ' joined from ' + ipAlias + ', uid=' + network.ctx.uid);
      expect(JSON.parse(read('state/samples.json')).current).toHaveProperty('generation');
      expect(JSON.parse(read('state/environment.json'))).toMatchObject({
        platform: 'Darwin', gpuName: 'Apple M4', userAgent: 'Test Camera 10.0.0',
      });
    } finally {
      log.dispose();
    }
  });
});
