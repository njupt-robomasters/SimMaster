import { expect, it } from 'vitest';
import { ArenaPropController } from '../../ArenaPropController';
import { KinematicFallbackWorld } from '../../physics/KinematicFallbackWorld';
import { RefereeEngine2027 } from '../../referee/RefereeEngine2027';
import { RobotManifestRegistry } from '../../RobotManifestRegistry';
import { assembleCombatTargets } from '../../sessionFrameAssembler';

it('projects only occupied robot bodies and uses current outpost ownership and base armor exposure', () => {
  const arena = 'rmuc2027_7v7';
  const referee = new RefereeEngine2027(arena, () => 0.5, { defaultRobotsOffline: true });
  const registry = new RobotManifestRegistry();
  const props = new ArenaPropController();
  const world = new KinematicFallbackWorld();
  world.setArena(arena);
  world.spawnRobot(3, registry.getSync('wheel_leg'));
  world.spawnRobot(4, registry.getSync('wheel_leg'));
  referee.setRobotOnline(3, true);
  referee.setRobotOnline(103, true);
  props.applyCommand({ type: 'setOutpostOwner', team: 'red', owner: 'blue' });
  props.applyCommand({ type: 'setBaseOpening', team: 'blue', opening: 1 });
  props.applyCommand({ type: 'setBaseOpening', team: 'red', opening: 0 });

  const targets = assembleCombatTargets(arena, referee.getSnapshot(), world.getAllRobotStates(), registry, props, referee);
  expect(targets.map(t => t.targetId)).toEqual([3, 11, 111, 10, 110]);
  expect(targets[0].armorPlates).toHaveLength(registry.getSync('wheel_leg').mounts.armor.length);
  expect(targets[1].team).toBe('blue');
  expect(targets[3].armorPlates).toHaveLength(3);
  expect(targets[4].armorPlates).toHaveLength(6);
});
