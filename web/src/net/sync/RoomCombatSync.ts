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

const MAX_DEDUP_ENTRIES = 2048;

function addBoundedKey(set: Set<string>, key: string): boolean {
  if (set.has(key)) return false;
  if (set.size >= MAX_DEDUP_ENTRIES) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
  return true;
}

// Guests only consume the current host's relay. The host checks each sender before touching deduplication state.
type CombatSource = RoomMemberView | 'relay';

function combatSource(snap: MultiplayerSnapshot, senderPeerId: string, isHost: boolean): CombatSource | null {
  if (!isHost) return snap.hostUid && senderPeerId === snap.hostUid ? 'relay' : null;
  return snap.members.find(m => m.uid === senderPeerId && m.isVerifiedIdentity && m.isOnline) ?? null;
}

function mayReport(source: CombatSource, shooterId: number, snap: MultiplayerSnapshot): boolean {
  return source === 'relay' || source.isAdmin || source.uid === snap.hostUid ||
    (source.role === 0 && source.robotId === shooterId);
}

/** Ch2 fire and hit events share projectile identities with the less frequent Ch1 resting contacts. */
export class RoomCombatSync {
  private readonly projectiles = new RoomProjectiles();
  private fallbackShotSequence = 0;
  private readonly fallbackShotPrefix = new DataView(getRandomBytes(2).buffer).getUint16(0);
  private readonly acceptedHostShots = new Set<string>();
  private readonly seenShots = new Set<string>();
  private readonly seenHits = new Set<string>();
  private readonly seenResting = new Set<string>();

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
    this.acceptedHostShots.clear();
    this.seenShots.clear();
    this.seenHits.clear();
    this.seenResting.clear();
  }

  acceptLocalHit(hit: ArmorHitEvent0x0206): boolean {
    const canonicalShotId = this.projectiles.get(hit.shotId)?.wireId ?? hit.shotId;
    return !this.seenHits.has(`${hit.shooterId}:${canonicalShotId}`);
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
    const sent = this.mp.sendRestingBatch({
      contacts: pending.map(({ shot, wireId }) => ({
        shooterId: shot.shooterId,
        shotId: wireId,
        position: { ...shot.position },
        firedAtMs: nowMs,
        ammoType: shot.ammoType === '42mm' ? AmmoType.AMMO_42MM : AmmoType.AMMO_17MM,
      })),
      resetSequence: Math.max(this.mp.getArenaEpoch(), this.session.getLatestMatchSnapshot().resetSequence),
      mapId: arenaIdToWireMapId(this.session.getArenaId()),
    }, actingHost ? { only: actingHost } : undefined);
    if (!sent) return;
    for (const entry of pending) {
      this.projectiles.markSent(entry);
      addBoundedKey(this.seenResting, `${entry.shot.shooterId}:${entry.wireId}`);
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
    addBoundedKey(this.seenShots, key);
    if (this.isHost()) addBoundedKey(this.acceptedHostShots, key);
    this.send({ fireShot: fireMessage(shot, shotId, policy, this.nowFn()) });
  }

  publishHit(hit: ArmorHitEvent0x0206): void {
    // Only report hits for locally originated shots (or authoritative host hits) once per (attackerId, canonicalShotId).
    const tracked = this.projectiles.get(hit.shotId);
    if (!tracked?.local && !this.isHost()) return;
    const canonicalShotId = tracked?.wireId ?? hit.shotId;
    const hitKey = `${hit.shooterId}:${canonicalShotId}`;
    if (!addBoundedKey(this.seenHits, hitKey)) return;
    this.send({ hitReport: hitMessage(hit, canonicalShotId) });
  }

  receiveShot(senderPeerId: string, shot: FireShotMsg): void {
    const shooterId = shot.shooterId ?? 0;
    const shotId = shot.shotId ?? 0;
    const snap = this.mp.getSnapshot();
    const localArenaId = this.session.getArenaId();
    if (localArenaId !== snap.arenaId) return;
    if (shooterId <= 0 || !isValidRobotSeatForArena(localArenaId, shooterId)) return;

    const source = combatSource(snap, senderPeerId, this.isHost());
    if (!source || !mayReport(source, shooterId, snap)) return;
    const senderJoinSeq = source === 'relay'
      ? snap.members.find(m => m.isVerifiedIdentity && m.role === 0 && m.robotId === shooterId)?.joinSeq
      : source.joinSeq;

    const data = readShot(shot);
    if (!data) return;
    const { pos, vel, speedMps } = data;
    const dedupKey = `${shooterId}:${shotId}`;
    if (!addBoundedKey(this.seenShots, dedupKey)) return;
    this.mp.recordRoomShot(senderJoinSeq, shotId);

    const ammoType = shot.ammoType === AmmoType.AMMO_42MM ? '42mm' : '17mm';

    // Only the host deducts ammo and applies heat and fire locks.
    if (this.isHost()) {
      const ref = this.session.getRefereeEngine();
      const refRobot = ref.getRobotInternal(shooterId);
      if (!refRobot?.isOnline) return;
      const previousStage = ref.currentStage;
      const perm = ref.tryFire(shooterId, speedMps, {
        heavy: ammoType === '42mm',
        shotId,
        protectHeat: Boolean(shot.protectHeat),
        measuredDischarge: Boolean(shot.measuredSpeedMps),
      });
      this.session.invalidateRemoteCombat();
      this.publisher.queueCombat(previousStage, this.isHost());
      if (!perm.allowed) return;
      if (shotId > 0) {
        addBoundedKey(this.acceptedHostShots, dedupKey);
      }
    }

    // Ch1 may already have delivered the final position before this Ch2 fire event.
    if (!this.seenResting.has(dedupKey)) {
      const spawned = this.session.spawnRemoteProjectile({
        shooterId, position: pos, velocity: vel, ammoType, measuredSpeedMps: shot.measuredSpeedMps,
      });
      if (shotId > 0) this.projectiles.track(spawned, shotId, false);
    }

    // Host relays remote peer's FireShot to all OTHER peers, strictly excluding senderPeerId (zero echo).
    if (this.isHost()) this.mp.sendCombatRelay(senderPeerId, { fireShot: shot });
  }

  receiveHit(senderPeerId: string, hit: HitReportMsg): void {
    const attackerId = hit.attackerId ?? 0;
    const shotId = hit.shotId ?? 0;
    const snap = this.mp.getSnapshot();
    const localArenaId = this.session.getArenaId();
    if (localArenaId !== snap.arenaId) return;
    if (attackerId <= 0 || shotId <= 0 || !isValidRobotSeatForArena(localArenaId, attackerId)) return;

    const source = combatSource(snap, senderPeerId, this.isHost());
    if (!source || !mayReport(source, attackerId, snap)) return;
    const data = readHit(hit, attackerId, localArenaId);
    if (!data) return;

    const dedupKey = `${attackerId}:${shotId}`;
    if (this.isHost() && !this.acceptedHostShots.has(dedupKey)) return;
    if (!addBoundedKey(this.seenHits, dedupKey)) return;

    const previousStage = this.session.getRefereeEngine().currentStage;
    this.session.applyRemoteArmorHit(data);
    if (this.isHost()) this.mp.sendCombatRelay(senderPeerId, { hitReport: hit });
    this.publisher.queueCombat(previousStage, this.isHost());
  }

  receiveResting(senderPeerId: string, msg: RestingShotsMsg): void {
    const contacts = msg.contacts;
    if (!Array.isArray(contacts) || contacts.length === 0) return;

    const snap = this.mp.getSnapshot();
    const localArenaId = this.session.getArenaId();
    if (localArenaId !== snap.arenaId) return;
    if ((msg.mapId ?? 0) !== arenaIdToWireMapId(localArenaId)) return;
    const localArenaEpoch = this.mp.getArenaEpoch();
    if (typeof msg.resetSequence === 'number' && msg.resetSequence > 0 && msg.resetSequence < localArenaEpoch) {
      return;
    }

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
      if (!mayReport(source, shooterId, snap)) continue;
      const x = pos.x ?? 0;
      const y = pos.y ?? 0;
      const z = pos.z ?? 0;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;

      const kind = c.ammoType ?? AmmoType.AMMO_17MM;
      if (kind !== AmmoType.AMMO_17MM && kind !== AmmoType.AMMO_42MM) continue;
      const ammoType = kind === AmmoType.AMMO_42MM ? '42mm' : '17mm';
      const key = `${shooterId}:${shotId}`;
      if (this.seenResting.has(key)) continue;
      const existing = this.projectiles.findByWire(key);
      if (existing && existing.ammoType !== ammoType) continue;
      addBoundedKey(this.seenResting, key);
      this.session.addRemoteRestingShot({ shooterId, position: { x, y, z }, ammoType }, existing);
      freshContacts.push(c);
    }

    if (this.isHost() && freshContacts.length > 0) {
      const relayMsg: RestingShotsMsg = {
        contacts: freshContacts,
        resetSequence: msg.resetSequence ?? localArenaEpoch,
        mapId: arenaIdToWireMapId(localArenaId),
      };
      this.mp.sendRestingBatch(relayMsg, { except: senderPeerId });
    }
  }
}
