import {
  isFullCustomPerformanceOverride,
  MatchStage,
  type ArenaId,
  type LanguagePreference,
  type MatchRobotSnapshot,
} from '@/contracts';
import { createLanguageTranslator } from '@/i18n';
import { getRuleSet2027 } from '@/sim/referee/RuleSet2027';
import type { ArenaHudMemberInfo } from '../../hudTypes';
import type { RosterSlotMeta } from '../../hudUtils';

interface RosterCardData {
  meta: RosterSlotMeta;
  unit?: MatchRobotSnapshot;
  member?: ArenaHudMemberInfo;
  isSelected: boolean;
  isLocalPlayer?: boolean;
  canSeeTeamInfo: boolean;
  matchStage: MatchStage;
  arenaId?: ArenaId;
  hasRosterMembership: boolean;
}

export interface OfficialRobotRosterCardItemProps extends RosterCardData {
  mirrorRight: boolean;
  onClick?: () => void;
  onHoverStart: (rect: DOMRect) => void;
  onHoverEnd: () => void;
  onRightClick?: (rect: DOMRect) => void;
}

export function areRosterCardPropsEqual(
  prev: OfficialRobotRosterCardItemProps,
  next: OfficialRobotRosterCardItemProps,
): boolean {
  if (
    prev.mirrorRight !== next.mirrorRight ||
    prev.isSelected !== next.isSelected ||
    Boolean(prev.isLocalPlayer) !== Boolean(next.isLocalPlayer) ||
    prev.canSeeTeamInfo !== next.canSeeTeamInfo ||
    prev.matchStage !== next.matchStage ||
    prev.arenaId !== next.arenaId ||
    prev.hasRosterMembership !== next.hasRosterMembership ||
    Boolean(prev.onClick) !== Boolean(next.onClick) ||
    Boolean(prev.onRightClick) !== Boolean(next.onRightClick)
  ) {
    return false;
  }
  if (
    prev.meta !== next.meta &&
    (prev.meta.robotId !== next.meta.robotId ||
      prev.meta.slotNumber !== next.meta.slotNumber ||
      prev.meta.team !== next.meta.team ||
      prev.meta.roleLabel !== next.meta.roleLabel ||
      prev.meta.fullLabel !== next.meta.fullLabel ||
      prev.meta.iconUrl !== next.meta.iconUrl ||
      prev.meta.supportsLevel !== next.meta.supportsLevel)
  ) {
    return false;
  }
  if (
    Boolean(prev.member) !== Boolean(next.member) ||
    prev.member?.isOnline !== next.member?.isOnline
  ) {
    return false;
  }
  return sameRosterDisplay(prev.unit, next.unit);
}

function shooterOff(unit: MatchRobotSnapshot & { shooterPowered?: boolean }) {
  return unit.shooterPowered === false;
}

function respawnSeconds(unit: MatchRobotSnapshot) {
  return unit.respawnRemainingSeconds > 0.1 ? Math.ceil(unit.respawnRemainingSeconds) : 0;
}

/** Shared by the row and individual card so hover details can still follow the live match. */
export function sameRosterDisplay(pu?: MatchRobotSnapshot, nu?: MatchRobotSnapshot): boolean {
  if (pu === nu) return true;
  if (!pu || !nu) return false;
  return (
    pu.robotId === nu.robotId &&
    pu.hp === nu.hp &&
    pu.maxHp === nu.maxHp &&
    pu.level === nu.level &&
    Boolean(pu.hasCustomPerformanceOverride) === Boolean(nu.hasCustomPerformanceOverride) &&
    pu.customOverrideMask === nu.customOverrideMask &&
    pu.ammoRemaining === nu.ammoRemaining &&
    pu.isOnline === nu.isOnline &&
    pu.hasParticipated === nu.hasParticipated &&
    pu.isAlive === nu.isAlive &&
    pu.isDisabled === nu.isDisabled &&
    pu.isHeatLocked === nu.isHeatLocked &&
    pu.isRedCardEjected === nu.isRedCardEjected &&
    pu.yellowCards === nu.yellowCards &&
    shooterOff(pu) === shooterOff(nu) &&
    (pu.invulnerableSeconds > 0) === (nu.invulnerableSeconds > 0) &&
    (pu.fireLockRemainingSeconds > 0.05) === (nu.fireLockRemainingSeconds > 0.05) &&
    respawnSeconds(pu) === respawnSeconds(nu) &&
    (pu.damageDealt > 0) === (nu.damageDealt > 0) &&
    (pu.kills > 0) === (nu.kills > 0) &&
    (pu.experience > 0) === (nu.experience > 0) &&
    (pu.buffs.length > 0) === (nu.buffs.length > 0)
  );
}

