import { describe, expect, it, vi } from 'vitest';
import { EngineChannel, type EngineWebSocketLike } from '../engine/EngineChannel';
import { encodeSmicFrame, encodeSmldFrame, SMIC_CODEC } from '../LocalEngineClient';

function connectedChannel() {
  const sent: Array<string | Uint8Array | ArrayBuffer> = [];
  const socket: EngineWebSocketLike & { bufferedAmount: number } = {
    readyState: 1, bufferedAmount: 0, binaryType: 'arraybuffer',
    onopen: null, onmessage: null, onclose: null, onerror: null,
    send: data => { sent.push(data); },
    close: vi.fn(),
  };
  const receive = vi.fn();
  const channel = new EngineChannel(500, receive);
  channel.attach(socket, vi.fn(), vi.fn());
  return { channel, socket, sent, receive };
}

describe('Local engine WebSocket channel', () => {
  it('applies separate queue limits to periodic updates and camera frames', () => {
    const { channel, socket, sent } = connectedChannel();
    const camera = encodeSmicFrame(SMIC_CODEC.Rgba8, 1, 1, 10n, 1, new Uint8Array(4));
    const lidar = encodeSmldFrame(0, 10n, 1, [{ x: 0, y: 1, z: 2 }]);
    socket.bufferedAmount = 64 * 1024;
    expect(channel.isBackpressured()).toBe(false);
    socket.bufferedAmount++;
    expect(channel.isBackpressured()).toBe(true);
    socket.bufferedAmount = 16 * 1024 * 1024;
    expect(channel.sendSensorFrame('SMIC', camera)).toBe(true);
    socket.bufferedAmount++;
    expect(channel.sendSensorFrame('SMIC', camera)).toBe(false);
    expect(channel.sendSensorFrame('SMLD', lidar)).toBe(true);
    expect(() => channel.sendSensorFrame('SMIC', lidar)).toThrow('Invalid SMIC');
    expect(sent).toEqual([camera, lidar]);
    channel.close();
    expect(channel.sendSensorFrame('SMIC', camera)).toBe(false);
  });

  it('routes out-of-order replies once and rejects pending requests when disconnected', async () => {
    vi.useFakeTimers();
    const { channel, socket, sent, receive } = connectedChannel();
    try {
      const first = channel.sendRequest('one', {});
      const second = channel.sendRequest('two', {});
      const [one, two] = sent.map(data => JSON.parse(String(data)) as { id: string });
      const reply = (id: string, type: string, payload: unknown) =>
        socket.onmessage?.({ data: JSON.stringify({ id, type, payload }) });
      reply(two.id, 'render.status', { running: true });
      reply(one.id, 'control.rejected', { reason: 'Read only' });
      await expect(first).rejects.toThrow('Read only');
      await expect(second).resolves.toEqual({ running: true });
      expect(receive).toHaveBeenCalledExactlyOnceWith('render.status', { running: true });

      const pending = channel.sendRequest('three', {});
      channel.close();
      await expect(pending).rejects.toThrow('disconnected');
      expect(vi.getTimerCount()).toBe(0);
      expect(socket.onmessage).toBeNull();
    } finally {
      channel.close();
      vi.useRealTimers();
    }
  });
});
