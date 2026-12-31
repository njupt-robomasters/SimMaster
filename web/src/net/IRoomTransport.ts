import type { DataChannelIndex, PeerConnectionPath } from '@/contracts';

export interface PeerLink {
  open: boolean;
  path: Exclude<PeerConnectionPath, 'local-host'>;
  rttMs: number;
}

export interface IRoomTransport {
  readonly selfId: string;
  send(uid: string, ch: DataChannelIndex, bytes: Uint8Array): boolean;
  disconnectPeer(uid: string): void;
  getPeerLink(uid: string): PeerLink;
  announceHost(epoch: number, ownerUid: string): void;
  queryHost(): void;
  /** Discard a stalled guest connection before querying the host again. */
  retryHost(): void;
  retrySignal(): void;
  close(): void;
}

/** A candidate connection cannot replace a verified session until its JOIN is accepted. */
export interface PendingPeer {
  accept(): boolean;
  reject(bytes: Uint8Array): void;
}

export interface RoomTransportEvents {
  /** Include already-observed silence when the last ready broker stops responding. */
  onReady(ready: boolean, silentMs?: number): void;
  onVersion(version: string): void;
  /** Return true to follow this host. */
  onHost(uid: string, sid: string, epoch: number, ownerUid: string): boolean;
  /** Guest only, once all four channels to the host are open. */
  onOpen(uid: string, sid: string): void;
  onMessage(uid: string, sid: string, ch: DataChannelIndex, bytes: Uint8Array, pending?: PendingPeer): void;
  onClose(uid: string, sid: string, graceful: boolean): void;
}

export type RoomTransportOptions = { urls: string[]; selfId: string; sid: string; roomCode: string; events: RoomTransportEvents };
