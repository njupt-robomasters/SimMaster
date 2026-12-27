/** Locally provisioned identity. Only the public proof is exchanged with peers. */
export type IdentityAlgorithm = 'Ed25519' | 'ECDSA-P256';

export interface PlayerIdentityRecord {
  version: 1;
  algorithm: IdentityAlgorithm;
  /** Public leaderboard-ready deterministic ID derived from public key SHA-256, formatted as XXXX-XXXX-XXXX */
  publicPlayerId: string;
  displayName: string;
  /** Base64url-encoded SPKI public key */
  publicKeyB64: string;
  /** Base64url-encoded PKCS8 private key (stored locally in IndexedDB/localStorage) */
  privateKeyB64: string;
  /** SimMaster metadata header and PKCS#8 PEM private key */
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
