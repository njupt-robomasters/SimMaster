import type { TurnConfig } from '@/contracts';
import { DEFAULT_TURN_TTL_SECONDS, mintLocalTurnCredentials, type ResolvedIceConfig } from '../TurnCredentialResolver';
import type { RoomTurnMessage } from './migrationFrames';

type Lease = NonNullable<RoomTurnMessage['lease']>;
type Deliver = (targetPeerId: string, lease: Lease | null) => void;

function validLease(lease: Lease, peerId: string, nowMs: number): boolean {
  const now = Math.floor(nowMs / 1000);
  const user = peerId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'guest';
  return Boolean(lease && Number.isSafeInteger(lease.expiresAtUnixSec) &&
    lease.expiresAtUnixSec > now && lease.expiresAtUnixSec <= now + DEFAULT_TURN_TTL_SECONDS + 60 &&
    lease.username === `${lease.expiresAtUnixSec}:${user}` &&
    typeof lease.credential === 'string' && lease.credential.length > 0 &&
    Array.isArray(lease.urls) && lease.urls.length > 0 &&
    lease.urls.every(url => typeof url === 'string' && /^turns?:[^\s]+$/.test(url)));
}

/** Ephemeral, authority-scoped room leases. Never write into the local TURN resolver or settings. */
export class RoomTurnCredentials {
  private readonly issued = new Map<string, { dueMs: number }>();
  private received?: { lease: Lease; local: ResolvedIceConfig };
  private authorityEpoch = 0;
  private hostPeerId: string | null = null;

  get localConfig(): ResolvedIceConfig | undefined { return this.received?.local; }

  clear(): ResolvedIceConfig | undefined {
    const local = this.localConfig;
    this.issued.clear();
    this.received = undefined;
    this.authorityEpoch = 0;
    this.hostPeerId = null;
    return local;
  }

  changeAuthority(epoch: number, peerId: string | null): ResolvedIceConfig | undefined {
    if (epoch === this.authorityEpoch && peerId === this.hostPeerId) return;
    const restore = this.clear();
    this.authorityEpoch = epoch;
    this.hostPeerId = peerId;
    return restore;
  }

  forget(peerId: string): void { this.issued.delete(peerId); }

  revoke(deliver: Deliver): void {
    for (const peerId of this.issued.keys()) deliver(peerId, null);
    this.issued.clear();
  }

  /** Map entry identity invalidates outstanding mints on disconnect, rotation or authority change. */
  issueDue(config: TurnConfig, peerId: string, nowMs: number, deliver: Deliver): void {
    if (config.mode !== 'host-local-secret' || nowMs < (this.issued.get(peerId)?.dueMs ?? 0)) return;
    const pending = { dueMs: Infinity };
    this.issued.set(peerId, pending);
    void mintLocalTurnCredentials({
      peerId, turnUrls: config.turnUrls, sharedSecret: config.sharedSecret,
      ttlSeconds: DEFAULT_TURN_TTL_SECONDS, nowMs,
    }).then(({ urls, username, credential, expiresAtUnixSec }) => {
      if (this.issued.get(peerId) !== pending) return;
      pending.dueMs = expiresAtUnixSec * 1000 - 60000;
      deliver(peerId, { urls, username, credential, expiresAtUnixSec });
    }).catch(() => {
      // Retain the last valid lease through transient mint failures and retry before expiry.
      pending.dueMs = nowMs + 15000;
    });
  }

  expire(nowMs: number): ResolvedIceConfig | undefined {
    if (!this.received || this.received.lease.expiresAtUnixSec * 1000 > nowMs) return;
    const { local } = this.received;
    this.received = undefined;
    return local;
  }

  receive(msg: RoomTurnMessage, current: ResolvedIceConfig, nowMs: number): ResolvedIceConfig | undefined {
    const { lease } = msg;
    if (lease === null) {
      const previous = this.localConfig;
      this.received = undefined;
      return previous;
    }
    if (!validLease(lease, msg.targetPeerId, nowMs) ||
        (this.received && lease.expiresAtUnixSec <= this.received.lease.expiresAtUnixSec)) return;
    this.received = { lease, local: this.localConfig ?? current };
    return this.withLocalConfig(this.received.local);
  }

  withLocalConfig(local: ResolvedIceConfig): ResolvedIceConfig {
    if (!this.received) return local;
    this.received.local = local;
    const { urls, username, credential, expiresAtUnixSec } = this.received.lease;
    return {
      mode: 'host-local-secret', turnActive: true, expiresAtUnixSec,
      iceServers: [...local.iceServers, { urls, username, credential }],
    };
  }
}
