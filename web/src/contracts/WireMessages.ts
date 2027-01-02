/** Pure Proto3 wire enums & message interfaces shared across `contracts`, `sim`, and `net`. */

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
  packedJoints?: Uint8Array;
}

export interface JointFrameMsg {
  robotId?: number;
  packedAngles?: Uint8Array;
}

export interface WorldFrameMsg {
  serverTimeUs?: number;
  packedRobots?: Uint8Array;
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
  mapId?: number;
  resetSequence?: number;
}

export const MatchWinReasonCode = {
  NONE: 0,
  BASE_DESTROYED: 1,
  ALL_ANNIHILATED: 2,
  VP_ZERO: 3,
  HIGHER_VP: 4,
  HIGHER_BASE_HP: 5,
  HIGHER_OUTPOST_HP: 6,
  HIGHER_DAMAGE: 7,
  HIGHER_LIVING_HP: 8,
  EARLIER_FIRST_DAMAGE: 9,
  HIGHER_AMMO_FIRED: 10,
  EARLIER_FIRST_SHOT: 11,
  DRAW: 12,
  ABORTED: 13,
  MANUAL_DECISION: 14,
  HIGHER_CONTROL: 15,
} as const;
export type MatchWinReasonCodeValue = (typeof MatchWinReasonCode)[keyof typeof MatchWinReasonCode];

export interface TerrainSyncState {
  awards?: number;
  lastCard?: number;
  startCard?: number;
  elapsed?: number;
  middle?: boolean;
  roadCooldown?: number;
  zoneGrace?: number[];
  fortressOrder?: number;
}

export interface RobotMatchStatusMsg {
  terrain?: TerrainSyncState;
  pendingRedCard?: boolean;
  healingRemainder?: number;
  offlineRemainder?: number;
  offlineModules?: number;
  moduleTimer?: number;
  launcher?: {
    offline?: boolean;
    installed?: boolean;
    lossRatio?: number;
    shotWindow?: number;
    inactive?: number;
    shotsAfterDeath?: number;
    blocked?: boolean;
  };
  sentry?: {
    semiAutomatic?: boolean;
    posture?: number;
    enhanced?: boolean;
    used?: number[];
    enhancedUsed?: number[];
    switchCooldown?: number;
    ammoPurchased?: number;
    remoteAmmoOrders?: number;
    remoteHealOrders?: number;
  };
  damageBreakdown?: {
    projectile17mm?: number;
    projectile42mm?: number;
    collision?: number;
    moduleOffline?: number;
    penalty?: number;
    armorHit?: number;
    overspeed?: number;
    overheat?: number;
    overpower?: number;
    offline?: number;
  };
  robotId?: number;
  hp?: number;
  maxHp?: number;
  heatLimit?: number;
  ammoRemaining?: number;
  level?: number;
  rfidMask1?: number;
  rfidMask2?: number;
  rfidMask_1?: number;
  rfidMask_2?: number;
  currentHeat?: number;
  cooling?: number;
  reserve?: number;
  experience?: number;
  online?: boolean;
  locked?: boolean;
  disabled?: boolean;
  combat?: number;
  respawn?: number;
  invulnerable?: number;
  chassis?: number;
  weapon?: number;
  damage?: number;
  kills?: number;
  supply?: boolean;
  delivery?: number;
  chassisPowerWatts?: number;
  experienceTenths?: number;
  isWeak?: boolean;
  invulnerableElapsed?: number;
  respawnPowerBoost?: number;
  respawnCount?: number;
  baseChassisPowerLimitWatts?: number;
  isFortressActive?: boolean;
  weaknessRemaining?: number;
  weaknessTotal?: number;
  invulnerableTotal?: number;
  pendingAmmoDelay?: number;
  pendingHealDelay?: number;
  respawnTotal?: number;
  pendingAmmo?: number;
  pendingHealAmount?: number;
  readBarRespawn?: boolean;
  redCardEjected?: boolean;
  yellowCards?: number;
  hasEverJoined?: boolean;
  yellowWindowSeconds?: number;
  screenBlockSeconds?: number;
  chassisCutSeconds?: number;
  sentryMinutesCollected?: number;
  penaltyPercent?: number;
  penaltyOffenderId?: number;
  fireLockRemainingSeconds?: number;
  fireLockTotalSeconds?: number;
  isMatchFireLocked?: boolean;
  isHeatLocked?: boolean;
  isLoggedOut?: boolean;
  heatAtLock?: number;
  lastAcceptedShot?: number;
  captureSeconds?: number;
  captureHoldSeconds?: number;
  overpowerRemainingSeconds?: number;
  customOverride?: boolean;
  customOverrideMask?: number;
  chassisPowerLimitWatts?: number;
  customCoolingRate?: number;
}

