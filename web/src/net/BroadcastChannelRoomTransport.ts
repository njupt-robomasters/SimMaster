import type { DataChannelIndex, RoomDirectoryEntry } from '@/contracts';
import { bytesToHex, getRandomBytes, sha256Sync, utf8ToBytes } from '@/identity/cryptoPrimitives';
import { APP_VERSION } from './ProtoCodec';
import { formatRoomTopic, type PeerPathDiagnosis } from './WebRtcRoomTransport';

export const BROADCAST_CHANNEL_NAME = 'simmaster-local-room-v1';
export const BROADCAST_DIRECTORY_CHANNEL_NAME = 'simmaster-room-directory-v1';

export interface BroadcastChannelLike {
  readonly name: string;
  onmessage: ((ev: { data: unknown }) => void) | null;
  postMessage(message: unknown): void;
  close(): void;
}

export type BroadcastChannelConstructorLike = new (name: string) => BroadcastChannelLike;

export interface BroadcastChannelRoomTransportOptions {
  roomCode: string;
  password?: string;
  selfId?: string;
  channelName?: string;
  heartbeatIntervalMs?: number;
  peerTimeoutMs?: number;
  BroadcastChannelImpl?: BroadcastChannelConstructorLike;
}

export interface BroadcastChannelRoomCallbacks {
  onPeerJoin?: (peerId: string) => void;
  onPeerLeave?: (peerId: string) => void;
  onMessage?: (peerId: string, channel: DataChannelIndex, payload: Uint8Array) => void;
  onPeerPathUpdated?: (peerId: string, diagnosis: PeerPathDiagnosis) => void;
}

type LocalRoomPacket =
  | { kind: 'room-hello'; topic: string; authTag: string; fromPeerId: string; sentAtMs: number }
  | { kind: 'room-welcome'; topic: string; authTag: string; fromPeerId: string; toPeerId: string; sentAtMs: number }
  | { kind: 'room-bye'; topic: string; authTag: string; fromPeerId: string }
  | {
      kind: 'room-frame';
      topic: string;
      authTag: string;
      fromPeerId: string;
      toPeerId?: string;
      channel: DataChannelIndex;
      payload: Uint8Array;
      sentAtMs: number;
    }
  | { kind: 'room-ping'; topic: string; authTag: string; fromPeerId: string; toPeerId: string; sentAtMs: number }
  | { kind: 'room-pong'; topic: string; authTag: string; fromPeerId: string; toPeerId: string; sentAtMs: number };

type LocalLobbyPacket =
  | { kind: 'lobby-announce'; fromId: string; entry: RoomDirectoryEntry }
  | { kind: 'lobby-withdraw'; fromId: string; roomId: string }
  | { kind: 'lobby-query'; fromId: string };

interface TrackedPeer {
  peerId: string;
  lastSeenMs: number;
  diagnosis: PeerPathDiagnosis;
}

function resolveBroadcastChannelCtor(
  override?: BroadcastChannelConstructorLike,
): BroadcastChannelConstructorLike | undefined {
  if (override) return override;
  if (typeof globalThis !== 'undefined' && typeof globalThis.BroadcastChannel === 'function') {
    return globalThis.BroadcastChannel as unknown as BroadcastChannelConstructorLike;
  }
  return undefined;
}

export function isBroadcastChannelAvailable(override?: BroadcastChannelConstructorLike): boolean {
  return resolveBroadcastChannelCtor(override) !== undefined;
}

function computeTopicAuthTag(topic: string, password?: string): string {
  if (!password) return '';
  return bytesToHex(sha256Sync(utf8ToBytes(`simmaster-bc-auth:${topic}:${password}`))).slice(0, 32);
}

function normalizePayloadBytes(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return null;
}

/**
 * Zero-dependency same-origin `BroadcastChannel` 4-channel room transport (`simmaster-local-room-v1`).
 * Allows browser tabs on the same origin (e.g. `http://127.0.0.1:8080`)
 * to discover, authenticate, and exchange Ch0..Ch3 frames even with WAN/MQTT/Nostr/WebRTC blocked.
 */
export class BroadcastChannelRoomTransport {
  private readonly options: BroadcastChannelRoomTransportOptions;
  private readonly callbacks: BroadcastChannelRoomCallbacks;
  private readonly localSelfId: string;
  private readonly topic: string;
  private authTag: string;
  private readonly channelName: string;
  private readonly peers = new Map<string, TrackedPeer>();

