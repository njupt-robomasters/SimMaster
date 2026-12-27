import type { RoomDirectoryEntry } from '@/contracts';
import { bytesToHex, getRandomBytes } from '@/identity/cryptoPrimitives';
import { APP_VERSION } from './ProtoCodec';
import { DirectMqttLobbyClient, type MqttLobbyWebSocketConstructorLike } from './transport/DirectMqttLobbyClient';

export const LOBBY_STALE_MS = 45_000;
const ANNOUNCE_INTERVAL_MS = 15_000;
const QUERY_DEBOUNCE_MS = 250;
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
  private scan?: Promise<void>;
  private finishScan?: () => void;
  private queryGrace?: ReturnType<typeof setTimeout>;
  private readonly mqttClients: DirectMqttLobbyClient[] = [];
  private readonly discovered = new Map<string, RoomDirectoryEntry>();
  private readonly listeners = new Set<(entries: RoomDirectoryEntry[]) => void>();
  private hostedEntry: RoomDirectoryEntry | null = null;
  private lastReplyMs = -Infinity;
  private lastRequester?: string;
  private queryReply?: ReturnType<typeof setTimeout>;
  private announceTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer?: ReturnType<typeof setTimeout>;
  private readonly staleMs: number;
  private started = false;

  constructor(options: WebRtcLobbyDirectoryOptions) {
    this.options = options;
    this.staleMs = Math.max(5000, options.staleThresholdMs ?? LOBBY_STALE_MS);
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

    this.startDirectMqttLobbyClients();

    const announceMs = Math.max(1500, this.options.announceIntervalMs ?? ANNOUNCE_INTERVAL_MS);
    this.announceTimer = setInterval(() => {
      this.broadcastHostedEntry();
    }, announceMs);
  }

  /** Start the budget on foreground entry, never during the menu preconnection. */
  waitForInitialScan(): Promise<void> {
    if (this.scan) return this.scan;
    if (!this.started || this.discovered.size || !this.mqttClients.some((c) => c.hasActiveSocket)) {
      return Promise.resolve();
    }
    this.scan = new Promise<void>((resolve) => {
      const limit = setTimeout(() => this.finishScan?.(), INITIAL_SCAN_LIMIT_MS);
      this.finishScan = () => {
        clearTimeout(limit);
        clearTimeout(this.queryGrace);
        this.queryGrace = undefined;
        this.finishScan = undefined;
        resolve();
      };
    });
    // queryNow() already sent the foreground query if SUBACK arrived in the menu.
    if (this.mqttClients.some((c) => c.isReady)) this.startQueryGrace();
    return this.scan;
  }

  notifyRoomFound(): void {
    this.finishScan?.();
  }

  private startQueryGrace(): void {
    if (this.finishScan && !this.queryGrace) {
      this.queryGrace = setTimeout(() => this.finishScan?.(), FIRST_QUERY_GRACE_MS);
    }
  }

  private query(client: DirectMqttLobbyClient): void {
    const sent = client.publish(MQTT_LOBBY_QUERY_TOPIC,
      JSON.stringify({ kind: 'query', fromId: this.instanceId } satisfies LobbyBeaconMessage));
    if (sent) this.startQueryGrace();
  }

  queryNow(): void {
    if (!this.started) return;
    if (!this.finishScan) this.scan = undefined;
    for (const client of this.mqttClients) {
      client.reconnectIfNeeded();
      this.query(client);
    }
  }

  setHostedRoom(entry: RoomDirectoryEntry | null): void {
    const previousRoomId = this.hostedEntry?.roomId;
    const next: RoomDirectoryEntry | null = entry
      ? { ...entry, protocolVersion: entry.protocolVersion ?? APP_VERSION, source: 'webrtc-public' }
      : null;
    // The broadcaster stamps each transmission. Local timestamp churn is not a room change.
    const signature = (room: RoomDirectoryEntry | null) => room && JSON.stringify({ ...room, lastSeenMs: 0 });
    if (signature(next) === signature(this.hostedEntry)) return;
    this.hostedEntry = next;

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
    clearTimeout(this.queryReply);
    this.queryReply = undefined;
    this.lastReplyMs = -Infinity;
    this.lastRequester = undefined;

    this.finishScan?.();
    this.scan = undefined;

    if (this.hostedEntry) {
      this.broadcastMessage({ kind: 'withdraw', fromId: this.instanceId, roomId: this.hostedEntry.roomId });
      this.hostedEntry = null;
    }

    if (this.announceTimer !== null) {
      clearInterval(this.announceTimer);
      this.announceTimer = null;
    }
    clearTimeout(this.pruneTimer);
    this.pruneTimer = undefined;

    for (const client of this.mqttClients) {
      client.close();
    }
    this.mqttClients.length = 0;

    this.discovered.clear();
  }

  private startDirectMqttLobbyClients(): void {
    const wsCtor = this.options.mqttWebSocketImpl ?? (typeof window !== 'undefined' ? window.WebSocket as unknown as MqttLobbyWebSocketConstructorLike : undefined);
    if (!wsCtor) return;

    const allUrls = Array.from(
      new Set(
        this.options.mqttRelayUrls.filter(
          (u) => typeof u === 'string' && (u.startsWith('wss://') || u.startsWith('ws://')),
        ),
      ),
    );
    for (const url of allUrls) this.attachMqttLobbyClient(url, wsCtor);
  }

  private attachMqttLobbyClient(url: string, wsCtor: MqttLobbyWebSocketConstructorLike): void {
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
        if (!this.queryGrace && !this.mqttClients.some((c) => c.hasActiveSocket)) this.finishScan?.();
      },
    });
    this.mqttClients.push(client);
    client.start();
  }

  private answerQuery(requester?: string): void {
    if (!this.hostedEntry) return;
    const now = Date.now();
    const remaining = this.lastReplyMs + QUERY_DEBOUNCE_MS - now;
    if (remaining <= 0) {
      clearTimeout(this.queryReply);
      this.queryReply = undefined;
      this.lastReplyMs = now;
      this.lastRequester = requester;
      this.broadcastHostedEntry();
    } else if (requester !== this.lastRequester && this.queryReply === undefined) {
      // Multiple brokers repeat the same query. A different newcomer still needs a response.
      this.queryReply = setTimeout(() => {
        this.queryReply = undefined;
        this.answerQuery(requester);
      }, remaining);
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
        this.answerQuery(parsed.fromId);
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
        this.pruneTimer ??= setTimeout(() => this.pruneStale(), this.staleMs);
        this.emit();
        this.notifyRoomFound();
      }
    } catch {
      // Ignore malformed beacon JSON.
    }
  }

  private pruneStale(): void {
    const now = Date.now();
    this.pruneTimer = undefined;
    let nextExpiry = Infinity;
    let changed = false;
    for (const [roomId, entry] of this.discovered) {
      const expiry = entry.lastSeenMs + this.staleMs;
      if (expiry <= now) {
        this.discovered.delete(roomId);
        changed = true;
      } else {
        nextExpiry = Math.min(nextExpiry, expiry);
      }
    }
    if (nextExpiry < Infinity) this.pruneTimer = setTimeout(() => this.pruneStale(), nextExpiry - now);
    if (changed) this.emit();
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
