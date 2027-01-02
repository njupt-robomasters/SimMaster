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
  /** @deprecated Type-only compatibility alias for callers outside `net/`; wire uses `rfidMask1`/`rfidMask2`. */
  rfidMask_1?: number;
  /** @deprecated Type-only compatibility alias for callers outside `net/`; wire uses `rfidMask1`/`rfidMask2`. */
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
