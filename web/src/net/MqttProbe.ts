import {
  MqttPacketReader, acceptedConnack, acceptedSuback, messageId,
  mqttConnect, mqttDisconnect, mqttPing, mqttSubscribe,
} from './MqttPackets';
import { isValidRelayWebSocketUrl } from './RelayPool';
import { SIGNAL_OFFLINE_MS } from './netConstants';

export type MqttProbeResult =
  | { status: 'reachable'; latencyMs: number }
  | { status: 'unreachable' | 'timeout' | 'mqtt' | 'subscription' };

/**
 * Measure one PINGREQ/PINGRESP round trip after the same MQTT handshake as signaling.
 * The disposable subscription never publishes, uses a fresh topic and cannot receive game traffic.
 * Cancellation has no result and never changes the active room or its recovery timers.
 */
export function probeMqttRelay(url: string, signal: AbortSignal): Promise<MqttProbeResult | null> {
  if (signal.aborted) return Promise.resolve(null);
  if (!isValidRelayWebSocketUrl(url)) return Promise.resolve({ status: 'unreachable' });
  let socket: WebSocket;
  try { socket = new WebSocket(url, 'mqtt'); }
  catch { return Promise.resolve({ status: 'unreachable' }); }

  return new Promise(resolve => {
    const reader = new MqttPacketReader();
    let phase: 'opening' | 'connect' | 'subscribe' | 'ping' | 'closed' = 'opening';
    let pingAt = 0;
    const abort = () => finish(null);
    const timeout = setTimeout(() => finish({ status: 'timeout' }), SIGNAL_OFFLINE_MS);

    function finish(result: MqttProbeResult | null) {
      if (phase === 'closed') return;
      const accepted = phase === 'subscribe' || phase === 'ping';
      phase = 'closed';
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      if (accepted && socket.readyState === 1) {
        try { socket.send(mqttDisconnect()); } catch { /* The transport is already closing. */ }
      }
      socket.close();
      resolve(result);
    }

    function send(bytes: Uint8Array<ArrayBuffer>) {
      try { socket.send(bytes); }
      catch { finish({ status: 'unreachable' }); }
    }

    signal.addEventListener('abort', abort, { once: true });
    socket.binaryType = 'arraybuffer';
    socket.onclose = socket.onerror = () => finish({ status: 'unreachable' });
    socket.onopen = () => {
      if (phase !== 'opening') return;
      phase = 'connect';
      send(mqttConnect());
    };
    socket.onmessage = ({ data }) => {
      if (phase === 'closed') return;
      const reply = reader.readReply(data);
      if (!reply) return;
      if (reply === 'malformed-packet') return finish({ status: 'mqtt' });
      const { header, body } = reply;
      switch (phase) {
        case 'connect':
          if (!acceptedConnack(header, body)) return finish({ status: 'mqtt' });
          phase = 'subscribe';
          send(mqttSubscribe(['simmaster/v1/probe/' + messageId()]));
          return;
        case 'subscribe':
          if (!acceptedSuback(header, body, 1)) return finish({ status: 'subscription' });
          phase = 'ping';
          pingAt = performance.now();
          send(mqttPing());
          return;
        case 'ping':
          if (header !== 0xd0 || body.length !== 0) return finish({ status: 'mqtt' });
          finish({ status: 'reachable', latencyMs: Math.round(performance.now() - pingAt) });
          return;
        default: finish({ status: 'mqtt' });
      }
    };
  });
}
