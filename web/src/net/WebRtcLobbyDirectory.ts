import type { RoomDirectoryEntry } from '@/contracts';
import { bytesToHex, getRandomBytes } from '@/identity/cryptoPrimitives';
import { APP_VERSION } from './ProtoCodec';
import { DirectMqttLobbyClient, type MqttLobbyWebSocketConstructorLike } from './transport/DirectMqttLobbyClient';

const FIRST_QUERY_GRACE_MS = 800;
const INITIAL_SCAN_LIMIT_MS = 4500;
const MQTT_LOBBY_TOPIC_ROOT = 'simmaster/v1/lobby';
const MQTT_LOBBY_ROOMS_WILDCARD = `${MQTT_LOBBY_TOPIC_ROOT}/rooms/+`;
const MQTT_LOBBY_QUERY_TOPIC = `${MQTT_LOBBY_TOPIC_ROOT}/query`;

function roomBeaconTopic(roomId: string): string {
  const segment = roomId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'room';
  return MQTT_LOBBY_TOPIC_ROOT + '/rooms/' + segment;
}

interface LobbyBeaconMessage {
  kind: 'announce' | 'withdraw' | 'query';
  fromId?: string;
  entry?: RoomDirectoryEntry;
  roomId?: string;
}

export interface WebRtcLobbyDirectoryOptions {
  mqttRelayUrls: string[];
  staleThresholdMs?: number;
  announceIntervalMs?: number;
  /** Optional WebSocket constructor override for direct MQTT pub/sub lobby discovery tests. */
  mqttWebSocketImpl?: MqttLobbyWebSocketConstructorLike;
  /** Optional runtime health callback invoked when an MQTT lobby broker connects or drops. */
  onMqttRelayHealthChange?: (url: string, healthy: boolean) => void;
}

export class WebRtcLobbyDirectory {
  private readonly options: WebRtcLobbyDirectoryOptions;
  private readonly instanceId = `wld_${bytesToHex(getRandomBytes(6))}`;
  private scan = Promise.resolve();
  private finishScan?: () => void;
  private queryGrace?: ReturnType<typeof setTimeout>;
  private readonly pendingBrokers = new Set<string>();
  private readonly mqttClients: DirectMqttLobbyClient[] = [];
  private readonly standbyMqttUrls: string[] = [];
  private readonly activeMqttUrlSet = new Set<string>();
  private readonly discovered = new Map<string, RoomDirectoryEntry>();
  private readonly listeners = new Set<(entries: RoomDirectoryEntry[]) => void>();
  private hostedEntry: RoomDirectoryEntry | null = null;
  private announceTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private started = false;

  constructor(options: WebRtcLobbyDirectoryOptions) {
    this.options = options;
  }