  private channel: BroadcastChannelLike | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private unloadHandler: (() => void) | null = null;
  private closed = false;

  constructor(
    options: BroadcastChannelRoomTransportOptions,
    callbacks: BroadcastChannelRoomCallbacks = {},
  ) {
    this.options = options;
    this.callbacks = callbacks;
    this.localSelfId = options.selfId || `bc_${bytesToHex(getRandomBytes(8))}`;
    this.topic = formatRoomTopic(options.roomCode);
    this.authTag = computeTopicAuthTag(this.topic, options.password);
    this.channelName = options.channelName ?? BROADCAST_CHANNEL_NAME;
  }

  get selfId(): string {
    return this.localSelfId;
  }

  get roomTopic(): string {
    return this.topic;
  }

  get isActive(): boolean {
    return !this.closed && this.channel !== null;
  }

  rotatePassword(password: string): void {
    this.options.password = password;
    this.authTag = computeTopicAuthTag(this.topic, password);
  }

  hasPeer(peerId: string): boolean {
    return this.peers.has(peerId);
  }

  getPeerIds(): string[] {
    return Array.from(this.peers.keys());
  }

  getConnectedPeerRtts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [peerId, info] of this.peers.entries()) {
      out[peerId] = info.diagnosis.rttMs;
    }
    return out;
  }

  async connect(): Promise<void> {
    if (this.closed) {
      throw new Error('BroadcastChannelRoomTransport has been closed');
    }
    if (this.channel) return;

    const Ctor = resolveBroadcastChannelCtor(this.options.BroadcastChannelImpl);
    if (!Ctor) return;

    const ch = new Ctor(this.channelName);
    ch.onmessage = (ev) => {
      this.handleInbound(ev.data);
    };
    this.channel = ch;

    const now = Date.now();
    this.post({
      kind: 'room-hello',
      topic: this.topic,
      authTag: this.authTag,
      fromPeerId: this.localSelfId,
      sentAtMs: now,
    });

    const hbMs = Math.max(400, this.options.heartbeatIntervalMs ?? 1500);
    const timeoutMs = Math.max(hbMs * 3, this.options.peerTimeoutMs ?? 6000);
    this.heartbeatTimer = setInterval(() => {
      if (this.closed || !this.channel) return;
      const tickNow = Date.now();
      for (const [peerId, tracked] of this.peers.entries()) {
        if (tickNow - tracked.lastSeenMs > timeoutMs) {
          this.peers.delete(peerId);
          this.callbacks.onPeerLeave?.(peerId);
        } else {
          this.post({
            kind: 'room-ping',
            topic: this.topic,
            authTag: this.authTag,
            fromPeerId: this.localSelfId,
            toPeerId: peerId,
            sentAtMs: tickNow,
          });
        }
      }
    }, hbMs);

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      this.unloadHandler = () => {
        this.post({
          kind: 'room-bye',
          topic: this.topic,
          authTag: this.authTag,
          fromPeerId: this.localSelfId,
        });
      };
      window.addEventListener('pagehide', this.unloadHandler);
    }
  }

  send(channel: DataChannelIndex, payload: Uint8Array, targetPeerId?: string): boolean {
    if (this.closed || !this.channel) return false;
    if (targetPeerId && !this.peers.has(targetPeerId)) return false;

    const copy = new Uint8Array(payload.byteLength);
    copy.set(payload);
    return this.post({
      kind: 'room-frame',
      topic: this.topic,
      authTag: this.authTag,
      fromPeerId: this.localSelfId,
      ...(targetPeerId ? { toPeerId: targetPeerId } : {}),
      channel,
      payload: copy,
      sentAtMs: Date.now(),
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    if (this.unloadHandler && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pagehide', this.unloadHandler);
      this.unloadHandler = null;
    }

    if (this.channel) {
      this.post({
        kind: 'room-bye',
        topic: this.topic,
        authTag: this.authTag,
        fromPeerId: this.localSelfId,
      });
      this.channel.onmessage = null;
      try {
        this.channel.close();
      } catch {
        // Ignore close errors.
      }
      this.channel = null;
    }

    this.peers.clear();
  }

  private post(packet: LocalRoomPacket): boolean {
    if (!this.channel) return false;
    try {
      this.channel.postMessage(packet);
      return true;
    } catch {
      return false;
    }
  }

  private handleInbound(raw: unknown): void {
    if (this.closed || !raw || typeof raw !== 'object') return;
    const msg = raw as Partial<LocalRoomPacket>;
    if (
      typeof msg.kind !== 'string' ||
      !msg.kind.startsWith('room-') ||
      msg.topic !== this.topic ||
      msg.authTag !== this.authTag ||
      typeof msg.fromPeerId !== 'string' ||
      !msg.fromPeerId ||
      msg.fromPeerId === this.localSelfId
    ) {
      return;
    }

    const fromPeerId = msg.fromPeerId;
    const now = Date.now();

    if (msg.kind === 'room-bye') {
      if (this.peers.delete(fromPeerId)) {
        this.callbacks.onPeerLeave?.(fromPeerId);
      }
      return;
    }

    if (msg.kind === 'room-hello') {
      this.ensurePeerTracked(fromPeerId, now, typeof msg.sentAtMs === 'number' ? Math.max(0.5, now - msg.sentAtMs) : 1);
      this.post({
        kind: 'room-welcome',
        topic: this.topic,
        authTag: this.authTag,
        fromPeerId: this.localSelfId,
        toPeerId: fromPeerId,
        sentAtMs: now,
      });
      return;
    }

    if (msg.kind === 'room-welcome') {
      if (msg.toPeerId !== this.localSelfId) return;
      this.ensurePeerTracked(fromPeerId, now, typeof msg.sentAtMs === 'number' ? Math.max(0.5, now - msg.sentAtMs) : 1);
      return;
    }

    if (msg.kind === 'room-ping') {
      if (msg.toPeerId !== this.localSelfId) return;
      this.ensurePeerTracked(fromPeerId, now, 1);
      this.post({
        kind: 'room-pong',
        topic: this.topic,
        authTag: this.authTag,
        fromPeerId: this.localSelfId,
        toPeerId: fromPeerId,
        sentAtMs: typeof msg.sentAtMs === 'number' ? msg.sentAtMs : now,
      });
      return;
    }

    if (msg.kind === 'room-pong') {
      if (msg.toPeerId !== this.localSelfId) return;
      const rttMs =
        typeof msg.sentAtMs === 'number' && Number.isFinite(msg.sentAtMs)
          ? Math.max(0.5, Math.round((now - msg.sentAtMs) * 100) / 100)
          : 1;
      const tracked = this.ensurePeerTracked(fromPeerId, now, rttMs);
      tracked.diagnosis = { path: 'lan-direct', rttMs, inspectedAtMs: now };
      this.callbacks.onPeerPathUpdated?.(fromPeerId, tracked.diagnosis);
      return;
    }

    if (msg.kind === 'room-frame') {
      if (msg.toPeerId && msg.toPeerId !== this.localSelfId) return;
      const ch = msg.channel;
      if (ch !== 0 && ch !== 1 && ch !== 2 && ch !== 3) return;
      const bytes = normalizePayloadBytes(msg.payload);
      if (!bytes || bytes.byteLength === 0) return;

      this.ensurePeerTracked(fromPeerId, now, 1);
      this.callbacks.onMessage?.(fromPeerId, ch, bytes);
    }
  }

  private ensurePeerTracked(peerId: string, nowMs: number, initialRttMs: number): TrackedPeer {
    const existing = this.peers.get(peerId);
    if (existing) {
      existing.lastSeenMs = nowMs;
      return existing;
    }
    const diagnosis: PeerPathDiagnosis = {
      path: 'lan-direct',
      rttMs: Math.round(initialRttMs * 100) / 100,
      inspectedAtMs: nowMs,
    };
    const tracked: TrackedPeer = { peerId, lastSeenMs: nowMs, diagnosis };
    this.peers.set(peerId, tracked);
    this.callbacks.onPeerJoin?.(peerId);
    this.callbacks.onPeerPathUpdated?.(peerId, diagnosis);
    return tracked;
  }
}

export interface BroadcastChannelLobbyDirectoryOptions {
  channelName?: string;
  staleThresholdMs?: number;
  announceIntervalMs?: number;
  BroadcastChannelImpl?: BroadcastChannelConstructorLike;
}

/**
 * Same-origin `BroadcastChannel` room directory so sibling tabs discover hosted rooms
 * instantly without WAN MQTT/Nostr relays or WebRTC signaling.
 */
export class BroadcastChannelLobbyDirectory {
  private readonly options: BroadcastChannelLobbyDirectoryOptions;
  private readonly instanceId = `bcl_${bytesToHex(getRandomBytes(6))}`;
  private readonly discovered = new Map<string, RoomDirectoryEntry>();
  private readonly listeners = new Set<(entries: RoomDirectoryEntry[]) => void>();
  private channel: BroadcastChannelLike | null = null;
  private hostedEntry: RoomDirectoryEntry | null = null;
  private announceTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private unloadHandler: (() => void) | null = null;
  private started = false;

  constructor(options: BroadcastChannelLobbyDirectoryOptions = {}) {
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

  async start(): Promise<void> {
    if (this.started) {
      this.queryNow();
      return;
    }
    this.started = true;

    const Ctor = resolveBroadcastChannelCtor(this.options.BroadcastChannelImpl);
    if (!Ctor) return;

    const ch = new Ctor(this.options.channelName ?? BROADCAST_DIRECTORY_CHANNEL_NAME);
    ch.onmessage = (ev) => {
      this.handleMessage(ev.data);
    };
    this.channel = ch;

    this.queryNow();

    const announceMs = Math.max(500, this.options.announceIntervalMs ?? 1500);
    this.announceTimer = setInterval(() => {
      this.broadcastHostedEntry();
    }, announceMs);

    const staleMs = Math.max(4000, this.options.staleThresholdMs ?? 12000);
    this.pruneTimer = setInterval(() => {
      this.pruneStale(staleMs);
    }, 2500);

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      this.unloadHandler = () => {
        if (this.hostedEntry) {
          this.post({ kind: 'lobby-withdraw', fromId: this.instanceId, roomId: this.hostedEntry.roomId });
        }
      };
      window.addEventListener('pagehide', this.unloadHandler);
    }
  }

  /**
   * Immediately sends a `lobby-query` probe across sibling tabs and re-broadcasts
   * the hosted room entry if this tab is currently advertising a public room.
   */
  queryNow(): void {
    if (!this.channel) return;
    this.post({ kind: 'lobby-query', fromId: this.instanceId });
    if (this.hostedEntry) {
      this.broadcastHostedEntry();
    }
  }

  setHostedRoom(entry: RoomDirectoryEntry | null): void {
    const prevRoomId = this.hostedEntry?.roomId;
    this.hostedEntry = entry ? { ...entry, protocolVersion: entry.protocolVersion ?? APP_VERSION } : null;

    if (prevRoomId && (!entry || entry.roomId !== prevRoomId)) {
      this.post({ kind: 'lobby-withdraw', fromId: this.instanceId, roomId: prevRoomId });
      this.discovered.delete(prevRoomId);
    }

    if (this.hostedEntry) {
      this.broadcastHostedEntry();
    }
    this.emit();
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;

    if (this.unloadHandler && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pagehide', this.unloadHandler);
      this.unloadHandler = null;
    }

    if (this.hostedEntry) {
      this.post({ kind: 'lobby-withdraw', fromId: this.instanceId, roomId: this.hostedEntry.roomId });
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

    if (this.channel) {
      this.channel.onmessage = null;
      try {
        this.channel.close();
      } catch {
        // ignore
      }
      this.channel = null;
    }
    this.discovered.clear();
  }

  private broadcastHostedEntry(): void {
    if (!this.hostedEntry) return;
    this.post({
      kind: 'lobby-announce',
      fromId: this.instanceId,
      entry: { ...this.hostedEntry, lastSeenMs: Date.now() },
    });
  }

  private post(packet: LocalLobbyPacket): void {
    try {
      this.channel?.postMessage(packet);
    } catch {
      // ignore
    }
  }

  private handleMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as Partial<LocalLobbyPacket>;
    if (typeof msg.kind !== 'string' || !msg.kind.startsWith('lobby-') || msg.fromId === this.instanceId) {
      return;
    }

    if (msg.kind === 'lobby-query') {
      if (this.hostedEntry) this.broadcastHostedEntry();
      return;
    }

    if (msg.kind === 'lobby-withdraw' && typeof msg.roomId === 'string') {
      if (this.discovered.delete(msg.roomId)) {
        this.emit();
      }
      return;
    }

    if (
      msg.kind === 'lobby-announce' &&
      msg.entry &&
      typeof msg.entry.roomId === 'string' &&
      typeof msg.entry.roomCode === 'string'
    ) {
      this.discovered.set(msg.entry.roomId, {
        ...msg.entry,
        rttMs: msg.entry.rttMs ?? 1,
        lastSeenMs: Date.now(),
      });
      this.emit();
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
    if (changed) this.emit();
  }

  private emit(): void {
    const snap = this.getDiscoveredRooms();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // isolate subscriber errors
      }
    }
  }
}
