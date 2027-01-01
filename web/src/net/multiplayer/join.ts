import { normalizeDisplayName } from '@/identity/identityBackup';
import { derivePublicPlayerIdSync, type LocalIdentityRecord } from '@/identity/IdentityService';
import { base64UrlToBytes, bytesToBase64Url, bytesToHex, sha256Sync, utf8ToBytes } from '@/identity/cryptoPrimitives';
import {
  ed25519Sign, ed25519Verify, unwrapEd25519PublicKeyFromSpkiDer, unwrapEd25519SeedFromPkcs8Der,
} from '@/identity/ed25519Pure';
import { APP_VERSION, JoinRejectCode as Reject, type JoinMsg } from '../ProtoCodec';

export const passwordHash = (roomCode: string, password = '') =>
  password ? bytesToHex(sha256Sync(utf8ToBytes(`${roomCode}:${password}`))) : '';

function challenge(code: string, hostSid: string, guestSid: string) {
  return utf8ToBytes(`join:${code}:${hostSid}:${guestSid}`);
}

export function signJoin(id: LocalIdentityRecord, pwdHash: string, code: string, hostSid: string, guestSid: string): JoinMsg {
  const seed = unwrapEd25519SeedFromPkcs8Der(base64UrlToBytes(id.privateKeyB64));
  const sig = bytesToBase64Url(ed25519Sign(challenge(code, hostSid, guestSid), seed));
  return { appVersion: APP_VERSION, pubKey: id.publicKeyB64, name: id.displayName, pwdHash, sig };
}

/** Fail closed before touching any existing connection, seat or administrator grant. */
export function validateJoin(join: JoinMsg, from: string, hostSid: string, guestSid: string,
  room: { code: string; pwdHash: string; allow: boolean; kicked: boolean }) {
  if (join.appVersion !== APP_VERSION) return Reject.VERSION_MISMATCH;
  if (!hostSid || !guestSid || join.pubKey?.length !== 59 || join.sig?.length !== 86) return Reject.INVALID_IDENTITY;
  try {
    if (normalizeDisplayName(join.name) !== join.name) return Reject.INVALID_IDENTITY;
    const key = base64UrlToBytes(join.pubKey);
    if (derivePublicPlayerIdSync(key) !== from || !ed25519Verify(base64UrlToBytes(join.sig),
      challenge(room.code, hostSid, guestSid), unwrapEd25519PublicKeyFromSpkiDer(key))) return Reject.INVALID_IDENTITY;
  } catch { return Reject.INVALID_IDENTITY; }
  if (room.kicked) return Reject.MEMBERSHIP_ENDED;
  if (!room.allow) return Reject.ROOM_LOCKED;
  return room.pwdHash === join.pwdHash ? Reject.NONE : Reject.WRONG_PASSWORD;
}

export function joinRejectionReason(code = 0) {
  const reasons = ['入房失败', '房间已关闭加入', '房间密码错误', '已被房主移出房间', '身份验证失败', '房间版本不一致'];
  return reasons[code] ?? reasons[0];
}
