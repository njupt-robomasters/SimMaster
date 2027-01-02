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
  it('enforces single-slot latest-snapshot overwrite on SMIC and SMLD under backpressure (zero queue)', () => {
    vi.useFakeTimers();
    const { channel, socket, sent } = connectedChannel();
    try {
      const camera1 = encodeSmicFrame(SMIC_CODEC.Rgba8, 1, 1, 10n, 1, new Uint8Array([1, 2, 3, 4]));
      const camera2 = encodeSmicFrame(SMIC_CODEC.Rgba8, 1, 1, 20n, 2, new Uint8Array([5, 6, 7, 8]));
      const lidar1 = encodeSmldFrame(0, 10n, 1, [{ x: 0, y: 1, z: 2 }]);
      const lidar2 = encodeSmldFrame(0, 20n, 2, [{ x: 3, y: 4, z: 5 }]);

      socket.bufferedAmount = 64 * 1024;
      expect(channel.isBackpressured()).toBe(false);
      socket.bufferedAmount++;
      expect(channel.isBackpressured()).toBe(true);

      // Immediate send when buffer is clear.
      socket.bufferedAmount = 0;
      expect(channel.sendSensorFrame('SMIC', camera1)).toBe(true);
      expect(channel.sendSensorFrame('SMLD', lidar1)).toBe(true);
      expect(sent).toEqual([camera1, lidar1]);

      // Under any non-zero bufferedAmount, frames overwrite a single latest slot instead of queueing.
      socket.bufferedAmount = 1024;
      expect(channel.sendSensorFrame('SMIC', camera1)).toBe(true);
      expect(channel.sendSensorFrame('SMIC', camera2)).toBe(true);
      expect(channel.sendSensorFrame('SMLD', lidar1)).toBe(true);
      expect(channel.sendSensorFrame('SMLD', lidar2)).toBe(true);
      expect(sent).toEqual([camera1, lidar1]);
      expect(channel.getPendingSensorFrame('SMIC')).toBe(camera2);
      expect(channel.getPendingSensorFrame('SMLD')).toBe(lidar2);

      // Once socket buffer drains, only the latest snapshot per sensor is flushed.
      socket.bufferedAmount = 0;
      vi.advanceTimersByTime(20);
      expect(sent).toEqual([camera1, lidar1, camera2, lidar2]);
      expect(channel.getPendingSensorFrame('SMIC')).toBeNull();
      expect(channel.getPendingSensorFrame('SMLD')).toBeNull();

      expect(() => channel.sendSensorFrame('SMIC', lidar1)).toThrow('Invalid SMIC');
      channel.close();
      expect(channel.sendSensorFrame('SMIC', camera1)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      channel.close();
      vi.useRealTimers();
    }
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