export interface TeamStatsMsg {
  control?: number;
  damage?: number;
  shots?: number;
  hp?: number;
  firstDamage?: number;
  firstShot?: number;
  logistics?: number;
  shield?: boolean;
  ammoPurchased?: number;
  dartWindowSeconds?: number;
  minimumBaseHp?: number;
  controlRemainder?: number;
  compensationSteps?: number;
  ammo42Purchased?: number;
  assemblyLevel?: number;
  outpostStoppedAt?: number;
  assemblyIncome?: number;
  assemblyClock?: number;
  maxBaseDeficit?: number;
  maxControlDeficit?: number;
  dualYellowCards?: number;
  warning?: { level?: number; offendingRobotId?: number; count?: number };
  assembly?: {
    difficulty?: number;
    immunityUsed?: number;
    offCard?: number;
    inPosition?: boolean;
    timeLeft?: number;
    escape?: number;
  };
  armor?: {
    used?: number;
    x?: number;
    y?: number;
    radius?: number;
    active?: boolean;
    shots?: number;
    recentShots?: number;
    recentHits?: number;
    hits?: number[];
  };
}

export interface ZoneStateMsg {
  id?: number;
  owner?: number;
  red?: number;
  blue?: number;
  redActive?: boolean;
  blueActive?: boolean;
}

export interface RuneSideTickMsg {
  stage?: number;
  large?: boolean;
  noTimeout?: boolean;
  opportunities?: number;
  completedLarge?: number;
  lit?: number;
  locked?: number;
  groups?: number;
  remaining?: number;
  armTime?: number;
  blanking?: number;
  bonusExperience?: number;
  rings?: number[];
  average?: number;
  inStepMode?: boolean;
  autoStepRemaining?: number;
}

export interface PowerRuneTickMsg {
  angle?: number;
  direction?: number;
  time?: number;
  amplitude?: number;
  frequency?: number;
  red?: RuneSideTickMsg;
  blue?: RuneSideTickMsg;
  granted?: number;
  practiceLarge?: boolean;
  stopped?: boolean;
}

export interface RobotBuffSnapshotMsg {
  robotId?: number;
  buffKind?: number;
  value?: number;
  remainingSeconds?: number;
  sourceCode?: number;
  totalDurationSeconds?: number;
  sustainedActive?: boolean;
  outpostSide?: number;
  sourceId?: number;
  customSource?: string;
}

export interface TerritoryControlStateMsg {
  team?: number;
  territoryKind?: number;
  fullOwner?: number;
  temporaryOwner?: number;
  captureProgressSeconds?: number;
  fullControlProgressSeconds?: number;
  redActive?: boolean;
  blueActive?: boolean;
  highGroundHolder?: number;
}

export interface MatchTickMsg {
  stage?: number;
  phaseRemainingSeconds?: number;
  redGold?: number;
  blueGold?: number;
  redBaseHp?: number;
  blueBaseHp?: number;
  redOutpostHp?: number;
  blueOutpostHp?: number;
  winnerTeam?: number;
  robots?: RobotMatchStatusMsg[];
  robotBuffs?: RobotBuffSnapshotMsg[];
  territories?: TerritoryControlStateMsg[];
  winReasonCode?: number;
  elapsed?: number;
  red?: TeamStatsMsg;
  blue?: TeamStatsMsg;
  zones?: ZoneStateMsg[];
  format?: number;
  stoppedOutposts?: number;
  redRebuilds?: number;
  blueRebuilds?: number;
  openBaseMask?: number;
  redOutpostOwner?: number;
  blueOutpostOwner?: number;
  totalSeconds?: number;
  pausedFromPhase?: number;
  redScore?: number;
  blueScore?: number;
  sequence?: number;
  eventSequence?: number;
  heatAccumulator?: number;
  currentRound?: number;
  totalRounds?: number;
  resetSequence?: number;
  redFortressSeconds?: number;
  blueFortressSeconds?: number;
  serverUnixMs?: number;
  metaRevision?: number;
  memberRttMs?: number[];
  redFortressSpent?: number;
  blueFortressSpent?: number;
  rune?: PowerRuneTickMsg;
}
