import { resolveRobotPowerRails } from '@/contracts';
import { isSentryId } from '@/sim/referee/refereeInternalTypes';
import type { WebLocalSession } from '@/sim/WebLocalSession';
import { PlayerActionType, type PlayerActionReqMsg, type PropPoseStateMsg, type RefereeCommandMsg } from '../ProtoCodec';
import type { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { arenaIdToWireMapId, decodeRefereeCommandAction, isValidRobotSeatForArena, RefereeWireAction } from './ArenaMapCodec';
import { canEditOwnRobot } from './robotEditAccess';
import type { RoomMatchPublisher } from './RoomMatchPublisher';

function isSentryCommand(robotId: number, command: number) {
  return isSentryId(robotId) && Number.isInteger(command) && command >= 0 && command < 2 ** 25;
}

/** Applies Ch3 referee, player, and prop commands after checking room permissions and seat ownership. */
export class RoomGameActions {
  private outboundPlayerActionReqId = 0;

  constructor(
    private readonly mp: UnifiedMultiplayerManager,
    private readonly session: WebLocalSession,
    private readonly publisher: RoomMatchPublisher,
    private readonly onLocalUpright?: (robotId: number) => void,
  ) {}

  localSentryCommand(robotId: number, command: number): boolean {
    if (this.mp.isMutationFrozen() || this.session.isSpectatorMode() ||
        this.session.getLocalRobotId() !== robotId || !isSentryCommand(robotId, command)) return false;
    const snap = this.mp.getSnapshot();
    if (!snap.roomCode) return this.executeSentry(robotId, command);
    const self = snap.members.find(m => m.uid === this.mp.getSelfPeerId());
    if (!self?.isVerifiedIdentity || !self.isOnline || self.role !== 0 || self.robotId !== robotId ||
        snap.arenaId !== this.session.getArenaId()) return false;
    if (snap.isHost) return this.executeSentry(robotId, command);
    return this.mp.sendPlayerActionIntent({
      reqId: ++this.outboundPlayerActionReqId, robotId, action: PlayerActionType.SENTRY_COMMAND, amount: command,
      mapId: arenaIdToWireMapId(snap.arenaId), resetSequence: this.controlSequence(),
    });
  }

  private controlSequence() {
    return Math.max(this.mp.getArenaEpoch(), this.session.getMonotonicResetSequence());
  }

  private executeSentry(robotId: number, command: number): boolean {
    const ref = this.session.getRefereeEngine();
    const before = ref.sequence;
    const accepted = ref.executeSentryCommand(robotId, command);
    // 0x0120 commits lower bits even when a later operation fails. Repeats can also be no-ops.
    if (ref.sequence !== before) {
      this.session.applyAuthoritativeMatchTick(null);
      if (this.mp.getSnapshot().isHost) this.publisher.publishNow();
      else this.publisher.publishSnapshot();
    }
    return accepted;
  }

  localOverpower(robotId: number, isHost: boolean): void {
    if (robotId <= 0) return;
    if (isHost) {
      this.publisher.publishNow();
      return;
    }
    this.mp.sendPlayerActionIntent({
      reqId: ++this.outboundPlayerActionReqId,
      robotId,
      action: PlayerActionType.CHASSIS_OVERPOWER,
      overpower: {
        mapId: arenaIdToWireMapId(this.session.getArenaId()),
        resetSequence: Math.max(this.mp.getArenaEpoch(), this.session.getLatestMatchSnapshot().resetSequence),
      },
    });
  }

  uprightRobot(robotId: number): void {
    const snap = this.mp.getSnapshot();
    if (this.mp.isMutationFrozen() || !isValidRobotSeatForArena(this.session.getArenaId(), robotId)) return;
    const member = snap.members.find(m => m.isOnline && m.role === 0 && m.robotId === robotId);
    if (snap.isHost && member && member.uid !== snap.hostUid) {
      this.mp.sendEnvelope({
        refereeCmd: {
          action: RefereeWireAction.UprightRobot,
          targetId: robotId,
          mapId: arenaIdToWireMapId(snap.arenaId),
          resetSequence: this.controlSequence(),
        },
      }, member.uid);
      return;
    }
    const self = !this.session.isSpectatorMode() && this.session.getLocalRobotId() === robotId;
    if (snap.roomCode && !snap.isHost && (!self || member?.uid !== this.mp.getSelfPeerId())) return;
    this.session.getPhysicsBridge().uprightRobot(robotId);
    if (self) this.onLocalUpright?.(robotId);
  }

  receiveRefereeCommand(senderPeerId: string, cmd: RefereeCommandMsg): void {
    const snap = this.mp.getSnapshot();
    const sender = snap.members.find((m) => m.uid === senderPeerId && m.isVerifiedIdentity);
    if (!sender?.isOnline || snap.arenaId !== this.session.getArenaId()) return;
    if ((cmd.mapId ?? 0) !== arenaIdToWireMapId(snap.arenaId) ||
        (cmd.resetSequence ?? 0) !== this.controlSequence()) return;
    if (!snap.isHost) {
      if (sender.uid === snap.hostUid && cmd.action === RefereeWireAction.UprightRobot && cmd.targetId) {
        this.uprightRobot(cmd.targetId);
      }
      return;
    }
    if (!sender.isAdmin && sender.uid !== snap.hostUid &&
        !canEditOwnRobot(sender, this.session.getLatestMatchSnapshot().stage, cmd)) return;
    const decoded = decodeRefereeCommandAction(cmd);
    if (!decoded) return;
    if (decoded.action === 'upright-robot') {
      if (decoded.targetId) this.uprightRobot(decoded.targetId);
      return;
    }

    if (decoded.action === 'set-red-gold' || decoded.action === 'set-blue-gold') {
      const isBlue = decoded.action === 'set-blue-gold';
      const cur = isBlue
        ? this.session.getLatestMatchSnapshot().blueGold
        : this.session.getLatestMatchSnapshot().redGold;
      const delta = (decoded.value ?? cur) - cur;
      this.session.applyRefereeCommand('add-gold', isBlue ? 2 : 1, delta);
    } else {
      this.session.applyRefereeCommand(decoded.action, decoded.targetId, decoded.value);
    }

    if (decoded.action === 'reset') {
      const latestResetSeq = this.session.getLatestMatchSnapshot().resetSequence;
      if (this.mp.getArenaEpoch() < latestResetSeq) {
        this.mp.bumpArenaEpoch(latestResetSeq);
      }
    }
    this.publisher.publishNow(decoded.action === 'reset');
  }

  receivePlayerAction(senderPeerId: string, req: PlayerActionReqMsg): void {
    const snap = this.mp.getSnapshot();
    const sender = snap.members.find((m) => m.uid === senderPeerId && m.isVerifiedIdentity);
    if (!sender?.isOnline || snap.arenaId !== this.session.getArenaId()) return;

    const expectedMapId = arenaIdToWireMapId(snap.arenaId);
    const expectedResetSeq = this.controlSequence();
    if (req.action !== PlayerActionType.CHASSIS_OVERPOWER) {
      if ((req.mapId ?? 0) !== expectedMapId || (req.resetSequence ?? 0) !== expectedResetSeq) return;
    }

    const isPrivileged = Boolean(sender.isAdmin || sender.uid === snap.hostUid);
    const robotId = typeof req.robotId === 'number' && req.robotId > 0 ? req.robotId : sender.robotId;
    if (!Number.isInteger(robotId) || robotId <= 0 || !isValidRobotSeatForArena(this.session.getArenaId(), robotId)) {
      return;
    }
    if (!isPrivileged && (sender.role !== 0 || sender.robotId <= 0 || sender.robotId !== robotId)) {
      return;
    }

    const ref = this.session.getRefereeEngine();
    let respawned = false;
    switch (req.action) {
      case PlayerActionType.BUY_AMMO:
        if (req.amount !== undefined && (!Number.isInteger(req.amount) || req.amount <= 0 || req.amount > 10_000)) return;
        ref.buyAmmo(robotId, { amount: req.amount });
        break;
      case PlayerActionType.BUY_HP:
        ref.buyRemoteHealth(robotId);
        break;
      case PlayerActionType.CONFIRM_RESPAWN:
        if (ref.isPractice) {
          respawned = ref.respawnOutsideMatch(robotId) || ref.beginRespawn(robotId);
        } else {
          respawned = ref.beginRespawn(robotId) || ref.respawnOutsideMatch(robotId);
        }
        break;
      case PlayerActionType.BUY_RESPAWN:
        respawned = ref.buyRespawn(robotId).accepted;
        break;
      case PlayerActionType.SELECT_PERFORMANCE:
        ref.setPerformance(
          robotId,
          req.chassisPriority === 1 ? 'power' : 'health',
          req.weaponPriority === 1 ? 'burst' : 'cooling',
        );
        break;
      case PlayerActionType.REMOTE_AMMO:
        if (req.amount !== undefined && (!Number.isInteger(req.amount) || req.amount <= 0 || req.amount > 10_000)) return;
        ref.buyAmmo(robotId, { remote: true, amount: req.amount });
        break;
      case PlayerActionType.TRIGGER_POWER_RUNE:
        ref.triggerPowerRune(robotId);
        break;
      case PlayerActionType.SELECT_PRACTICE_RUNE:
        ref.selectPracticeRune(robotId, Boolean(req.amount));
        break;
      case PlayerActionType.CHASSIS_OVERPOWER:
        if (!sender.isOnline || sender.role !== 0 || sender.robotId !== robotId || !req.overpower ||
            (req.overpower.mapId ?? 0) !== expectedMapId ||
            (req.overpower.resetSequence ?? 0) !== expectedResetSeq) return;
        if (!ref.applyChassisOverpower(robotId)) return;
        break;
      case PlayerActionType.SENTRY_COMMAND:
        if (!snap.isHost || !sender.isOnline || sender.role !== 0 || sender.robotId !== req.robotId ||
            !isSentryCommand(robotId, req.amount ?? 0)) return;
        this.executeSentry(robotId, req.amount ?? 0);
        return;
      default:
        return;
    }

    if (respawned) {
      const postSnap = ref.getSnapshot();
      const revived = postSnap.robots.find((r) => r.robotId === robotId);
      if (revived) {
        const rails = resolveRobotPowerRails(revived, postSnap);
        this.session.getPhysicsBridge().setChassisPowerLimit(
          revived.robotId,
          revived.chassisPowerLimitWatts,
          revived.chassisCutSeconds,
          rails.chassisPowerOn,
          rails.gimbalPowerOn,
        );
      }
    }

    this.session.applyAuthoritativeMatchTick(null);
    this.publisher.publishNow();
  }

  receivePropOverride(senderPeerId: string, prop: PropPoseStateMsg, isHost: boolean): void {
    const snap = this.mp.getSnapshot();
    if (isHost) {
      const sender = snap.members.find((m) => m.uid === senderPeerId && m.isVerifiedIdentity);
      if (!sender || !(sender.uid === snap.hostUid || sender.isAdmin)) return;
      this.session.applyPropPoseState(prop);
      this.mp.publishAuthoritativePropOverride(prop);
      this.publisher.publishNow();
      return;
    }

    const actingHost = snap.hostUid;
    const isAuthoritativeHost = Boolean(actingHost && senderPeerId === actingHost);
    if (!isAuthoritativeHost) return;
    this.session.applyPropPoseState(prop);
    this.publisher.publishSnapshot();
  }
}
