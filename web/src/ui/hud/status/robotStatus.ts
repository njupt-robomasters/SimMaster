import type { MatchRobotSnapshot, MatchSnapshot } from '@/contracts';
import { isHeavyId } from '@/sim/launcherSettings';
import { getInfantryLevelCap2027 } from '@/sim/referee/RuleSet2027';
import type { WebMatchSnapshot } from '@/sim/sessionFrameAssembler';
import {
  CHASSIS_BUFFER_CAPACITY_J, computeExpProgress, computeRobotUnitStatus,
  DEFAULT_SUPERCAP_CAPACITY_J, robotSupportsLevel,
} from '../hudUtils';

export interface ChassisEnergyOverrides {
  bufferEnergyJ?: number;
  superCapCapacityJ?: number;
  superCapEnabled?: boolean;
  powerLimitEnabled?: boolean;
}

function safeFinite(value: number | undefined, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clampEnergy(value: number, capacity: number) {
  return Math.max(0, Math.min(capacity, value));
}

export function chassisEnergyDisplay(
  robot: MatchRobotSnapshot,
  snapshot: WebMatchSnapshot,
  { bufferEnergyJ, superCapCapacityJ, superCapEnabled, powerLimitEnabled }: ChassisEnergyOverrides,
) {
  const telemetry = snapshot.localChassisEnergy;
  const localEnergy = telemetry?.robotId === robot.robotId ? telemetry : undefined;
  const unlimited = robot.chassisPowerLimitWatts >= 65535;
  const resolvedLimitEnabled = !unlimited && (powerLimitEnabled ?? true);
  const powerLimit = Math.max(
    1,
    safeFinite(
      localEnergy && !unlimited && localEnergy.limitW < 65535 && Number.isFinite(localEnergy.limitW) && localEnergy.limitW > 0
        ? localEnergy.limitW
        : robot.chassisPowerLimitWatts,
      45,
    ),
  );
  const powerVal = Math.max(
    0,
    safeFinite(localEnergy?.powerW, safeFinite(robot.chassisPowerWatts, 0)),
  );
  const isOverPower = resolvedLimitEnabled && powerVal > powerLimit + 0.01;

  const estimatedBufferRatio = safeFinite(robot.chassisCutSeconds, 0) > 0
    ? 0
    : isOverPower
      ? Math.max(0.15, 1 - (powerVal - powerLimit) / Math.max(20, powerLimit))
      : 1;
  const bufferJ = safeFinite(
    bufferEnergyJ,
    safeFinite(localEnergy?.bufferJ, CHASSIS_BUFFER_CAPACITY_J * estimatedBufferRatio),
  );
  const resolvedBufferJ = unlimited ? CHASSIS_BUFFER_CAPACITY_J : clampEnergy(bufferJ, CHASSIS_BUFFER_CAPACITY_J);
  const bufferRatio = resolvedBufferJ / CHASSIS_BUFFER_CAPACITY_J;
  // Exact native ChassisEnergyBars.axaml.cs thresholds & colors:
  // <= 0.2 -> #FF5454, <= 0.5 -> #FFDA61, > 0.5 -> #CAFCF8
  const bufferColor =
    bufferRatio <= 0.2 ? '#FF5454' : bufferRatio <= 0.5 ? '#FFDA61' : '#CAFCF8';

  const resolvedCapacityJ = Math.max(
    0,
    safeFinite(superCapCapacityJ, safeFinite(localEnergy?.capacityJ, DEFAULT_SUPERCAP_CAPACITY_J)),
  );
  const resolvedSuperCapEnabled = superCapEnabled ?? localEnergy?.capacitorEnabled ?? true;
  const showSuperCap = !unlimited && resolvedSuperCapEnabled && resolvedCapacityJ > 0;
  const resolvedSuperCapJ =
    localEnergy !== undefined && Number.isFinite(localEnergy.capacitorJ)
      ? clampEnergy(localEnergy.capacitorJ, resolvedCapacityJ)
      : Math.max(0, Math.min(1, safeFinite(robot.superCapEnergyRatio, 1))) * resolvedCapacityJ;
  const superCapRatio =
    resolvedCapacityJ > 0 ? Math.max(0, Math.min(1, resolvedSuperCapJ / resolvedCapacityJ)) : 0;
  const superCapJ = Math.round(resolvedSuperCapJ);
  const activeCutSec = Math.max(
    0,
    safeFinite(robot.chassisCutSeconds, 0),
    safeFinite(robot.overpowerRemainingSeconds, 0),
    unlimited ? 0 : safeFinite(localEnergy?.cutSeconds, 0),
  );

  const yellowCut = robot.chassisCutSeconds > robot.overpowerRemainingSeconds && (robot.yellowWindowSeconds ?? 0) > 0;
  const cutDuration = yellowCut ? 2 : 5;

  return {
    power: { value: powerVal, limit: powerLimit, enabled: resolvedLimitEnabled, over: isOverPower },
    buffer: { ratio: bufferRatio, color: bufferColor },
    superCap: showSuperCap ? { ratio: superCapRatio, joules: superCapJ } : null,
    cut: { remaining: activeCutSec, duration: cutDuration, yellow: yellowCut },
  };
}

export function robotStatusDisplay(robot: MatchRobotSnapshot, snapshot: MatchSnapshot, outOfCombatSeconds: number) {
  const { arenaId } = snapshot;
  const isBlue = robot.team === 'blue';
  const factionHex = isBlue ? '#199EEE' : '#F03C32';
  const factionGlow = isBlue ? 'rgba(25,158,238,0.48)' : 'rgba(240,60,50,0.50)';
  const hpMax = Math.max(1, safeFinite(robot.maxHp, 200));
  const hpVal = Math.max(0, Math.min(hpMax, safeFinite(robot.hp, 0)));
  const hpRatio = hpVal / hpMax;
  const combatTime = Math.max(outOfCombatSeconds, robot.outOfCombatSeconds ?? 0);
  const statusMeta = computeRobotUnitStatus(robot, combatTime);
  const isInCombat =
    robot.isAlive &&
    robot.isOnline &&
    !robot.isRedCardEjected &&
    robot.weaknessRemainingSeconds <= 0 &&
    combatTime > 0;
  const isCustomOverride = Boolean(robot.hasCustomPerformanceOverride);
  const showLevel = arenaId === 'rmuc2027_7v7' && robotSupportsLevel(robot.robotId) && !isCustomOverride;
  const assemblyLevel = (isBlue ? snapshot.blueAssemblyLevel : snapshot.redAssemblyLevel) ?? 0;
  const levelCap = getInfantryLevelCap2027(arenaId, assemblyLevel);
  const heavy = isHeavyId(robot.robotId);
  const showExperience = showLevel && !heavy && robot.level < levelCap;
  const expInfo = computeExpProgress(robot.level, robot.experience, levelCap);
  const launcherStatus = robot.heavyInstalled ? 'hud.launcherInstalled' :
    robot.heavyUnlocked ? 'hud.launcherReady' : 'hud.launcherLocked';

  return {
    factionHex, factionGlow, hpMax, hpVal, hpRatio, statusMeta, isInCombat, isCustomOverride,
    showLevel, showExperience, expInfo, assemblyLevel, heavy, launcherStatus,
  };
}
