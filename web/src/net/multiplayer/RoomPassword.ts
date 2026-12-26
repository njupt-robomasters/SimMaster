import type { IdentityChallenge, SignedIdentityResponse } from '@/contracts';
import {
  base64UrlToBytes, bytesToBase64Url, hmacSha256Sync, timingSafeEqual, toArrayBuffer, utf8ToBytes,
} from '@/identity/cryptoPrimitives';

const PROOF_MARKER = ':sma1-hmac-v1:';

/** The existing identity signature covers the nonce, including the negotiated mode and both peers. */
export function bindPasswordChallenge(
  challenge: IdentityChallenge, hostPeerId: string, memberPeerId: string,
): IdentityChallenge {
  const binding = bytesToBase64Url(utf8ToBytes(JSON.stringify([hostPeerId, memberPeerId])));
  return { ...challenge, nonce: challenge.nonce + PROOF_MARKER + binding };
}

export function isPasswordChallenge(challenge: IdentityChallenge): boolean {
  return challenge.nonce.includes(PROOF_MARKER);
}

export function matchesPasswordChallenge(challenge: IdentityChallenge, host: string, member: string): boolean {
  const nonce = challenge.nonce.split(PROOF_MARKER)[0];
  return nonce.startsWith(challenge.roomId + ':') &&
    bindPasswordChallenge({ ...challenge, nonce }, host, member).nonce === challenge.nonce;
}

/** Password proofs are scoped to one signed SMA1 exchange, independent of signaling topics. */
export class RoomPassword {
  private constructor(
    private readonly roomCode: string,
    private readonly secret: CryptoKey | Uint8Array,
  ) {}

  static async create(roomCode: string, password: string): Promise<RoomPassword> {
    const bytes = utf8ToBytes(password);
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return new RoomPassword(roomCode, bytes);
    const key = await subtle.importKey('raw', toArrayBuffer(bytes), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
    return new RoomPassword(roomCode, key);
  }

  private message(challenge: IdentityChallenge, memberId: string, response?: SignedIdentityResponse) {
    return utf8ToBytes(JSON.stringify([
      'SimMaster:SMA1:HMAC-SHA256:1', response ? 'member' : 'host', this.roomCode, challenge.roomId,
      challenge.nonce, challenge.issuedAtMs, memberId, response?.proof.publicKeyB64, response?.signatureB64,
    ]));
  }

  async sign(challenge: IdentityChallenge, memberId: string, response?: SignedIdentityResponse): Promise<string> {
    const message = this.message(challenge, memberId, response);
    if (this.secret instanceof Uint8Array) return bytesToBase64Url(hmacSha256Sync(this.secret, message));
    const proof = await crypto.subtle.sign('HMAC', this.secret, toArrayBuffer(message));
    return bytesToBase64Url(new Uint8Array(proof));
  }

  async verify(
    proof: string | undefined, challenge: IdentityChallenge, memberId: string, response?: SignedIdentityResponse,
  ): Promise<boolean> {
    if (typeof proof !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(proof)) return false;
    const message = this.message(challenge, memberId, response);
    const signature = base64UrlToBytes(proof);
    if (this.secret instanceof Uint8Array) return timingSafeEqual(hmacSha256Sync(this.secret, message), signature);
    return crypto.subtle.verify('HMAC', this.secret, toArrayBuffer(signature), toArrayBuffer(message));
  }
}
