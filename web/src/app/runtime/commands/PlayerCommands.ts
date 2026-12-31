import { MatchStage, type PlayerActionKind } from '@/contracts';
import { canApplyPerformance, canSendPlayerAction, canUseOperatorRune } from '../PlayerEligibility';
import { logUserAction } from '@/logging';
import { PlayerActionType, type PlayerActionReqMsg } from '@/net';
import type { ChassisPriority, WeaponPriority } from '@/sim';
import { useAppStore } from '@/store';
import type { AppCommandBus } from '@/store/types';
import type { RuntimeCommandRegistrarDeps } from '../RuntimeCommandRegistrar';
import { publishHostMatchTickNow } from './RefereeCommands';

let nextPlayerActionReqId = 0;

function resolveActiveLocalRobotId(deps: Pick<RuntimeCommandRegistrarDeps, 'session'>): number {
  return deps.session.isSpectatorMode() ? 0 : deps.session.getLocalRobotId();
}

export function buildPlayerCommands(
  deps: Pick<RuntimeCommandRegistrarDeps, 'session' | 'multiplayer' | 'engineBridge' | 'sessionBridge'>,
): Partial<AppCommandBus> {
  return {
    sendPlayerAction: (action: PlayerActionKind, amount?: number) => {
      const robotId = resolveActiveLocalRobotId(deps);
      if (robotId <= 0) return;
      const snapshot = deps.session.getLatestMatchSnapshot();
      const robot = snapshot.robots.find((r) => r.robotId === robotId);
      if (!canSendPlayerAction(snapshot, robot, action)) return;
      logUserAction('player.action', {
        action,
        robotId,
        ...(amount !== undefined ? { amount } : {}),
      });
      const mpSnap = deps.multiplayer.getSnapshot();
      const inMp = Boolean(mpSnap.roomCode && mpSnap.status !== 'idle');

      // Publish the corrected pose on Ch0 immediately after self-righting.
      if (action === 'upright-robot') {
        if (inMp && !mpSnap.rules.allowRobotUpright) return;
        deps.session.sendPlayerAction(action, amount);
        if (deps.engineBridge?.isMcuHilActive?.()) {
          deps.engineBridge.sendPlayerAction?.(action, amount, robotId);
        }
        useAppStore.getState().setMatchSnapshot(deps.session.getLatestMatchSnapshot());
        if (inMp) {
          deps.sessionBridge?.pumpNow(Date.now(), true);
        }
        return;
      }

      // Authoritative gameplay actions on Guest route over Ch3 PlayerActionReq to Host.
      if (inMp && !mpSnap.isHost) {
        let req: PlayerActionReqMsg | null = null;
        switch (action) {
          case 'buy-ammo':
            req = {
              reqId: ++nextPlayerActionReqId,
              robotId,
              action: PlayerActionType.BUY_AMMO,
              ...(typeof amount === 'number' ? { amount } : {}),
            };
            break;
          case 'buy-hp':
            req = {
              reqId: ++nextPlayerActionReqId,
              robotId,
              action: PlayerActionType.BUY_HP,
            };
            break;
          case 'confirm-respawn':
            req = {
              reqId: ++nextPlayerActionReqId,
              robotId,
              action: PlayerActionType.CONFIRM_RESPAWN,
            };
            break;
          case 'buy-respawn':
            req = {
              reqId: ++nextPlayerActionReqId,
              robotId,
              action: PlayerActionType.BUY_RESPAWN,
            };
            break;
          case 'remote-ammo':
            req = {
              reqId: ++nextPlayerActionReqId,
              robotId,
              action: PlayerActionType.REMOTE_AMMO,
              ...(typeof amount === 'number' ? { amount } : {}),
            };
            break;
          case 'trigger-power-rune':
            req = {
              reqId: ++nextPlayerActionReqId,
              robotId,
              action: PlayerActionType.TRIGGER_POWER_RUNE,
            };
            break;
          case 'toggle-chassis-priority':
          case 'toggle-weapon-priority': {
            const refRobot = deps.session.getRefereeEngine().getRobotInternal(robotId);
            const curChassis: ChassisPriority = refRobot?.chassisPriority ?? 'health';
            const curWeapon: WeaponPriority = refRobot?.weaponPriority ?? 'cooling';
            const nextChassis: ChassisPriority =
              action === 'toggle-chassis-priority'
                ? curChassis === 'health'
                  ? 'power'
                  : 'health'
                : curChassis;
            const nextWeapon: WeaponPriority =
              action === 'toggle-weapon-priority'
                ? curWeapon === 'cooling'
                  ? 'burst'
                  : 'cooling'
                : curWeapon;
            req = {
              reqId: ++nextPlayerActionReqId,
              robotId,
              action: PlayerActionType.SELECT_PERFORMANCE,
              chassisPriority: nextChassis === 'power' ? 1 : 0,
              weaponPriority: nextWeapon === 'burst' ? 1 : 0,
            };
            break;
          }
          default:
            break;
        }
        if (req) {
          deps.multiplayer.sendPlayerActionIntent(req);
        }
        return;
      }

      deps.session.sendPlayerAction(action, amount);
      useAppStore.getState().setMatchSnapshot(deps.session.getLatestMatchSnapshot());
      if (inMp && mpSnap.isHost) {
        publishHostMatchTickNow(deps);
      }
    },

    selectPracticeRune: (large: boolean) => {
      const robotId = resolveActiveLocalRobotId(deps);
      const snapshot = deps.session.getLatestMatchSnapshot();
      const robot = snapshot.robots.find((r) => r.robotId === robotId);
      if (snapshot.stage !== MatchStage.NotStarted || !canUseOperatorRune(snapshot, robot)) return;
      const mpSnap = deps.multiplayer.getSnapshot();
      const inMp = Boolean(mpSnap.roomCode && mpSnap.status !== 'idle');
      if (inMp && !mpSnap.isHost) {
        deps.multiplayer.sendPlayerActionIntent({
          reqId: ++nextPlayerActionReqId,
          robotId,
          action: PlayerActionType.SELECT_PRACTICE_RUNE,
          amount: large ? 1 : 0,
        });
        return;
      }
      deps.session.selectPracticeRune(large);
      useAppStore.getState().setMatchSnapshot(deps.session.getLatestMatchSnapshot());
      if (inMp && mpSnap.isHost) {
        publishHostMatchTickNow(deps);
      }
    },

    setRobotPerformance: (robotId: number, chassisPriority: ChassisPriority, weaponPriority: WeaponPriority) => {
      if (robotId <= 0 || robotId !== resolveActiveLocalRobotId(deps)) return false;
      const snapshot = deps.session.getLatestMatchSnapshot();
      const robot = snapshot.robots.find((r) => r.robotId === robotId);
      if (!canApplyPerformance(snapshot, robot)) return false;
      const mpSnap = deps.multiplayer.getSnapshot();
      const inMp = Boolean(mpSnap.roomCode && mpSnap.status !== 'idle');
      if (inMp && !mpSnap.isHost) {
        return deps.multiplayer.sendPlayerActionIntent({
          reqId: ++nextPlayerActionReqId,
          robotId,
          action: PlayerActionType.SELECT_PERFORMANCE,
          chassisPriority: chassisPriority === 'power' ? 1 : 0,
          weaponPriority: weaponPriority === 'burst' ? 1 : 0,
        });
      }
      const ok = deps.session.getRefereeEngine().setPerformance(robotId, chassisPriority, weaponPriority);
      if (ok) {
        deps.session.applyAuthoritativeMatchTick(null);
        useAppStore.getState().setMatchSnapshot(deps.session.getLatestMatchSnapshot());
        if (inMp && mpSnap.isHost) {
          publishHostMatchTickNow(deps);
        }
      }
      return ok;
    },
  };
}
