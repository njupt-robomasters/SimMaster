import type { RobotBodyPaths } from '@/contracts/RobotAssetPaths';

export const robotBodyPaths: RobotBodyPaths = {
  visualPath: 'model/robot.glb',
  materialsPath: 'model/materials.json',
  physicsPath: 'physics/mujoco.xml',
};

export const robotBodyXml = '<mujoco><worldbody><body name="base_link"><freejoint name="root_free"/></body></worldbody></mujoco>';
