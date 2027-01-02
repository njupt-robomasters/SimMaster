export const AmmoType = {
  AMMO_17MM: 0,
  AMMO_42MM: 1,
} as const;
export type AmmoTypeValue = (typeof AmmoType)[keyof typeof AmmoType];

export const HitTargetType = {
  HIT_TARGET_ARMOR: 0,
  HIT_TARGET_RUNE: 1,
} as const;
export type HitTargetTypeValue = (typeof HitTargetType)[keyof typeof HitTargetType];

export const FieldDevice = {
  BASE: 0,
  STATION: 1,
  ENERGY: 2,
  OUTPOST: 3,
  CORE: 4,
} as const;
export type FieldDeviceValue = (typeof FieldDevice)[keyof typeof FieldDevice];

export const FieldOperation = {
  EDIT: 0,
  RESET_DEVICE: 1,
  RESET_ALL: 2,
  INTERACT_STEP: 3,
  NEXT_STEP: 4,
  INTERACT_AUTO: 5,
  RESUME_AUTO: 6,
  PREVIEW_HP: 7,
} as const;
export type FieldOperationValue = (typeof FieldOperation)[keyof typeof FieldOperation];

export const PlayerActionType = {
  NONE: 0,
  BUY_AMMO: 1,
  BUY_HP: 2,
  CONFIRM_RESPAWN: 3,
  BUY_RESPAWN: 4,
  SELECT_PERFORMANCE: 5,
  REMOTE_AMMO: 6,
  TRIGGER_POWER_RUNE: 7,
  SELECT_PRACTICE_RUNE: 8,
  CHASSIS_OVERPOWER: 9,
  SENTRY_COMMAND: 10,
} as const;
export type PlayerActionTypeValue = (typeof PlayerActionType)[keyof typeof PlayerActionType];

// MuJoCo coordinates use Z-up meters and (x, y, z, w) quaternions.
export interface Vec3Proto {
  x?: number;
  y?: number;
  z?: number;
}

export interface QuatProto {
  x?: number;
  y?: number;
  z?: number;
  w?: number;
}

export interface OrePoseStateProto {
  oreId?: number;
  oreLevel?: number;
  position?: Vec3Proto;
  orientation?: QuatProto;
  holderRobotId?: number;
}

export interface FireShotMsg {
  shotId?: number;
  shooterId?: number;
  delayMs?: number;
  muzzlePos?: Vec3Proto;
  muzzleVel?: Vec3Proto;
  ammoType?: number;
  serverTimeMs?: number;
  protectHeat?: boolean;
  measuredSpeedMps?: number;
  mapId?: number;
  resetSequence?: number;
}

export interface ClientFrameMsg {
  clientTick?: number;
  packedRobot?: Uint8Array;
  ores?: OrePoseStateProto[];
  packedJoints?: Uint8Array;
}

export interface JointFrameMsg {
  robotId?: number;
  packedAngles?: Uint8Array;
}

export interface WorldFrameMsg {
  serverTimeUs?: number;
  packedRobots?: Uint8Array;
  ores?: OrePoseStateProto[];
  joints?: JointFrameMsg[];
  mapId?: number;
  manualOverrideMask?: number;
  baseOpenMask?: number;
}

export interface HitReportMsg {
  shotId?: number;
  attackerId?: number;
  targetType?: number;
  victimId?: number;
  armorId?: number;
  impactSpeed?: number;
  hitPosXMm?: number;
  hitPosYMm?: number;
  hitWorldPos?: Vec3Proto;
  flightTimeS?: number;
  ammoType?: number;
  mapId?: number;
  resetSequence?: number;
}

export interface PropPoseStateMsg {
  team?: number;
  device?: number;
  operation?: number;
  revision?: number;
  baseHp?: number;
  baseOpening?: number;
  baseOffsetMm?: number;
  stationDoor?: number;
  energySpec?: number;
  energyMotion?: number;
  outpostHp?: number;
  outpostSpin?: number;
  outpostColor?: number;
  difficulty?: number;
  coreTarget?: number;
  corePoseIndex?: number;
  corePoseValue?: number;
  energyTeam?: number;
  energyLitMask?: number;
  energyLockedMask?: number;
  outpostSpeedRadS?: number;
  outpostAngleRad?: number;
  coreTurnDeg?: number;
  coreShoulderDeg?: number;
  coreElbowDeg?: number;
  coreWristDeg?: number;
  coreYawDeg?: number;
  coreSpinDeg?: number;
  coreRollDeg?: number;
  coreLiftMm?: number;
  corePitchDeg?: number;
}

export interface PropOverrideCommandMsg {
  state?: PropPoseStateMsg;
  arenaEpoch?: number;
}

export interface RestingShotMsg {
  shooterId?: number;
  shotId?: number;
  position?: Vec3Proto;
  firedAtMs?: number;
  ammoType?: AmmoTypeValue;
}

export interface RestingShotsMsg {
  contacts?: RestingShotMsg[];
  resetSequence?: number;
  mapId?: number;
}

export interface SightGraphicMsg {
  name?: number;
  type?: number;
  layer?: number;
  color?: number;
  width?: number;
  x?: number;
  y?: number;
  endX?: number;
  endY?: number;
  radius?: number;
  startAngle?: number;
  endAngle?: number;
  fontSize?: number;
  text?: string;
}

export interface SightStateMsg {
  robotId?: number;
  mapId?: number;
  resetSequence?: number;
  roomCode?: string;
  joinSeq?: number;
  muzzleSpeed?: number;
  graphics?: SightGraphicMsg[];
}

export interface ChassisOverpowerMsg {
  mapId?: number;
  resetSequence?: number;
}

export interface PlayerActionReqMsg {
  reqId?: number;
  robotId?: number;
  action?: number;
  amount?: number;
  chassisPriority?: number;
  weaponPriority?: number;
  overpower?: ChassisOverpowerMsg;
  mapId?: number;
  resetSequence?: number;
}

export interface RefereeCommandMsg {
  action?: number;
  targetId?: number;
  value?: number;
}
