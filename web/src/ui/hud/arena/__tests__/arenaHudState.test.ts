import { describe, expect, it } from 'vitest';
import { MatchStage } from '@/contracts';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { resolveHudPenalty, resolveHudSeat } from '../arenaHudState';

const snapshot = new RefereeEngine2027('rmuc2027_7v7', () => 0.4).getSnapshot();
const robot = {
  ...snapshot.robots[0],
  isAlive: false, isOnline: true, isRedCardEjected: false, screenBlockSeconds: 2, yellowCards: 1,
};

describe('competition screen ownership', () => {
  it('keeps a spectator attached to the robot without adopting its penalty or respawn mask', () => {
    const seat = resolveHudSeat(snapshot, {
      viewerTeam: robot.team, isSpectator: true, localRobotId: robot.robotId, attachedRobotId: robot.robotId,
    }, () => robot);
    expect(seat.possessedRobot).toBe(robot);
    expect(seat.focusRobotId).toBe(robot.robotId);
    expect(seat.mapTeam).toBe('spectator');
    expect(seat.localRobot).toBeUndefined();
    expect(seat.activePlayerRobot).toBeUndefined();
    expect(resolveHudPenalty(MatchStage.InProgress, seat.localRobot, seat.resolvedIsSpectator)).toEqual({
      resolvedPenalty: null, mask: null, competitionBlocked: false,
    });
  });

  it('prioritizes a seated player’s yellow card over respawn and removes both at settlement', () => {
    const seat = resolveHudSeat(snapshot, {
      viewerTeam: robot.team, localRobotId: robot.robotId, attachedRobotId: null,
    }, () => robot);
    expect(seat.activePlayerRobot).toBe(robot);
    const penalty = resolveHudPenalty(MatchStage.InProgress, seat.localRobot, seat.resolvedIsSpectator);
    expect(penalty.mask).toBe('yellow');
    expect(penalty.competitionBlocked).toBe(true);
    expect(resolveHudPenalty(MatchStage.InProgress, seat.localRobot, false, null).mask).toBe('respawn');
    expect(resolveHudPenalty(MatchStage.Settlement, seat.localRobot, false, penalty.resolvedPenalty)).toEqual({
      resolvedPenalty: null, mask: null, competitionBlocked: false,
    });
  });
});
