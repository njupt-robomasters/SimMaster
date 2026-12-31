import { resolveRobotPowerRails } from '@/contracts';
import type { WebLocalSession } from '@/sim/WebLocalSession';
import { PlayerActionType, type PlayerActionReqMsg, type PropPoseStateMsg, type RefereeCommandMsg } from '../ProtoCodec';
import type { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { arenaIdToWireMapId, decodeRefereeCommandAction, isValidRobotSeatForArena } from './ArenaMapCodec';
import type { RoomMatchPublisher } from './RoomMatchPublisher';

/** Applies Ch3 referee, player, and prop commands after checking room permissions and seat ownership. */
export class RoomGameActions {
  private outboundPlayerActionReqId = 0;

  constructor(
    private readonly mp: UnifiedMultiplayerManager,
    private readonly session: WebLocalSession,
    private readonly publisher: RoomMatchPublisher,
  ) {}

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

  receiveRefereeCommand(senderPeerId: string, cmd: RefereeCommandMsg): void {
    const snap = this.mp.getSnapshot();
    const sender = snap.members.find((m) => m.uid === senderPeerId && m.isVerifiedIdentity);
    if (!sender || !(sender.uid === snap.hostUid || sender.isAdmin)) return;
    const decoded = decodeRefereeCommandAction(cmd);
    if (!decoded) return;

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
    if (!sender) return;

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
            (req.overpower.mapId ?? 0) !== arenaIdToWireMapId(this.session.getArenaId()) ||
            (req.overpower.resetSequence ?? 0) !== Math.max(this.mp.getArenaEpoch(), this.session.getMonotonicResetSequence())) return;
        if (!ref.applyChassisOverpower(robotId)) return;
        break;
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
