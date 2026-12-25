/**
 * Zero-friction lazy player identity & cryptographic Identity Code contract.
 * - Solo play NEVER forces identity creation.
 * - First multiplayer entry prompts display name & generates a WebCrypto keypair
 *   (Ed25519 preferred, automatic fallback to ECDSA P-256).
 * - Private key exports as copyable/importable `SMID-1-...` code.
 * - Public key deterministically derives collision-resistant Public Player ID (`sm1_...`)
 *   for anti-impersonation challenge verification and future leaderboards.
 */

export const IDENTITY_CODE_PREFIX = 'SMID-1-';

export type IdentityAlgorithm = 'Ed25519' | 'ECDSA-P256';

export interface PlayerIdentityRecord {
  version: 1;
  algorithm: IdentityAlgorithm;
  /** Public leaderboard-ready deterministic ID derived from public key SHA-256, e.g. "sm1_a9f4c28e1b0d" */
  publicPlayerId: string;
  displayName: string;
  /** Base64url-encoded SPKI public key */
  publicKeyB64: string;
  /** Base64url-encoded PKCS8 private key (stored locally in IndexedDB/localStorage) */
  privateKeyB64: string;
  /** Human-copyable portable Identity Code (`SMID-1-...`) */
  identityCode: string;
  createdAtIso: string;
}

export interface PublicIdentityProof {
  publicPlayerId: string;
  displayName: string;
  algorithm: IdentityAlgorithm;
  publicKeyB64: string;
}

export interface IdentityChallenge {
  roomId: string;
  nonce: string;
  issuedAtMs: number;
}

export interface SignedIdentityResponse {
  proof: PublicIdentityProof;
  nonce: string;
  signatureB64: string;
}