  subscribe(listener: (entries: RoomDirectoryEntry[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getDiscoveredRooms(): RoomDirectoryEntry[] {
    return Array.from(this.discovered.values());
  }

  getActiveMqttUrls(): string[] {
    return this.mqttClients.map((c) => c.url);
  }

  async start(): Promise<void> {
    if (this.started) {
      this.queryNow();
      return;
    }
    this.started = true;

    this.beginScan();
    this.startDirectMqttLobbyClients();

    const announceMs = Math.max(1500, this.options.announceIntervalMs ?? 5000);
    this.announceTimer = setInterval(() => {
      this.broadcastHostedEntry();
    }, announceMs);

    const staleMs = Math.max(5000, this.options.staleThresholdMs ?? 15000);
    this.pruneTimer = setInterval(() => {
      this.pruneStale(staleMs);
    }, 3000);
  }

  /** The UI waits on this separately from startup, so hosts can publish at once. */
  waitForInitialScan(): Promise<void> {
    return this.scan;
  }

  notifyRoomFound(): void {
    this.finishScan?.();
  }

  private beginScan(): void {
    if (this.finishScan || this.discovered.size) return;
    this.scan = new Promise<void>((resolve) => {
      const limit = setTimeout(() => this.finishScan?.(), INITIAL_SCAN_LIMIT_MS);
      this.finishScan = () => {
        clearTimeout(limit);
        clearTimeout(this.queryGrace);
        this.queryGrace = undefined;
        this.finishScan = undefined;
        this.pendingBrokers.clear();
        resolve();
      };
    });
  }

  private query(client: DirectMqttLobbyClient): void {
    const sent = client.publish(MQTT_LOBBY_QUERY_TOPIC,
      JSON.stringify({ kind: 'query', fromId: this.instanceId } satisfies LobbyBeaconMessage));
    if (sent && this.finishScan && !this.queryGrace) {
      this.queryGrace = setTimeout(() => this.finishScan?.(), FIRST_QUERY_GRACE_MS);
    }
  }

  queryNow(): void {
    if (!this.started) return;
    this.beginScan();
    // A menu preconnection can fail just before the lobby mounts. Only a live
    // attempt can answer this scan. A broker in backoff must not hold it open.
    if (this.finishScan) {
      for (const client of this.mqttClients) this.pendingBrokers.add(client.url);
    }
    for (const client of this.mqttClients) {
      client.reconnectIfNeeded();
      if (!client.hasActiveSocket) this.pendingBrokers.delete(client.url);
      this.query(client);
    }
    if (!this.pendingBrokers.size && !this.queryGrace) this.finishScan?.();
    this.broadcastHostedEntry();
  }

  setHostedRoom(entry: RoomDirectoryEntry | null): void {
    const previousRoomId = this.hostedEntry?.roomId;
    this.hostedEntry = entry ? { ...entry, protocolVersion: entry.protocolVersion ?? APP_VERSION, source: 'webrtc-public' } : null;

    if (previousRoomId && (!entry || entry.roomId !== previousRoomId)) {
      this.broadcastMessage({ kind: 'withdraw', fromId: this.instanceId, roomId: previousRoomId });
      this.discovered.delete(previousRoomId);
    }

    if (this.hostedEntry) {
      this.broadcastHostedEntry();
    }
    this.emit();
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;

    this.finishScan?.();

    if (this.hostedEntry) {
      this.broadcastMessage({ kind: 'withdraw', fromId: this.instanceId, roomId: this.hostedEntry.roomId });
      this.hostedEntry = null;
    }

    if (this.announceTimer !== null) {
      clearInterval(this.announceTimer);
      this.announceTimer = null;
    }
    if (this.pruneTimer !== null) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }

    for (const client of this.mqttClients) {
      client.close();
    }
    this.mqttClients.length = 0;
    this.standbyMqttUrls.length = 0;
    this.activeMqttUrlSet.clear();

    this.discovered.clear();
  }

  private startDirectMqttLobbyClients(): void {
    const wsCtor = this.options.mqttWebSocketImpl ?? (typeof window !== 'undefined' ? window.WebSocket as unknown as MqttLobbyWebSocketConstructorLike : undefined);
    if (!wsCtor) {
      this.finishScan?.();
      return;
    }

    const allUrls = Array.from(
      new Set(
        this.options.mqttRelayUrls.filter(
          (u) => typeof u === 'string' && (u.startsWith('wss://') || u.startsWith('ws://')),
        ),
      ),
    );
    const initialUrls = allUrls.slice(0, 3);
    this.standbyMqttUrls.length = 0;
    this.standbyMqttUrls.push(...allUrls.slice(3));

    if (!initialUrls.length) this.finishScan?.();
    for (const url of initialUrls) this.pendingBrokers.add(url);
    for (const url of initialUrls) {
      this.attachMqttLobbyClient(url, wsCtor);
    }
  }

  private attachMqttLobbyClient(url: string, wsCtor: MqttLobbyWebSocketConstructorLike): void {
    if (!this.started || this.activeMqttUrlSet.has(url)) return;
    this.activeMqttUrlSet.add(url);
    if (this.finishScan) this.pendingBrokers.add(url);
    const client = new DirectMqttLobbyClient({
      subackFallbackMs: null,
      url,
      wsCtor,
      clientId: `sm_${this.instanceId}_${bytesToHex(getRandomBytes(3))}`,
      subscribeTopics: [MQTT_LOBBY_ROOMS_WILDCARD, MQTT_LOBBY_QUERY_TOPIC],
      onPublish: (_topic, payloadUtf8) => {
        this.handleBeacon(payloadUtf8);
      },
      onConnected: () => {
        this.options.onMqttRelayHealthChange?.(url, true);
        this.query(client);
        if (this.hostedEntry) {
          this.publishHostedToMqttClient(client, this.hostedEntry);
        }
      },
      onDisconnected: () => {
        this.options.onMqttRelayHealthChange?.(url, false);
        this.pendingBrokers.delete(url);
        this.promoteStandbyMqttBrokerIfAvailable(wsCtor);
        if (!this.pendingBrokers.size && !this.queryGrace) this.finishScan?.();
      },
    });
    this.mqttClients.push(client);
    client.start();
  }

  private promoteStandbyMqttBrokerIfAvailable(wsCtor: MqttLobbyWebSocketConstructorLike): void {
    if (!this.started || this.standbyMqttUrls.length === 0) return;
    const healthyCount = this.mqttClients.filter((c) => c.isConnected).length;
    if (healthyCount >= 2) return;
    const nextUrl = this.standbyMqttUrls.shift();
    if (nextUrl) {
      this.attachMqttLobbyClient(nextUrl, wsCtor);
    }
  }

  private publishHostedToMqttClient(client: DirectMqttLobbyClient, entry: RoomDirectoryEntry): void {
    const topic = roomBeaconTopic(entry.roomId);
    const payload = JSON.stringify({
      kind: 'announce',
      fromId: this.instanceId,
      entry: { ...entry, source: 'webrtc-public', lastSeenMs: Date.now() },
    } satisfies LobbyBeaconMessage);
    client.publish(topic, payload);
  }

  private broadcastHostedEntry(): void {
    if (!this.hostedEntry) return;
    const fresh: RoomDirectoryEntry = {
      ...this.hostedEntry,
      source: 'webrtc-public',
      lastSeenMs: Date.now(),
    };
    this.broadcastMessage({ kind: 'announce', fromId: this.instanceId, entry: fresh });
  }

  private broadcastMessage(msg: LobbyBeaconMessage): void {
    const serialized = JSON.stringify(msg);
    if (msg.kind === 'announce' && msg.entry) {
      const topic = roomBeaconTopic(msg.entry.roomId);
      for (const c of this.mqttClients) {
        c.reconnectIfNeeded();
        c.publish(topic, serialized, { allowBeforeSuback: true });
      }
    } else if (msg.kind === 'withdraw' && msg.roomId) {
      const topic = roomBeaconTopic(msg.roomId);
      for (const c of this.mqttClients) {
        c.publish(topic, serialized, { allowBeforeSuback: true });
      }
    }
  }

  private handleBeacon(rawJson: string): void {
    try {
      const parsed = JSON.parse(rawJson) as LobbyBeaconMessage;
      if (parsed.fromId && parsed.fromId === this.instanceId) return;
      if (parsed.kind === 'query') {
        if (this.hostedEntry) this.broadcastHostedEntry();
        return;
      }
      if (parsed.kind === 'withdraw' && typeof parsed.roomId === 'string') {
        if (this.discovered.delete(parsed.roomId)) {
          this.emit();
        }
        return;
      }
      if (
        parsed.kind === 'announce' &&
        parsed.entry &&
        typeof parsed.entry.roomId === 'string' &&
        typeof parsed.entry.roomCode === 'string'
      ) {
        if (this.hostedEntry && parsed.entry.roomId === this.hostedEntry.roomId) return;
        this.discovered.set(parsed.entry.roomId, {
          ...parsed.entry,
          source: 'webrtc-public',
          lastSeenMs: Date.now(),
        });
        this.emit();
        this.notifyRoomFound();
      }
    } catch {
      // Ignore malformed beacon JSON.
    }
  }

  private pruneStale(staleMs: number): void {
    const now = Date.now();
    let changed = false;
    for (const [roomId, entry] of this.discovered.entries()) {
      if (now - entry.lastSeenMs > staleMs) {
        this.discovered.delete(roomId);
        changed = true;
      }
    }
    if (changed) {
      this.emit();
    }
  }

  private emit(): void {
    const snapshot = this.getDiscoveredRooms();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
}
