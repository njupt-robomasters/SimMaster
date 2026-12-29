import type { IdentityChallenge, RoomMemberView } from '@/contracts';
import { bytesToHex, sha256Sync, utf8ToBytes } from '@/identity/cryptoPrimitives';
import { JoinIntent, type JoinIntentValue } from '../ProtoCodec';

export interface JoinAttempt {
  joinIntent?: JoinIntentValue;
  previousPeerId?: string;
  resumeRoomId?: string;
}

export function targetsSession(attempt: JoinAttempt, previous: RoomMemberView): boolean {
  return attempt.joinIntent === JoinIntent.EXPLICIT ||
    (attempt.joinIntent === JoinIntent.RELOAD && !!attempt.resumeRoomId && attempt.previousPeerId === previous.peerId);
}

const MARKER = ':session-takeover:';

function intentDigest(attempt: JoinAttempt, host: string, peer: string): string {
  return bytesToHex(sha256Sync(utf8ToBytes(JSON.stringify([
    host, peer, attempt.joinIntent, attempt.previousPeerId || '', attempt.resumeRoomId || '',
  ]))));
}

/** Bind the actual intent and both transports to the identity proof. A background
 * reconnect must never sign a takeover, even when a delayed challenge reaches it. */
export function bindTakeoverChallenge(
  challenge: IdentityChallenge, attempt: JoinAttempt, host: string, peer: string,
): IdentityChallenge {
  return { ...challenge, nonce: challenge.nonce + MARKER + intentDigest(attempt, host, peer) };
}

export function acceptsTakeoverChallenge(
  nonce: string, attempt: JoinAttempt, host: string, peer: string,
): boolean {
  const i = nonce.indexOf(MARKER);
  if (i < 0) return true;
  if (attempt.joinIntent !== JoinIntent.EXPLICIT && attempt.joinIntent !== JoinIntent.RELOAD) return false;
  return nonce.slice(i + MARKER.length).split(':', 1)[0] === intentDigest(attempt, host, peer);
}
