/**
 * Pure-JS RFC 8032 Ed25519 (Curve25519 + FIPS 180-4 SHA-512) & RFC 8410 DER Codec.
 *
 * Enables full asymmetric Ed25519 keygen, PKCS#8/SPKI DER interoperability, signing,
 * and verification on plain-HTTP LAN origins where `crypto.subtle` is undefined,
 * producing signatures bit-for-bit identical to WebCrypto `Ed25519`.
 */

import { concatBytes } from './cryptoPrimitives';
import { inspectPkcs8Der } from './pemCodec';

// ============================================================================
// Pure-JS SHA-512 (FIPS 180-4)
// ============================================================================

const MASK64 = 0xffffffffffffffffn;

const SHA512_H0: readonly bigint[] = [
  0x6a09e667f3bcc908n,
  0xbb67ae8584caa73bn,
  0x3c6ef372fe94f82bn,
  0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n,
  0x9b05688c2b3e6c1fn,
  0x1f83d9abfb41bd6bn,
  0x5be0cd19137e2179n,
];

const SHA512_K: readonly bigint[] = [
  0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn,
  0x3956c25bf348b538n, 0x59f111f1b605d019n, 0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n,
  0xd807aa98a3030242n, 0x12835b0145706fben, 0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n,
  0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n, 0xc19bf174cf692694n,
  0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n, 0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n,
  0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n,
  0x983e5152ee66dfabn, 0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n,
  0xc6e00bf33da88fc2n, 0xd5a79147930aa725n, 0x06ca6351e003826fn, 0x142929670a0e6e70n,
  0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn, 0x53380d139d95b3dfn,
  0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn,
  0xa2bfe8a14cf10364n, 0xa81a664bbc423001n, 0xc24b8b70d0f89791n, 0xc76c51a30654be30n,
  0xd192e819d6ef5218n, 0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n,
  0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n, 0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n,
  0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn, 0x5b9cca4f7763e373n, 0x682e6ff3d6b2b8a3n,
  0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
  0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn,
  0xca273eceea26619cn, 0xd186b8c721c0c207n, 0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n,
  0x06f067aa72176fban, 0x0a637dc5a2c898a6n, 0x113f9804bef90daen, 0x1b710b35131c471bn,
  0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn, 0x431d67c49c100d4cn,
  0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an, 0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n,
];

function rotr64(x: bigint, n: bigint): bigint {
  return ((x >> n) | (x << (64n - n))) & MASK64;
}

export function sha512Sync(data: Uint8Array): Uint8Array {
  const len = data.length;
  const paddedLen = Math.ceil((len + 17) / 128) * 128;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[len] = 0x80;

  const view = new DataView(padded.buffer);
  const bitLen = BigInt(len) * 8n;
  view.setBigUint64(paddedLen - 16, bitLen >> 64n, false);
  view.setBigUint64(paddedLen - 8, bitLen & MASK64, false);

  let h0 = SHA512_H0[0];
  let h1 = SHA512_H0[1];
  let h2 = SHA512_H0[2];
  let h3 = SHA512_H0[3];
  let h4 = SHA512_H0[4];
  let h5 = SHA512_H0[5];
  let h6 = SHA512_H0[6];
  let h7 = SHA512_H0[7];

  const w = new Array<bigint>(80);

  for (let offset = 0; offset < paddedLen; offset += 128) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getBigUint64(offset + i * 8, false);
    }
    for (let i = 16; i < 80; i++) {
      const s0 = rotr64(w[i - 15], 1n) ^ rotr64(w[i - 15], 8n) ^ (w[i - 15] >> 7n);
      const s1 = rotr64(w[i - 2], 19n) ^ rotr64(w[i - 2], 61n) ^ (w[i - 2] >> 6n);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & MASK64;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 80; i++) {
      const S1 = rotr64(e, 14n) ^ rotr64(e, 18n) ^ rotr64(e, 41n);
      const ch = (e & f) ^ ((~e & MASK64) & g);
      const temp1 = (h + S1 + ch + SHA512_K[i] + w[i]) & MASK64;
      const S0 = rotr64(a, 28n) ^ rotr64(a, 34n) ^ rotr64(a, 39n);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) & MASK64;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) & MASK64;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) & MASK64;
    }

    h0 = (h0 + a) & MASK64;
    h1 = (h1 + b) & MASK64;
    h2 = (h2 + c) & MASK64;
    h3 = (h3 + d) & MASK64;
    h4 = (h4 + e) & MASK64;
    h5 = (h5 + f) & MASK64;
    h6 = (h6 + g) & MASK64;
    h7 = (h7 + h) & MASK64;
  }

  const out = new Uint8Array(64);
  const outView = new DataView(out.buffer);
  outView.setBigUint64(0, h0, false);
  outView.setBigUint64(8, h1, false);
  outView.setBigUint64(16, h2, false);
  outView.setBigUint64(24, h3, false);
  outView.setBigUint64(32, h4, false);
  outView.setBigUint64(40, h5, false);
  outView.setBigUint64(48, h6, false);
  outView.setBigUint64(56, h7, false);
  return out;
}

