import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  base64ToBytes, bytesToBase64, bytesToHex, bytesToUtf8, concatBytes, sha256Sync, utf8ToBytes,
} from '@/identity/cryptoPrimitives';
import type { SignalingTopic } from './SignalingTransportAdapter';

const CLOCK_SKEW_MS = 120_000;
const MAX_ENVELOPE_LENGTH = 256 * 1024;
const NONCE_LENGTH = xchacha20poly1305.nonceLength;

export function deriveDirectMqttRoomHash(roomCode: string, password = ''): string {
  return bytesToHex(sha256Sync(utf8ToBytes('simmaster-v1:' + roomCode.trim() + ':' + password)));
}

/** Independent of the public routing digest. Only getRandomValues is needed on plain HTTP. */
export class SignalingEnvelope {
  private readonly key: Uint8Array;

  constructor(roomCode: string, password = '', private readonly now: () => number = Date.now) {
    this.key = sha256Sync(utf8ToBytes(JSON.stringify(['simmaster:signal:aead:v1', roomCode.trim(), password])));
  }

  seal(topic: SignalingTopic, innerJson: string): string {
    const nonce = crypto.getRandomValues(new Uint8Array(NONCE_LENGTH));
    const cipher = xchacha20poly1305(this.key, nonce, utf8ToBytes(topic));
    const plain = utf8ToBytes(JSON.stringify([this.now(), innerJson]));
    return bytesToBase64(concatBytes(nonce, cipher.encrypt(plain)));
  }

  open(topic: SignalingTopic, payload: string): string | null {
    if (payload.length > MAX_ENVELOPE_LENGTH) return null;
    try {
      const bytes = base64ToBytes(payload);
      if (bytes.length <= NONCE_LENGTH + xchacha20poly1305.tagLength) return null;
      const cipher = xchacha20poly1305(this.key, bytes.subarray(0, NONCE_LENGTH), utf8ToBytes(topic));
      const record: unknown = JSON.parse(bytesToUtf8(cipher.decrypt(bytes.subarray(NONCE_LENGTH))));
      if (!Array.isArray(record) || record.length !== 2 || !Number.isSafeInteger(record[0])) return null;
      if (Math.abs(this.now() - record[0]) > CLOCK_SKEW_MS || typeof record[1] !== 'string') return null;
      return record[1];
    } catch {
      // Untrusted brokers can forward malformed, unauthenticated or unrelated traffic.
      return null;
    }
  }
}

/** Keep (sender, id) for the full lifetime of even a future-dated authenticated packet. */
export class SignalReplayWindow {
  private readonly received = new Map<string, number>();

  accept(sender: string, id: number, now: number): boolean {
    if (!Number.isSafeInteger(id) || id <= 0) return false;
    for (const [key, time] of this.received) {
      if (now - time <= 2 * CLOCK_SKEW_MS) break;
      this.received.delete(key);
    }
    const key = sender + ':' + id;
    if (this.received.has(key) || this.received.size >= 65_536) return false;
    this.received.set(key, now);
    return true;
  }
}
