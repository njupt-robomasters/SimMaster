import type { RoomMemberView } from '@/contracts';
import { getRandomBytes } from '@/identity/cryptoPrimitives';
import type { ArmorHitEvent0x0206, ProjectileInstance } from '@/sim/combat/BallisticsEngine';
import type { ShotPolicy, WebLocalSession } from '@/sim/WebLocalSession';
import { MAX_RESTING_CONTACTS, RoomProjectiles } from '../multiplayer/CombatRelay';
import {
  AmmoType, type FireShotMsg, type HitReportMsg, type RestingShotMsg, type RestingShotsMsg,
} from '../ProtoCodec';
import type { MultiplayerSnapshot, UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { arenaIdToWireMapId, isValidRobotSeatForArena } from './ArenaMapCodec';
import { fireMessage, hitMessage, readHit, readShot } from './combatMessages';
import type { RoomMatchPublisher } from './RoomMatchPublisher';
import { CombatLedger } from './CombatLedger';

// Guests only consume the current host's relay. The host checks each sender before touching deduplication state.
type CombatSource = RoomMemberView | 'relay';

function combatSource(snap: MultiplayerSnapshot, senderPeerId: string, isHost: boolean): CombatSource | null {
  if (!isHost) return snap.hostUid && senderPeerId === snap.hostUid ? 'relay' : null;
  return snap.members.find(m => m.uid === senderPeerId && m.isVerifiedIdentity && m.isOnline) ?? null;
}

function mayReport(source: CombatSource, shooterId: number, originalOwner?: string): boolean {
  return source === 'relay' || source.uid === originalOwner || (source.role === 0 && source.robotId === shooterId);
}

/** Ch2 fire and hit events share projectile identities with the less frequent Ch1 resting contacts. */
export class RoomCombatSync {
  private readonly projectiles = new RoomProjectiles();
  private fallbackShotSequence = 0;
  private readonly fallbackShotPrefix = new DataView(getRandomBytes(2).buffer).getUint16(0);
  private readonly ledger = new CombatLedger();

  constructor(
    private readonly mp: UnifiedMultiplayerManager,
    private readonly session: WebLocalSession,
    private readonly publisher: RoomMatchPublisher,
    private readonly nowFn: () => number,
    private readonly isHost: () => boolean,
  ) {}

  clearRoom(): void {
    this.clearRound();
    this.fallbackShotSequence = 0;
  }

  clearRound(): void {
    this.projectiles.clear();
    this.publisher.discardCombat();
    this.ledger.clear();
  }

  private round() {
    return { resetSequence: this.mp.getArenaEpoch(), mapId: arenaIdToWireMapId(this.session.getArenaId()) };
  }

  private inRound(message: Pick<FireShotMsg, 'mapId' | 'resetSequence'>): boolean {
    const { resetSequence, mapId } = this.round();
    return (message.mapId ?? 0) === mapId && (message.resetSequence ?? 0) === resetSequence;
  }

  private sender(senderPeerId: string, shooterId: number, originalOwner?: string) {
    const snap = this.mp.getSnapshot();
    if (snap.arenaId !== this.session.getArenaId() || !isValidRobotSeatForArena(snap.arenaId, shooterId)) return;
    const source = combatSource(snap, senderPeerId, this.isHost());
    if (!source || !mayReport(source, shooterId, originalOwner)) return;
    if (source === 'relay' && originalOwner) return { owner: originalOwner };
    // A relay keeps its original pilot identity when the receiving guest becomes host.
    const pilot = source === 'relay'
      ? snap.members.find(m => m.isVerifiedIdentity && m.role === 0 && m.robotId === shooterId)
      : source;
    return { owner: pilot?.uid ?? senderPeerId, joinSeq: pilot?.joinSeq };
  }

  acceptLocalHit(hit: ArmorHitEvent0x0206): boolean | 'notify' {
    const tracked = this.projectiles.get(hit.shotId);
    if (!tracked) return !this.mp.getSnapshot().roomCode;
    return this.ledger.localDecision(`${hit.shooterId}:${tracked.wireId}`, !tracked.local && !this.isHost());
  }

  private send(message: { fireShot: FireShotMsg } | { hitReport: HitReportMsg }): void {
    if (this.isHost()) {
      this.mp.sendEnvelope(message);
    } else {
      const actingHost = this.mp.getSnapshot().hostUid;
      if (actingHost) this.mp.sendEnvelope(message, actingHost);
    }
  }

  publishResting(nowMs: number): void {
    const pending = this.projectiles.pendingResting();
    if (!pending.length) return;
    const actingHost = this.isHost() ? undefined : this.mp.getSnapshot().hostUid;
    if (!this.isHost() && !actingHost) return;
    const firedAtMs = Math.max(0, Math.round(nowMs));
    const sent = this.mp.sendRestingBatch({
      contacts: pending.map(({ shot, wireId }) => ({
        shooterId: shot.shooterId,
        shotId: wireId,
        position: { ...shot.position },
        firedAtMs,
        ammoType: shot.ammoType === '42mm' ? AmmoType.AMMO_42MM : AmmoType.AMMO_17MM,
      })),
      ...this.round(),
    }, actingHost ? { only: actingHost } : undefined);
    if (!sent) return;
    for (const entry of pending) {
      this.projectiles.markSent(entry);
      this.ledger.rest(`${entry.shot.shooterId}:${entry.wireId}`);
    }
  }

  publishShot(shot: ProjectileInstance, policy: ShotPolicy): void {
    // The upper 16 bits identify this admission. Advance the low bits only on local
    // fire, so mirrored projectiles cannot consume the sequence or shorten its wrap.
    const snap = this.mp.getSnapshot();
    const self = this.mp.getSelfPeerId();
    const member = snap.members.find((member) => member.uid === self);
    const joinSeq = member?.joinSeq;
    const prefix = joinSeq || this.fallbackShotPrefix;
    const previous = joinSeq ? this.mp.lastShotSequence(joinSeq) : this.fallbackShotSequence;
    const seq = (previous % 0xffff) + 1;
    const shotId = (prefix & 0xffff) * 0x10000 + seq;
    // Any verified peer can become the acting host before the next MatchTick.
    if (joinSeq) this.mp.recordRoomShot(joinSeq, shotId);
    else this.fallbackShotSequence = seq;
    this.projectiles.track(shot, shotId, true);
    const key = `${shot.shooterId}:${shotId}`;
    this.ledger.admit(key, self, shot.ammoType);
    this.send({ fireShot: { ...fireMessage(shot, shotId, policy, Math.max(0, Math.round(this.nowFn()))), ...this.round() } });
  }

  publishHit(hit: ArmorHitEvent0x0206): void {
    if (hit.remote) return;
    const tracked = this.projectiles.get(hit.shotId);
    if (!tracked) return;
    const key = `${hit.shooterId}:${tracked.wireId}`;
    const predicted = !tracked.local && !this.isHost();
    const owner = this.ledger.recordLocal(key, hit.targetId, predicted);
    if (!owner || predicted) return;
    const payload = { hitReport: { ...hitMessage(hit, tracked.wireId), ...this.round() } };
    // Broadcast authoritative host hits to ALL peers (including shooter); CombatLedger.receive deduplicates idempotently.
    this.send(payload);
  }

  receiveShot(senderPeerId: string, shot: FireShotMsg): void {
    if (!this.inRound(shot)) return;
    const shooterId = shot.shooterId ?? 0;
    const shotId = shot.shotId ?? 0;
    const sender = this.sender(senderPeerId, shooterId);
    if (!sender) return;
    const data = readShot(shot);
    if (!data) return;
    const { pos, vel, speedMps, ammoType } = data;
    const key = `${shooterId}:${shotId}`;
    if (this.ledger.hasShot(key)) return;
    this.mp.recordRoomShot(sender.joinSeq, shotId);

    if (this.isHost()) {
      const ref = this.session.getRefereeEngine();
      if (!ref.getRobotInternal(shooterId)?.isOnline || ammoType !== this.session.getLauncherAmmoType(shooterId)) {
        this.ledger.deny(key);
        return;
      }
      const previousStage = ref.currentStage;
      const perm = ref.tryFire(shooterId, speedMps, {
        heavy: ammoType === '42mm', shotId, protectHeat: Boolean(shot.protectHeat),
        measuredDischarge: Boolean(shot.measuredSpeedMps),
      });
      this.session.invalidateRemoteCombat();
      this.publisher.queueCombat(previousStage, true);
      if (!perm.allowed) {
        this.ledger.deny(key);
        return;
      }
    }

    const earlyHit = this.ledger.admit(key, sender.owner, ammoType);
    // Ch1 may already have delivered the final position before this Ch2 fire event.
    if (!this.ledger.hasRested(key)) {
      const spawned = this.session.spawnRemoteProjectile({
        shooterId, position: pos, velocity: vel, ammoType, measuredSpeedMps: shot.measuredSpeedMps,
      });
      this.projectiles.track(spawned, shotId, false);
    }
    if (this.isHost()) this.mp.sendCombatRelay(senderPeerId, { fireShot: shot });
    if (earlyHit) this.receiveHit(senderPeerId, earlyHit);
  }

  receiveHit(senderPeerId: string, hit: HitReportMsg): void {
    if (!this.inRound(hit)) return;
    const attackerId = hit.attackerId ?? 0;
    const shotId = hit.shotId ?? 0;
    const key = `${attackerId}:${shotId}`;
    const sender = this.sender(senderPeerId, attackerId, this.ledger.owner(key));
    if (!sender || shotId <= 0) return;
    const data = readHit(hit, attackerId, this.session.getArenaId());
    if (!data) return;
    const decision = this.ledger.receive(key, sender.owner, data.ammoType, hit);
    if (!decision) return;

    const previousStage = this.session.getRefereeEngine().currentStage;
    const mirror = this.projectiles.findByWire(key);
    if (mirror) mirror.hasHitTarget = true;
    const accepted = this.session.applyRemoteArmorHit({
      ...data, ...decision, spawnTimeSeconds: mirror?.spawnTimeSeconds, confirmedByHost: !this.isHost(),
    });
    if (!accepted) return;
    if (this.isHost()) this.mp.sendCombatRelay(senderPeerId, { hitReport: hit });
    this.publisher.queueCombat(previousStage, this.isHost());
  }

  receiveResting(senderPeerId: string, msg: RestingShotsMsg): void {
    const contacts = msg.contacts;
    if (!Array.isArray(contacts) || contacts.length === 0) return;

    const snap = this.mp.getSnapshot();
    const localArenaId = this.session.getArenaId();
    if (localArenaId !== snap.arenaId) return;
    if (!this.inRound(msg)) return;

    const source = combatSource(snap, senderPeerId, this.isHost());
    if (!source) return;

    const freshContacts: RestingShotMsg[] = [];
    const limit = Math.min(contacts.length, MAX_RESTING_CONTACTS);
    for (let i = 0; i < limit; i++) {
      const c = contacts[i];
      const shooterId = c?.shooterId ?? 0;
      const shotId = c?.shotId ?? 0;
      const pos = c?.position;
      if (shooterId <= 0 || shotId <= 0 || !pos || !isValidRobotSeatForArena(localArenaId, shooterId)) continue;
      const key = `${shooterId}:${shotId}`;
      if (!mayReport(source, shooterId, this.ledger.owner(key))) continue;
      const x = pos.x ?? 0;
      const y = pos.y ?? 0;
      const z = pos.z ?? 0;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;

      const kind = c.ammoType ?? AmmoType.AMMO_17MM;
      if (kind !== AmmoType.AMMO_17MM && kind !== AmmoType.AMMO_42MM) continue;
      const ammoType = kind === AmmoType.AMMO_42MM ? '42mm' : '17mm';
      if (this.ledger.hasRested(key)) continue;
      const existing = this.projectiles.findByWire(key);
      if (existing && existing.ammoType !== ammoType) continue;
      this.ledger.rest(key);
      this.session.addRemoteRestingShot({ shooterId, position: { x, y, z }, ammoType }, existing);
      freshContacts.push(c);
    }

    if (this.isHost() && freshContacts.length > 0) {
      const relayMsg: RestingShotsMsg = {
        contacts: freshContacts,
        ...this.round(),
      };
      this.mp.sendRestingBatch(relayMsg, { except: senderPeerId });
    }
  }
}
