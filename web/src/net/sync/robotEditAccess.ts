import { MatchStage, type RoomMemberView } from '@/contracts';
import type { RefereeCommandMsg } from '../ProtoCodec';
import { encodeRefereeCommandAction, RefereeWireAction } from './ArenaMapCodec';

const SELF_EDITS = new Set<number>([
  RefereeWireAction.SetRobotHp,
  RefereeWireAction.SetRobotMaxHp,
  RefereeWireAction.SetRobotHeatLimit,
  RefereeWireAction.SetRobotCoolingRate,
  RefereeWireAction.SetRobotPowerLimit,
  RefereeWireAction.SetRobotLevel,
  RefereeWireAction.UprightRobot,
]);

export function canEditOwnRobot(
  sender: RoomMemberView | undefined,
  stage: number | undefined,
  command: RefereeCommandMsg,
): boolean {
  return stage === MatchStage.NotStarted && !!sender?.isVerifiedIdentity && sender.isOnline &&
    sender.role === 0 && sender.robotId > 0 && command.targetId === sender.robotId &&
    command.action !== undefined && SELF_EDITS.has(command.action);
}

export function robotCommandIntent(
  sender: RoomMemberView | undefined, stage: number | undefined,
  action: string, target?: number, value?: number,
): RefereeCommandMsg | null {
  const command = encodeRefereeCommandAction(action, target, value);
  return command && (sender?.isAdmin || canEditOwnRobot(sender, stage, command)) ? command : null;
}
