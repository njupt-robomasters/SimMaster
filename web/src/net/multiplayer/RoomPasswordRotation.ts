import { getSharedSecret, keygen, utils } from '@noble/secp256k1';
import type { RoomMemberView } from '@/contracts';
import type { IdentityService } from '@/identity/IdentityService';
import { bytesToHex, sha256Sync, utf8ToBytes } from '@/identity/cryptoPrimitives';
import { SignalingEnvelope } from '../transport/SignalingEnvelope';
import type { PasswordRotationMsg } from '../ProtoCodec';

interface Room {
  roomId: string;
  authorityEpoch: number;
  host: string;
  self: string;
  members: readonly RoomMemberView[];
}
interface Options {
  identity: IdentityService;
  current: () => Room | null;
  send: (target: string, message: PasswordRotationMsg) => void;
  apply: (password: string) => Promise<void>;
  timeoutMs: number;
}
interface HostOffer {
  roomId: string;
  epoch: number;
  round: number;
  key: ReturnType<typeof keygen>;
  recipients: Map<string, string>;
  ready: Map<string, SignalingEnvelope>;
  outbox: Map<string, PasswordRotationMsg>;
  finish: (ok: boolean) => void;
}
interface MemberOffer {
  round: number;
  host: string;
  epoch: number;
  channel?: SignalingEnvelope;
  reply?: PasswordRotationMsg;
  sealedPassword?: string;
  sealedReceipt?: string;
}

function roster(room: Room) {
  return new Map(room.members
    .filter(m => m.peerId !== room.self && m.isOnline && m.isVerifiedIdentity)
    .map(m => [m.peerId, m.publicPlayerId]));
}

function binding(room: Room, round: number, hostKey: Uint8Array, peer?: string, memberKey?: Uint8Array) {
  const fields = [room.roomId, room.authorityEpoch, room.host, round, bytesToHex(hostKey), peer,
    memberKey && bytesToHex(memberKey)];
  return 'room-password:' + bytesToHex(sha256Sync(utf8ToBytes(JSON.stringify(fields))));
}

/**
 * Ch3 may traverse a same-origin broadcast or another member's relay. Authenticate
 * both ephemeral public keys against the admitted identities before sending any
 * credential. Only the recipient can open its one-shot envelope.
 */
export class RoomPasswordRotation {
  private nextRound = 0;
  private pending?: HostOffer;
  private received?: MemberOffer;

  constructor(private readonly options: Options) {}

  clear() {
    this.pending?.finish(false);
    this.pending = this.received = undefined;
  }

  private async sign(room: Room, nonce: string, round: number, exchangeKey: Uint8Array) {
    const identity = this.options.identity.getIdentity()!;
    const signed = await this.options.identity.signChallenge(identity, { roomId: room.roomId, nonce, issuedAtMs: Date.now() });
    return { round, exchangeKey, identityKey: signed.proof.publicKeyB64, algorithm: signed.proof.algorithm, signature: signed.signatureB64 };
  }

  private verify(msg: PasswordRotationMsg, nonce: string, publicPlayerId: string) {
    const { identityKey, algorithm, signature } = msg;
    if (!identityKey || identityKey.length > 256 || !signature || signature.length > 256 ||
        (algorithm !== 'Ed25519' && algorithm !== 'ECDSA-P256')) return false;
    return this.options.identity.verifyChallengeSignature({
      proof: { publicKeyB64: identityKey, algorithm, publicPlayerId, displayName: '' },
      nonce, signatureB64: signature,
    }, nonce);
  }

  private async deliver(offer: HostOffer): Promise<boolean> {
    const complete = new Promise<boolean>(resolve => { offer.finish = resolve; });
    const send = () => {
      const room = this.options.current();
      if (!room || room.host !== room.self || room.roomId !== offer.roomId ||
          room.authorityEpoch !== offer.epoch || this.pending !== offer) return offer.finish(false);
      const members = roster(room);
      for (const [peer, packet] of offer.outbox) {
        if (members.get(peer) !== offer.recipients.get(peer)) {
          if (!packet.sealedPassword) return offer.finish(false);
          // A member who left after commit no longer owes a receipt.
          offer.outbox.delete(peer);
          continue;
        }
        this.options.send(peer, packet);
      }
      if (!offer.outbox.size) offer.finish(true);
    };
    // Also covers an ordered SCTP channel changing to an indirect route mid-flight.
    const retry = setInterval(send, 600);
    const timeout = setTimeout(() => offer.finish(false), this.options.timeoutMs);
    try {
      send();
      return await complete;
    } finally {
      clearInterval(retry);
      clearTimeout(timeout);
    }
  }

