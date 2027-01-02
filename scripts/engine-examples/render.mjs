import { crc32, deflateSync } from 'node:zlib';
import { RenderFrameEncoder } from '../../web/src/render/RenderFrameEncoder.ts';
import { receive, socket } from './client.mjs';
import { arena } from './simulation.mjs';

const width = 640, height = 360;
const switchEpoch = 1, cameraSeq = 1, surfaceSeq = 1;
const init = {
  protocolVersion: 2, switchEpoch, cameraSeq, surfaceSeq, width, height, transport: 'ws',
  adapterId: 'auto', arenaId: arena.arenaId,
  settings: {
    venueId: 'shenzhen_bay_sports_center_gymnasium',
    quality: { preset: 'medium', maxFps: 60, msaa: true, shadows: true, bloom: true, rayTracing: false },
    mainImaging: { ispProfile: 'clean' }, aimbotImaging: { ispProfile: 'hikvision-low-exp' },
  },
};

// An external solver can replace this static robot pose. The renderer never advances physics.
export function sceneFrame() {
  const xyz = (x, y, z) => ({ x, y, z });
  const frame = {
    timestampMs: 1000, cameraMode: 3,
    mainCamera: {
      position: xyz(-1.45, -0.65, 1), target: xyz(0, 0, 0.46), up: xyz(0, 0, 1),
      nearM: 0.02, farM: 300, fovDeg: 48,
    },
    robots: [{
      robotId: arena.robotId, profileId: arena.profileId, team: 'red',
      isAlive: true, isLocalPlayer: false, armorNumber: 3, ledState: 1,
      hp: 200, maxHp: 200, hpRatio: 1, respawnProgress: 0, heatRatio: 0, isHeatLocked: false,
      position: xyz(0, 0, 0.349), orientation: { x: 0, y: 0, z: 1, w: 0 },
      gimbalYawRad: 0, gimbalPitchRad: 0, joints: {},
    }],
    projectiles: [], props: {},
  };
  return new RenderFrameEncoder().encode(frame, switchEpoch, cameraSeq);
}

function u32(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  return Buffer.concat([u32(data.length), body, u32(crc32(body))]);
}

// The uncompressed WebSocket surface carries BGRA8 rows, top to bottom. Save an RGB PNG.
export function framePng(bytes) {
  if (bytes.length < 32 || bytes.readUInt32LE(0) !== 0x534d4642 || bytes.readUInt32LE(4) !== 2)
    throw Error('Expected an SMFB v2 frame');
  if (bytes.readUInt32LE(16) !== cameraSeq || bytes.readUInt32LE(20) !== switchEpoch)
    throw Error('Wrong frame sequence or epoch');
  if (bytes.readUInt32LE(8) !== width || bytes.readUInt32LE(12) !== height ||
      bytes.readUInt32LE(28) !== width * height * 4 || bytes.length !== 32 + width * height * 4)
    throw Error('Invalid frame size');

  const rows = Buffer.alloc(height * (width * 3 + 1));
  let dst = 0, src = 32, varied = false;
  for (let y = 0; y < height; y++) {
    rows[dst++] = 0; // PNG filter: None
    for (let x = 0; x < width; x++, src += 4) {
      rows[dst++] = bytes[src + 2];
      rows[dst++] = bytes[src + 1];
      rows[dst++] = bytes[src];
      varied ||= bytes[src] !== bytes[32] || bytes[src + 1] !== bytes[33] || bytes[src + 2] !== bytes[34];
    }
  }
  if (!varied) throw Error('Expected a non-uniform image');
  const header = Buffer.concat([u32(width), u32(height), Buffer.from([8, 2, 0, 0, 0])]);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

export async function captureRender(client) {
  if (!client.welcome.capabilities.canUseNativeRender)
    throw Error('Native render unavailable, check runtime/render(.exe) or --render-path');

  const status = await client.call('render.configure', { enabled: true, width, height }, 'render.status', 20000);
  let ws;
  let failed = false;
  try {
    if (!status.running || !status.ticket) throw Error('Missing render ticket');
    ws = await socket(client.port, '/render', ['simmaster-render-v2', 'ticket.' + status.ticket]);
    const notify = (method, params) => ws.send(JSON.stringify({ jsonrpc: '2.0', method, params }));
    let backend, ready = false;
    const result = await receive(ws, 'first render frame', () => {
      notify('session.init', init);
      ws.send(sceneFrame());
    }, msg => {
      const p = msg.params;
      if (msg.method === 'session.ready' && p.protocolVersion === 2) backend = p.backend;
      if (msg.method === 'surface.ready') {
        ready = p.kind === 'ws' && p.format === 'BGRA8' && p.width === width && p.height === height &&
          p.switchEpoch === switchEpoch && p.surfaceSeq === surfaceSeq;
        if (!ready) throw Error('Unexpected render surface');
      }
      if (Buffer.isBuffer(msg)) {
        if (!ready || !backend) throw Error('Frame before render initialization');
        return { backend, width, height, png: framePng(msg) };
      }
    }, 60000);
    notify('session.shutdown', {});
    return result;
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    ws?.close();
    try {
      const stopped = await client.call('render.configure', { enabled: false, width, height }, 'render.status');
      if (!failed && stopped.running) throw Error('Could not stop render');
    } catch (cleanupErr) {
      if (!failed) throw cleanupErr;
    }
  }
}
