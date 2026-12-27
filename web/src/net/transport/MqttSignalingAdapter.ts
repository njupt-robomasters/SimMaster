import { bytesToHex, getRandomBytes } from '@/identity/cryptoPrimitives';
import { DirectMqttLobbyClient } from './DirectMqttLobbyClient';
import type {
  PublishOptions, SignalingReceiver, SignalingSocketConstructor, SignalingTopic, SignalingTransportAdapter,
} from './SignalingTransportAdapter';

interface Options {
  roomHash: string;
  wsCtor: SignalingSocketConstructor;
  now: () => number;
  onStateChange: (url: string, connected: boolean) => void;
}

export function mqttSignalTopic(roomHash: string, topic: SignalingTopic): string {
  return `simmaster/v1/sig/${roomHash}/${topic}`;
}

export class MqttSignalingAdapter implements SignalingTransportAdapter {
  private readonly clients = new Map<string, DirectMqttLobbyClient>();
  private readonly subscriptions = new Map<string, (payload: string) => void>();

  constructor(private readonly options: Options) {}

  subscribe(topic: SignalingTopic, receive: SignalingReceiver): void {
    this.subscriptions.set(mqttSignalTopic(this.options.roomHash, topic), payload => receive(topic, payload));
  }

  connect(urls: readonly string[]): void {
    const selected = new Set(urls);
    for (const [url, client] of this.clients) {
      if (selected.has(url)) continue;
      this.clients.delete(url);
      client.close();
    }
    for (const url of selected) {
      if (this.clients.has(url)) continue;
      const client = new DirectMqttLobbyClient({
        url,
        wsCtor: this.options.wsCtor,
        clientId: `sg_${bytesToHex(getRandomBytes(8))}`,
        subscribeTopics: [...this.subscriptions.keys()],
        onPublish: (topic, payload) => this.subscriptions.get(topic)?.(payload),
        onConnected: () => this.options.onStateChange(url, true),
        onDisconnected: () => this.options.onStateChange(url, false),
        nowFn: this.options.now,
      });
      this.clients.set(url, client);
      client.start();
    }
  }

  getStatus() {
    return [...this.clients.values()].map(client => ({
      url: client.url, connected: client.isConnected, subscribed: client.hasSubscriptionAck,
    }));
  }

  publish(topic: SignalingTopic, payload: string, options?: PublishOptions): void {
    const route = mqttSignalTopic(this.options.roomHash, topic);
    for (const client of this.clients.values()) {
      if (options?.endpoint && options.endpoint !== client.url) continue;
      if (!client.isConnected) {
        if (!options?.immediate) client.reconnectIfNeeded();
        continue;
      }
      client.publish(route, payload, { allowBeforeSuback: options?.immediate });
    }
  }

  recover(networkChanged: boolean): void {
    for (const client of this.clients.values()) {
      if (networkChanged) client.triggerOnlineRecovery();
      else client.reconnectIfNeeded(0);
    }
  }

  close(): void {
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
    this.subscriptions.clear();
  }
}