  /** Keep the previous credentials until every verified member proves its exchange key. */
  async rotate(password: string): Promise<boolean | 'unconfirmed'> {
    const room = this.options.current();
    if (!room || room.host !== room.self || this.pending || password.length > 128) return false;
    const recipients = roster(room);
    if (!recipients.size) {
      await this.options.apply(password);
      return true;
    }
    const round = ++this.nextRound;
    const key = keygen();
    const offer: HostOffer = {
      roomId: room.roomId, epoch: room.authorityEpoch, round, key, recipients,
      ready: new Map(), outbox: new Map(), finish: () => {},
    };
    this.pending = offer;
    try {
      const message = await this.sign(room, binding(room, round, key.publicKey), round, key.publicKey);
      if (this.pending !== offer) return false;
      for (const peer of recipients.keys()) offer.outbox.set(peer, message);
      if (!await this.deliver(offer) || this.pending !== offer) return false;

      // Recheck the current lease and the complete recipient set after asynchronous proofs.
      const live = this.options.current();
      if (!live || live.host !== room.self || live.roomId !== room.roomId || live.authorityEpoch !== room.authorityEpoch) return false;
      const members = roster(live);
      if (members.size !== recipients.size || [...recipients].some(([peer, uid]) => members.get(peer) !== uid)) return false;
      for (const [peer, channel] of offer.ready) {
        offer.outbox.set(peer, { round, sealedPassword: channel.seal(`peer/${peer}`, password) });
      }
      // Enqueue every ciphertext before rebinding the BroadcastChannel tag.
      const receipts = this.deliver(offer);
      const [confirmed] = await Promise.all([receipts, this.options.apply(password)]);
      return confirmed || 'unconfirmed';
    } finally {
      offer.finish(false);
      key.secretKey.fill(0);
      if (this.pending === offer) this.pending = undefined;
    }
  }

  async receive(peer: string, msg: PasswordRotationMsg): Promise<void> {
    const room = this.options.current();
    const { round, exchangeKey, sealedPassword, sealedReceipt } = msg;
    if (!room || !round || !Number.isSafeInteger(round) || round < 1) return;
    const uid = roster(room).get(peer);
    if (!uid) return;

    if (sealedReceipt !== undefined) {
      const offer = this.pending;
      if (room.self !== room.host || !offer || offer.round !== round || offer.recipients.get(peer) !== uid ||
          !offer.outbox.get(peer)?.sealedPassword || sealedReceipt.length > 512 ||
          offer.ready.get(peer)?.open(`peer/${room.host}`, sealedReceipt) !== 'applied') return;
      offer.outbox.delete(peer);
      if (!offer.outbox.size) offer.finish(true);
      return;
    }

    if (sealedPassword !== undefined) {
      const accepted = this.received;
      if (peer !== room.host || !accepted || accepted.round !== round ||
          accepted.host !== peer || accepted.epoch !== room.authorityEpoch || sealedPassword.length > 2048) return;
      if (accepted.channel) {
        const password = accepted.channel.open(`peer/${room.self}`, sealedPassword);
        if (password === null || password.length > 128) return;
        const receipt = accepted.channel.seal(`peer/${peer}`, 'applied');
        accepted.sealedPassword = sealedPassword;
        accepted.channel = undefined;
        await this.options.apply(password);
        if (this.received !== accepted) return;
        accepted.sealedReceipt = receipt;
      }
      if (accepted.sealedPassword === sealedPassword && accepted.sealedReceipt) {
        this.options.send(peer, { round, sealedReceipt: accepted.sealedReceipt });
      }
      return;
    }

    if (exchangeKey?.length !== 33 || !utils.isValidPublicKey(exchangeKey)) return;
    if (room.self === room.host) {
      const offer = this.pending;
      if (!offer || offer.round !== round || offer.recipients.get(peer) !== uid || offer.ready.has(peer)) return;
      const nonce = binding(room, round, offer.key.publicKey, peer, exchangeKey);
      if (!await this.verify(msg, nonce, uid) || offer !== this.pending || offer.ready.has(peer)) return;
      const shared = getSharedSecret(offer.key.secretKey, exchangeKey);
      offer.ready.set(peer, new SignalingEnvelope(nonce, bytesToHex(shared)));
      shared.fill(0);
      offer.outbox.delete(peer);
      if (!offer.outbox.size) offer.finish(true);
    } else if (peer === room.host) {
      if (!await this.verify(msg, binding(room, round, exchangeKey), uid)) return;
      const live = this.options.current();
      if (!live || live.roomId !== room.roomId || live.host !== peer || live.authorityEpoch !== room.authorityEpoch) return;
      const prior = this.received;
      if (prior?.host === peer && prior.epoch === room.authorityEpoch && round <= prior.round) {
        if (round === prior.round && prior.channel && prior.reply) this.options.send(peer, prior.reply);
        return;
      }
      const key = keygen();
      const nonce = binding(room, round, exchangeKey, room.self, key.publicKey);
      const shared = getSharedSecret(key.secretKey, exchangeKey);
      const channel = new SignalingEnvelope(nonce, bytesToHex(shared));
      shared.fill(0);
      key.secretKey.fill(0);
      const offer: MemberOffer = { round, epoch: room.authorityEpoch, host: peer, channel };
      this.received = offer;
      offer.reply = await this.sign(room, nonce, round, key.publicKey);
      if (this.received === offer) this.options.send(peer, offer.reply);
    }
  }
}