type RosterStatus = 'standby' | 'offline' | 'dead' | 'active';

function resolveStatusBadge(
  status: RosterStatus,
  unit?: MatchRobotSnapshot,
  language: LanguagePreference = 'zh-CN',
): string {
  const t = createLanguageTranslator(language);
  if (status === 'standby') return '';
  if (unit?.isRedCardEjected) return t('web.hud.unitStatus.ejected');
  if (status === 'dead') {
    const seconds = unit ? respawnSeconds(unit) : 0;
    return seconds > 0 ? t('web.roster.respawnSec', seconds) : t('web.hud.unitStatus.destroyed');
  }
  if (status === 'offline') return t('web.hud.unitStatus.offline');
  if (unit && unit.yellowCards > 0) return t('web.roster.yellowShort', unit.yellowCards);
  return '';
}

export interface RosterAmmoState {
  value: number;
  showNoFire: boolean;
}

function isFreeFireAmmoExempt(stage: MatchStage, arenaId?: ArenaId): boolean {
  if (arenaId && getRuleSet2027(arenaId).isFreeRoam) return true;
  return (
    stage === MatchStage.NotStarted ||
    stage === MatchStage.Preparation ||
    stage === MatchStage.SelfCheck
  );
}

function resolveAmmo(
  unit: MatchRobotSnapshot,
  stage: MatchStage,
  dead: boolean,
  arenaId?: ArenaId,
): RosterAmmoState {
  const value = stage === MatchStage.Settlement ? 0 : unit.ammoRemaining;
  const freeFire = isFreeFireAmmoExempt(stage, arenaId);
  const showNoFire = Boolean(
    shooterOff(unit) ||
    unit.isDisabled ||
    unit.isHeatLocked ||
    unit.fireLockRemainingSeconds > 0.05 ||
    dead ||
    (!freeFire && value <= 0),
  );
  return { value, showNoFire };
}

function hasParticipationHistory(unit: MatchRobotSnapshot): boolean {
  return unit.hasParticipated ?? (
    unit.damageDealt > 0 ||
    unit.kills > 0 ||
    unit.experience > 0 ||
    unit.yellowCards > 0 ||
    unit.isRedCardEjected ||
    unit.buffs.length > 0 ||
    unit.hp < unit.maxHp
  );
}

export function resolveRosterDisplay({
  meta,
  unit,
  member,
  isLocalPlayer = false,
  canSeeTeamInfo,
  matchStage,
  arenaId,
}: RosterCardData, language: LanguagePreference = 'zh-CN') {
  const effectiveUnitOnline = Boolean(
    unit &&
      unit.isOnline &&
      (!member || member.isOnline) &&
      (isLocalPlayer || Boolean(member?.isOnline) || unit.hasParticipated !== false),
  );
  const memberCountsAsJoined = Boolean(
    member &&
      (member.isOnline || (matchStage !== MatchStage.NotStarted && unit?.hasParticipated !== false)),
  );
  const hasJoined =
    isLocalPlayer ||
    memberCountsAsJoined ||
    effectiveUnitOnline ||
    Boolean(unit && hasParticipationHistory(unit));
  const isAlive = Boolean(unit && unit.isAlive && !unit.isRedCardEjected && unit.hp > 0);

  // A participant can die or be ejected while disconnected. Death takes precedence.
  const status: RosterStatus = !hasJoined
    ? 'standby'
    : !isAlive
      ? 'dead'
      : isLocalPlayer || effectiveUnitOnline
        ? 'active'
        : 'offline';
  const hpRatio = status === 'active' && unit && unit.maxHp > 0
    ? Math.max(0, Math.min(1, unit.hp / unit.maxHp))
    : 0;
  const invulnerable = Boolean(status === 'active' && effectiveUnitOnline && unit && unit.invulnerableSeconds > 0);
  const showDetails = canSeeTeamInfo && hasJoined && status !== 'offline';
  const ammo = showDetails && unit && meta.slotNumber !== 2
    ? resolveAmmo(unit, matchStage, status === 'dead', arenaId)
    : null;
  const level = showDetails && unit && meta.supportsLevel && !isFullCustomPerformanceOverride(unit)
    ? Math.max(1, Math.min(10, unit.level))
    : null;

  return { status, statusBadge: resolveStatusBadge(status, unit, language), hpRatio, invulnerable, ammo, level };
}