// ============================================================================
// Pure-JS RFC 8032 Ed25519 (Twisted Edwards Curve25519)
// ============================================================================

const P = (1n << 255n) - 19n;
const L = (1n << 252n) + 27742317777372353535851937790883648493n;

type ExtPoint = readonly [bigint, bigint, bigint, bigint]; // (X, Y, Z, T)

function mod(a: bigint, m = P): bigint {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modPow(base: bigint, exp: bigint, m = P): bigint {
  let res = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) res = (res * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return res;
}

function modInv(a: bigint, m = P): bigint {
  return modPow(a, m - 2n, m);
}

const D = mod(-121665n * modInv(121666n, P), P);
const D2 = mod(2n * D, P);
const SQRT_M1 = modPow(2n, (P - 1n) >> 2n, P);
const BX = 15112221349535400772501151409588531511454012693041857206046113283949847762202n;
const BY = 46316835694926478169428394003475163141307993866256225615783033603165251855960n;
const BASE: ExtPoint = [BX, BY, 1n, mod(BX * BY, P)];
const ZERO: ExtPoint = [0n, 1n, 1n, 0n];

function pointAdd(p1: ExtPoint, p2: ExtPoint): ExtPoint {
  const [x1, y1, z1, t1] = p1;
  const [x2, y2, z2, t2] = p2;
  const a = mod((y1 - x1) * (y2 - x2));
  const b = mod((y1 + x1) * (y2 + x2));
  const c = mod(t1 * D2 * t2);
  const d = mod(z1 * 2n * z2);
  const e = mod(b - a);
  const f = mod(d - c);
  const g = mod(d + c);
  const h = mod(b + a);
  return [mod(e * f), mod(g * h), mod(f * g), mod(e * h)];
}

function pointMul(point: ExtPoint, scalar: bigint): ExtPoint {
  let result: ExtPoint = ZERO;
  let addend: ExtPoint = point;
  let n = scalar;
  while (n > 0n) {
    if (n & 1n) result = pointAdd(result, addend);
    addend = pointAdd(addend, addend);
    n >>= 1n;
  }
  return result;
}

function pointEqual(p1: ExtPoint, p2: ExtPoint): boolean {
  return mod(p1[0] * p2[2] - p2[0] * p1[2]) === 0n && mod(p1[1] * p2[2] - p2[1] * p1[2]) === 0n;
}

function bytesToBigIntLE(bytes: Uint8Array): bigint {
  let res = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) {
    res = (res << 8n) | BigInt(bytes[i]);
  }
  return res;
}

