import type { MqttLobbyWebSocketConstructorLike, MqttLobbyWebSocketLike } from '../../transport/DirectMqttLobbyClient';

/** Live-event subset of NIP-01. The app signs and seals its own events. */
export class NostrRelayFixture {
  readonly sockets = new Set<MqttLobbyWebSocketLike>();
  readonly subscriptions = new Map<MqttLobbyWebSocketLike, { id: string; tags: string[] }>();
  readonly events: string[] = [];
  opened = 0;
  unsubscribed = 0;

  combine(mqtt: MqttLobbyWebSocketConstructorLike): MqttLobbyWebSocketConstructorLike {
    const server = this;
    return class implements MqttLobbyWebSocketLike {
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: MqttLobbyWebSocketLike['onopen'] = null;
      onerror: MqttLobbyWebSocketLike['onerror'] = null;
      onclose: MqttLobbyWebSocketLike['onclose'] = null;
      onmessage: MqttLobbyWebSocketLike['onmessage'] = null;

      constructor(url: string, protocols?: string | string[]) {
        if (protocols) return new mqtt(url, protocols) as this;
        server.sockets.add(this);
        server.opened++;
        queueMicrotask(() => {
          if (this.readyState === 3) return;
          this.readyState = 1;
          this.onopen?.({});
        });
      }

      send(data: string | Uint8Array | ArrayBuffer): void {
        const [kind, value, filter] = JSON.parse(String(data));
        if (kind === 'REQ') {
          server.subscriptions.set(this, { id: value, tags: filter['#x'] });
          this.onmessage?.({ data: JSON.stringify(['EOSE', value]) });
        } else if (kind === 'CLOSE') {
          if (server.subscriptions.get(this)?.id === value) server.unsubscribed++;
          server.subscriptions.delete(this);
        } else if (kind === 'EVENT') {
          server.events.push(String(data));
          for (const [socket, sub] of server.subscriptions) {
            if (!sub.tags.includes(value.tags[0][1])) continue;
            const frame = JSON.stringify(['EVENT', sub.id, value]);
            socket.onmessage?.({ data: frame });
            socket.onmessage?.({ data: frame });
          }
        }
      }

      close(): void {
        if (this.readyState === 3) return;
        this.readyState = 3;
        server.subscriptions.delete(this);
        server.sockets.delete(this);
        this.onclose?.({});
      }
    };
  }
}
