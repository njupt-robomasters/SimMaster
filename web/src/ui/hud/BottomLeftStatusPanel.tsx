import React from 'react';
import { isFullCustomPerformanceOverride, type MatchRobotSnapshot, type MatchSnapshot } from '@/contracts';
import { useI18n } from '@/i18n';
import type { WebMatchSnapshot } from '@/sim/sessionFrameAssembler';
import type { HudNoticeEntry, HudTelemetryLinks, MouseInputDisplayState } from './hudTypes';
import {
  computeModuleStatus11, computeSlantedPolygon, formatOfficialBuffItems, getRobotNumber, getRobotRoleLabel,
} from './hudUtils';
import { OfficialBattleLogBox } from './status/BattleLogBox';
import { ChassisEnergyBars } from './status/ChassisEnergyBars';
import { chassisEnergyDisplay, robotStatusDisplay, type ChassisEnergyOverrides } from './status/robotStatus';
import {
  OfficialBuffStripSvg, OfficialCombatStateBadge, OfficialModuleStatusStripView,
  OfficialMyRobotBadgeSvg, OfficialRobotBarConnectorSvg,
} from './status/RobotStatusGraphics';

export interface BottomLeftStatusPanelProps extends ChassisEnergyOverrides {
  robot: MatchRobotSnapshot | undefined;
  snapshot: MatchSnapshot;
  isSpectator?: boolean;
  attachedRobotId?: number | null;
  notices?: readonly HudNoticeEntry[];
  robotNotices?: readonly HudNoticeEntry[];
  outOfCombatSeconds?: number;
  activeKeys?: ReadonlySet<string> | Readonly<Record<string, boolean>>;
  mouseInput?: MouseInputDisplayState;
  moduleLinks?: Partial<HudTelemetryLinks>;
  onOpenLoginPanel?: () => void;
  hudScale?: number;
}

function areBuffsEqual(a: MatchRobotSnapshot['buffs'], b: MatchRobotSnapshot['buffs']): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].kind !== b[i].kind ||
      Math.round(a[i].value * 100) !== Math.round(b[i].value * 100) ||
      Math.ceil(a[i].remainingSeconds) !== Math.ceil(b[i].remainingSeconds)
    ) {
      return false;
    }
  }
  return true;
}