function bigIntToBytesLE(n: bigint, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let v = n;
  for (let i = 0; i < length; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function encodePoint(point: ExtPoint): Uint8Array {
  const zInv = modInv(point[2], P);
  const x = mod(point[0] * zInv, P);
  const y = mod(point[1] * zInv, P);
  const out = bigIntToBytesLE(y, 32);
  if (x & 1n) out[31] |= 0x80;
  return out;
}

function decodePoint(bytes: Uint8Array): ExtPoint | null {
  if (bytes.length !== 32) return null;
  const copy = new Uint8Array(bytes);
  const sign = (copy[31] >> 7) & 1;
  copy[31] &= 0x7f;
  const y = bytesToBigIntLE(copy);
  if (y >= P) return null;

  const y2 = mod(y * y);
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  const v3 = mod(v * v * v);
  const v7 = mod(v3 * v3 * v);
  let x = mod(u * v3 * modPow(mod(u * v7), (P - 5n) >> 3n, P));

  const vx2 = mod(v * x * x);
  if (vx2 !== u) {
    if (vx2 !== mod(-u)) return null;
    x = mod(x * SQRT_M1);
  }
  if (x === 0n && sign === 1) return null;
  if ((x & 1n) !== BigInt(sign)) x = P - x;
  return [x, y, 1n, mod(x * y)];
}

function expandSeed(seed32: Uint8Array): { scalar: bigint; prefix: Uint8Array } {
  if (seed32.length !== 32) {
    throw new Error(`Ed25519 private seed must be 32 bytes, got ${seed32.length}`);
  }
  const h = sha512Sync(seed32);
  const clamped = h.slice(0, 32);
  clamped[0] &= 248;
  clamped[31] &= 127;
  clamped[31] |= 64;
  return { scalar: bytesToBigIntLE(clamped), prefix: h.slice(32, 64) };
}

/** Derives the 32-byte raw Ed25519 public key from a 32-byte private seed. */
export function ed25519GetPublicKey(seed32: Uint8Array): Uint8Array {
  const { scalar } = expandSeed(seed32);
  return encodePoint(pointMul(BASE, scalar));
}

/** Produces a deterministic 64-byte RFC 8032 Ed25519 signature. */
export function ed25519Sign(message: Uint8Array, seed32: Uint8Array): Uint8Array {
  const { scalar, prefix } = expandSeed(seed32);
  const pub32 = encodePoint(pointMul(BASE, scalar));
  const r = bytesToBigIntLE(sha512Sync(concatBytes(prefix, message))) % L;
  const rBytes = encodePoint(pointMul(BASE, r));
  const k = bytesToBigIntLE(sha512Sync(concatBytes(rBytes, pub32, message))) % L;
  const s = (r + k * scalar) % L;
  return concatBytes(rBytes, bigIntToBytesLE(s, 32));
}

/** Verifies a 64-byte RFC 8032 Ed25519 signature against a 32-byte raw public key. */
export function ed25519Verify(
  signature64: Uint8Array,
  message: Uint8Array,
  publicKey32: Uint8Array,
): boolean {
  if (signature64.length !== 64 || publicKey32.length !== 32) return false;
  const rBytes = signature64.slice(0, 32);
  const sBytes = signature64.slice(32, 64);
  const s = bytesToBigIntLE(sBytes);
  if (s >= L) return false;

  const aPoint = decodePoint(publicKey32);
  const rPoint = decodePoint(rBytes);
  if (!aPoint || !rPoint) return false;
  // Reject all 8 low-order / torsion subgroup public keys ([8]A == O).
  const a2 = pointAdd(aPoint, aPoint);
  const a4 = pointAdd(a2, a2);
  if (pointEqual(pointAdd(a4, a4), ZERO)) return false;

  const k = bytesToBigIntLE(sha512Sync(concatBytes(rBytes, publicKey32, message))) % L;
  const lhs = pointMul(BASE, s);
  const rhs = pointAdd(rPoint, pointMul(aPoint, k));
  return pointEqual(lhs, rhs);
}

// ============================================================================
// RFC 8410 ASN.1 DER Wrappers (bit-for-bit identical to WebCrypto Ed25519)
// ============================================================================

/** Fixed 16-byte PKCS#8 header for Ed25519 (OID 1.3.101.112) wrapping 32-byte seed -> 48 bytes total. */
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e,
  0x02, 0x01, 0x00,
  0x30, 0x05,
  0x06, 0x03, 0x2b, 0x65, 0x70,
  0x04, 0x22,
  0x04, 0x20,
]);

/** Fixed 12-byte SPKI header for Ed25519 (OID 1.3.101.112) wrapping 32-byte pubkey -> 44 bytes total. */
const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a,
  0x30, 0x05,
  0x06, 0x03, 0x2b, 0x65, 0x70,
  0x03, 0x21, 0x00,
]);

export function wrapEd25519SeedAsPkcs8Der(seed32: Uint8Array): Uint8Array {
  if (seed32.length !== 32) {
    throw new Error(`Expected 32-byte Ed25519 seed, got ${seed32.length}`);
  }
  return concatBytes(ED25519_PKCS8_PREFIX, seed32);
}

export function wrapEd25519PublicKeyAsSpkiDer(pub32: Uint8Array): Uint8Array {
  if (pub32.length !== 32) {
    throw new Error(`Expected 32-byte Ed25519 public key, got ${pub32.length}`);
  }
  return concatBytes(ED25519_SPKI_PREFIX, pub32);
}

export function unwrapEd25519SeedFromPkcs8Der(derBytes: Uint8Array): Uint8Array {
  const { algorithm, privateKeyOctets } = inspectPkcs8Der(derBytes);
  if (algorithm !== 'Ed25519') {
    throw new Error(`Expected Ed25519 PKCS#8 DER, detected ${algorithm ?? 'unknown'}`);
  }
  // RFC 8410 wraps the 32-byte CurvePrivateKey as an OCTET STRING (0x04 0x20 <32 bytes>) inside privateKey OCTET STRING
  if (privateKeyOctets.length === 34 && privateKeyOctets[0] === 0x04 && privateKeyOctets[1] === 0x20) {
    return privateKeyOctets.slice(2, 34);
  }
  throw new Error(`Invalid Ed25519 PKCS#8 privateKey octets length: ${privateKeyOctets.length}`);
}

export function unwrapEd25519PublicKeyFromSpkiDer(spkiBytes: Uint8Array): Uint8Array {
  if (spkiBytes.length !== 44) {
    throw new Error(`Expected 44-byte Ed25519 SPKI DER, got ${spkiBytes.length}`);
  }
  for (let i = 0; i < ED25519_SPKI_PREFIX.length; i++) {
    if (spkiBytes[i] !== ED25519_SPKI_PREFIX[i]) {
      throw new Error('Invalid Ed25519 SPKI DER header');
    }
  }
  return spkiBytes.slice(ED25519_SPKI_PREFIX.length);
}