function areBottomLeftPropsEqual(
  prev: BottomLeftStatusPanelProps,
  next: BottomLeftStatusPanelProps,
): boolean {
  if (
    prev.isSpectator !== next.isSpectator ||
    prev.hudScale !== next.hudScale ||
    prev.notices !== next.notices ||
    prev.robotNotices !== next.robotNotices ||
    prev.bufferEnergyJ !== next.bufferEnergyJ ||
    prev.superCapCapacityJ !== next.superCapCapacityJ ||
    prev.superCapEnabled !== next.superCapEnabled ||
    prev.powerLimitEnabled !== next.powerLimitEnabled ||
    prev.moduleLinks !== next.moduleLinks ||
    Math.floor(prev.outOfCombatSeconds ?? 0) !== Math.floor(next.outOfCombatSeconds ?? 0)
  ) {
    return false;
  }
  const ra = prev.robot;
  const rb = next.robot;
  if (prev.isSpectator || (!ra && !rb)) return true;
  if (!ra || !rb) return false;

  if (
    ra.robotId !== rb.robotId ||
    ra.team !== rb.team ||
    Math.round(ra.hp) !== Math.round(rb.hp) ||
    ra.maxHp !== rb.maxHp ||
    ra.level !== rb.level ||
    Math.round(ra.experience) !== Math.round(rb.experience) ||
    ra.isAlive !== rb.isAlive ||
    ra.isOnline !== rb.isOnline ||
    ra.isRedCardEjected !== rb.isRedCardEjected ||
    ra.yellowCards !== rb.yellowCards ||
    Math.ceil(ra.weaknessRemainingSeconds) !== Math.ceil(rb.weaknessRemainingSeconds) ||
    Math.floor(ra.outOfCombatSeconds ?? 0) !== Math.floor(rb.outOfCombatSeconds ?? 0) ||
    ra.heavyInstalled !== rb.heavyInstalled ||
    ra.heavyUnlocked !== rb.heavyUnlocked ||
    isFullCustomPerformanceOverride(ra) !== isFullCustomPerformanceOverride(rb) ||
    ra.chassisPowerLimitWatts !== rb.chassisPowerLimitWatts ||
    Math.round((ra.chassisPowerWatts ?? 0) * 10) !== Math.round((rb.chassisPowerWatts ?? 0) * 10) ||
    Math.round((ra.superCapEnergyRatio ?? 0) * 500) !== Math.round((rb.superCapEnergyRatio ?? 0) * 500) ||
    Math.round((ra.chassisCutSeconds ?? 0) * 10) !== Math.round((rb.chassisCutSeconds ?? 0) * 10) ||
    Math.round((ra.overpowerRemainingSeconds ?? 0) * 10) !== Math.round((rb.overpowerRemainingSeconds ?? 0) * 10) ||
    Math.round((ra.yellowWindowSeconds ?? 0) * 10) !== Math.round((rb.yellowWindowSeconds ?? 0) * 10) ||
    ra.chassisPowerOn !== rb.chassisPowerOn ||
    ra.gimbalPowerOn !== rb.gimbalPowerOn ||
    ra.shooterPowerOn !== rb.shooterPowerOn ||
    ra.isHeatLocked !== rb.isHeatLocked ||
    ra.rfidMask1 !== rb.rfidMask1 ||
    ra.rfidMask2 !== rb.rfidMask2 ||
    !areBuffsEqual(ra.buffs, rb.buffs)
  ) {
    return false;
  }

  const sa = prev.snapshot as WebMatchSnapshot;
  const sb = next.snapshot as WebMatchSnapshot;
  if (
    sa.arenaId !== sb.arenaId ||
    sa.stage !== sb.stage ||
    sa.redAssemblyLevel !== sb.redAssemblyLevel ||
    sa.blueAssemblyLevel !== sb.blueAssemblyLevel
  ) {
    return false;
  }

  const ea = sa.localChassisEnergy?.robotId === ra.robotId ? sa.localChassisEnergy : undefined;
  const eb = sb.localChassisEnergy?.robotId === rb.robotId ? sb.localChassisEnergy : undefined;
  if (Boolean(ea) !== Boolean(eb)) return false;
  if (ea && eb) {
    if (
      Math.round(ea.powerW * 10) !== Math.round(eb.powerW * 10) ||
      Math.round(ea.bufferJ * 2) !== Math.round(eb.bufferJ * 2) ||
      Math.round(ea.capacitorJ) !== Math.round(eb.capacitorJ) ||
      ea.capacityJ !== eb.capacityJ ||
      ea.limitW !== eb.limitW ||
      ea.limitEnabled !== eb.limitEnabled ||
      ea.capacitorEnabled !== eb.capacitorEnabled ||
      Math.round((ea.cutSeconds ?? 0) * 10) !== Math.round((eb.cutSeconds ?? 0) * 10)
    ) {
      return false;
    }
  }

  return true;
}

export const BottomLeftStatusPanel = React.memo(function BottomLeftStatusPanel({
  robot, snapshot, isSpectator, notices = [], robotNotices = [],
  outOfCombatSeconds = 0, bufferEnergyJ, superCapCapacityJ, superCapEnabled, powerLimitEnabled,
  moduleLinks, hudScale = 1,
}: BottomLeftStatusPanelProps) {
  const { t, language } = useI18n();
  if (isSpectator || !robot) return null;
  const {
    factionHex, factionGlow, hpMax, hpVal, hpRatio, statusMeta, isInCombat, isCustomOverride,
    showLevel, showExperience, expInfo, heavy,
  } = robotStatusDisplay(robot, snapshot, outOfCombatSeconds, language);
  // Hide unadapted heavy ore assembly level & launcher installation status text.
  const levelLabel = showLevel && !heavy ? expInfo.label : undefined;
  const energy = chassisEnergyDisplay(robot, snapshot, {
    bufferEnergyJ, superCapCapacityJ, superCapEnabled, powerLimitEnabled,
  });
  const buffItems = formatOfficialBuffItems(robot, language);
  const moduleItems = computeModuleStatus11(robot, snapshot, moduleLinks, language);

  return (
    <>
      <div
        className="pointer-events-none fixed inset-x-0 bottom-[36px] z-[16]"
        style={{
          height: Math.round(220 * hudScale),
          background: 'linear-gradient(0deg, rgba(6,9,15,0.78) 0%, rgba(7,11,18,0.36) 45%, rgba(7,11,18,0) 100%)',
        }}
      />

      <div
        className="pointer-events-none fixed z-20 flex flex-col gap-[12px]"
        style={{
          left: Math.round(14 * hudScale),
          bottom: Math.max(42, Math.round(38 + 4 * hudScale)),
          transform: `scale(${hudScale})`,
          transformOrigin: 'bottom left',
        }}
        data-bottom-left-status-panel
      >
        <div className="flex flex-col gap-[6px]">
          <OfficialBattleLogBox tab={t('web.hud.logTabSys')} entries={notices} testAttr="data-sys-ticker" bodyHeight={106} requireClockPrefix />
          <OfficialBattleLogBox tab={t('web.hud.logTabBot')} entries={robotNotices} testAttr="data-bot-ticker" bodyHeight={78} neutralOnly />
        </div>

        <div className="flex w-[660px] flex-col gap-[10px]" data-my-robot-panel>
          <div className="relative min-h-[166px] w-[660px]">
            {buffItems.length > 0 && <div className="absolute left-[114px] top-[4px] z-[2]"><OfficialBuffStripSvg items={buffItems} /></div>}
            <div className="absolute left-0 top-[14px] z-[1]"><OfficialRobotBarConnectorSvg /></div>

            <div className="absolute left-[104px] top-[60px] z-[2] flex items-center">
              <div className="relative h-[36px] w-[326px] overflow-hidden" style={{ background: 'rgba(24,28,35,0.64)', clipPath: computeSlantedPolygon(14), filter: `drop-shadow(0 0 8px ${factionGlow})` }}>
                <div className="h-full transition-[width] duration-100" style={{ width: `${(hpRatio * 100).toFixed(2)}%`, background: `linear-gradient(180deg, color-mix(in srgb, ${factionHex} 78%, white) 0%, ${factionHex} 45%, color-mix(in srgb, ${factionHex} 86%, black) 100%)` }} />
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center font-mono text-[19.5px] font-bold text-white" style={{ textShadow: '1px 1.2px 2px rgba(5,8,15,0.88)' }}>
                  {hpVal} / {hpMax}
                </div>
              </div>
              <OfficialCombatStateBadge text={statusMeta.text} color={statusMeta.color} inCombat={isInCombat} />
            </div>

            <div className="absolute left-[-3px] top-[14px] z-[3]">
              <OfficialMyRobotBadgeSvg unitNumber={String(getRobotNumber(robot.robotId))} roleLabel={getRobotRoleLabel(robot.robotId, language)} factionColor={factionHex} expRatio={expInfo.ratio} level={robot.level} showLevel={showLevel} showExperience={showExperience} hideLevelBadge={isCustomOverride} />
            </div>

            {robot.yellowCards > 0 && (
              <div
                className="pointer-events-none absolute left-[-4px] top-[101px] z-[4] flex items-center gap-[3px]"
                data-portrait-yellow-card-badge
                aria-label={t('web.hud.yellowCardsAria', robot.yellowCards)}
              >
                <svg
                  width="15"
                  height="19"
                  viewBox="0 0 15 19"
                  className="shrink-0 overflow-visible"
                  style={{
                    transform: 'skewX(-10deg)',
                    filter: 'drop-shadow(0 0 4px rgba(255, 224, 78, 0.55))',
                  }}
                  aria-hidden="true"
                >
                  <rect x="0.5" y="0.5" width="14" height="18" rx="1.5" fill="#F7E36D" stroke="#FFF4AE" strokeWidth="0.8" />
                  <rect x="6.5" y="4" width="2" height="7" rx="0.6" fill="#181C22" />
                  <circle cx="7.5" cy="13.8" r="1.25" fill="#181C22" />
                </svg>
                <span
                  className="font-mono text-[13px] font-black leading-none text-[#F7FAFF]"
                  style={{ textShadow: '0 1px 2.5px rgba(0, 0, 0, 0.92)' }}
                >
                  X{robot.yellowCards}
                </span>
              </div>
            )}

            {/* Keep the power stack in flow so a cut warning clears the module lamps. */}
            <ChassisEnergyBars energy={energy} expLabel={levelLabel} />
          </div>
          <OfficialModuleStatusStripView items={moduleItems} />
        </div>
      </div>
    </>
  );
}, areBottomLeftPropsEqual);
