import type { MatchStage } from '@/contracts';
import type { MatchTickMsg } from '@/net/ProtoCodec';
import { clamp } from '../math3d';
import { initialArmor } from './refereeAdaptiveArmor';
import { initialAssembly } from './refereeAssembly';
import { MatchWinReasonCode, RefereeTerritoryKind } from './RuleSet2027';
import { MATCH_STAGE, teamIndex, type RefereeRuntimeState } from './refereeInternalTypes';

/** Optional numeric fields are applied only when supplied and finite, including zero. */
export function finiteField(value: number | undefined): value is number {
  return Number.isFinite(value);
}

function hydrateClock(s: RefereeRuntimeState, tick: MatchTickMsg): void {
  if (finiteField(tick.sequence)) {
    s.sequence = Math.max(s.sequence, Math.round(tick.sequence));
  }
  if (typeof tick.resetSequence === 'number' && Number.isSafeInteger(tick.resetSequence) && tick.resetSequence >= 0) {
    s.resetSequence = Math.max(s.resetSequence, tick.resetSequence);
  }
  if (finiteField(tick.eventSequence)) {
    s.eventSequence = Math.max(s.eventSequence, Math.round(tick.eventSequence));
  }
  if (finiteField(tick.heatAccumulator)) {
    s.heatAccumulator = clamp(tick.heatAccumulator, 0, 0.1);
  }
  if (typeof tick.stage === 'number' && Number.isInteger(tick.stage)) {
    s.stage = tick.stage as MatchStage;
  }
  if (typeof tick.pausedFromPhase === 'number' && Number.isInteger(tick.pausedFromPhase)) {
    s.pausedFrom = tick.pausedFromPhase as MatchStage;
  }
  if (finiteField(tick.elapsed)) {
    s.matchElapsed = Math.max(0, tick.elapsed);
    s.milestone3MinNotified = s.matchElapsed >= 180 - 1e-8;
    s.milestone4MinNotified = s.matchElapsed >= 240 - 1e-8;
  }
  if (finiteField(tick.phaseRemainingSeconds)) {
    const rem = Math.max(0, tick.phaseRemainingSeconds);
    s.phaseRemaining = rem;
    if (s.stage === MATCH_STAGE.InProgress || s.stage === MATCH_STAGE.Settlement ||
        (s.stage === MATCH_STAGE.Paused && s.pausedFrom === MATCH_STAGE.InProgress)) {
      s.matchRemaining = rem;
    }
  }
}

function hydrateRound(s: RefereeRuntimeState, tick: MatchTickMsg): void {
  if (finiteField(tick.redScore)) s.redScore = Math.max(0, Math.round(tick.redScore));
  if (finiteField(tick.blueScore)) s.blueScore = Math.max(0, Math.round(tick.blueScore));
  if (finiteField(tick.currentRound)) s.currentRound = Math.max(1, Math.round(tick.currentRound));
  if (finiteField(tick.totalRounds)) s.totalRounds = Math.max(1, Math.round(tick.totalRounds));
  if (typeof tick.winnerTeam === 'number') {
    s.winner = tick.winnerTeam === 1 ? 'red' : tick.winnerTeam === 2 ? 'blue' : null;
  }
  if (typeof tick.winReasonCode === 'number') {
    s.winReason = tick.winReasonCode as MatchWinReasonCode;
    s.aborted = tick.winReasonCode === MatchWinReasonCode.Aborted;
  }
  if (finiteField(tick.openBaseMask)) {
    s.openBaseMask = tick.openBaseMask & 0x03;
  }
  if (finiteField(tick.stoppedOutposts)) {
    s.outpostSpinStoppedMask = tick.stoppedOutposts & 0x03;
  }
}

function hydrateTeam(s: RefereeRuntimeState, tick: MatchTickMsg, team: 'red' | 'blue'): void {
  const idx = teamIndex(team);
  const dst = s[team];
  const gold = tick[`${team}Gold`];
  const baseHp = tick[`${team}BaseHp`];
  const outpostHp = tick[`${team}OutpostHp`];
  const rebuilds = tick[`${team}Rebuilds`];
  const fortressSeconds = tick[`${team}FortressSeconds`];
  const fortressSpent = tick[`${team}FortressSpent`];
  if (finiteField(gold)) dst.gold = Math.max(0, gold);
  if (finiteField(baseHp)) {
    dst.baseHp = Math.max(0, baseHp);
    if (s.rules.arenaId === 'rmuc2027_7v7' && dst.baseHp < 4000) s.baseLowHpNotified[idx] = true;
  }
  if (finiteField(outpostHp)) dst.outpostHp = Math.max(0, outpostHp);
  if (finiteField(rebuilds)) s.rebuildCounts[idx] = Math.max(0, Math.round(rebuilds));
  if (finiteField(fortressSeconds)) s.enemyVisit[idx] = Math.max(0, fortressSeconds);
  if (finiteField(fortressSpent)) s.fortressSpent[idx] = Math.max(0, Math.round(fortressSpent));

  const src = tick[team];
  if (!src) return;
  if (finiteField(src.control)) {
    const rem = finiteField(src.controlRemainder) ? src.controlRemainder : 0;
    dst.control = Math.max(0, src.control + rem);
  }
  if (typeof src.compensationSteps === 'number' && Number.isSafeInteger(src.compensationSteps)) {
    dst.compensationSteps = Math.max(0, src.compensationSteps);
  }
  if (finiteField(src.damage)) dst.damageDealt = Math.max(0, src.damage);
  if (finiteField(src.shots)) dst.ammoFired = Math.max(0, src.shots);
  if (finiteField(src.ammoPurchased)) dst.ammoPurchased = Math.max(0, src.ammoPurchased);
  dst.ammo42Purchased = src.ammo42Purchased ?? 0;
  dst.assemblyLevel = src.assemblyLevel ?? 0;
  dst.assemblyIncome = src.assemblyIncome ?? 0;
  dst.assemblyClock = src.assemblyClock ?? 0;
  dst.maxBaseDeficit = src.maxBaseDeficit ?? 0;
  dst.maxControlDeficit = src.maxControlDeficit ?? 0;
  dst.dualYellowCards = src.dualYellowCards ?? 0;
  dst.outpostStoppedAt = src.outpostStoppedAt ?? null;
  dst.warning = src.warning ? {
    level: src.warning.level ?? 0,
    offendingRobotId: src.warning.offendingRobotId ?? 0,
    count: src.warning.count ?? 0,
  } : null;
  dst.assembly = { ...initialAssembly(), ...src.assembly };
  if (src.armor) {
    dst.armor = {
      ...initialArmor(),
      ...src.armor,
      hits: Array.isArray(src.armor.hits) ? [...src.armor.hits] : [],
    };
  } else {
    dst.armor = initialArmor();
  }
  if (typeof src.shield === 'boolean') s.baseShields[idx] = src.shield;
  // TeamStats is a snapshot. An absent optional timestamp clears the previous round or partition.
  dst.dartWindowSeconds = finiteField(src.dartWindowSeconds) ? src.dartWindowSeconds : null;
  if (finiteField(src.minimumBaseHp)) {
    dst.minimumBaseHp = Math.max(0, src.minimumBaseHp);
    s.baseLowHpNotified[idx] = s.rules.arenaId === 'rmuc2027_7v7' && dst.minimumBaseHp < 4000;
  } else {
    dst.minimumBaseHp = Math.min(dst.minimumBaseHp, dst.baseHp);
  }
  dst.firstDamageTime = finiteField(src.firstDamage) ? src.firstDamage : null;
  dst.firstShotTime = finiteField(src.firstShot) ? src.firstShot : null;
}

function hydrateZones(s: RefereeRuntimeState, tick: MatchTickMsg): void {
  if (Array.isArray(tick.zones) && tick.zones.length > 0) {
    for (const tz of tick.zones) {
      if (!tz || typeof tz.id !== 'number') continue;
      let zone = s.controlZones.find((z) => z.id === tz.id);
      if (!zone) {
        zone = { id: tz.id, owner: null, redProgress: 0, blueProgress: 0, redActive: false, blueActive: false };
        s.controlZones.push(zone);
      }
      zone.owner = tz.owner === 1 ? 'red' : tz.owner === 2 ? 'blue' : null;
      if (finiteField(tz.red)) zone.redProgress = tz.red;
      if (finiteField(tz.blue)) zone.blueProgress = tz.blue;
      if (typeof tz.redActive === 'boolean') zone.redActive = tz.redActive;
      if (typeof tz.blueActive === 'boolean') zone.blueActive = tz.blueActive;
    }
  }
}

function hydrateTerritories(s: RefereeRuntimeState, tick: MatchTickMsg): void {
  if (Array.isArray(tick.territories) && tick.territories.length > 0) {
    for (const tt of tick.territories) {
      if (!tt) continue;
      const team: 'red' | 'blue' = tt.team === 1 ? 'blue' : 'red';
      const kind = (tt.territoryKind ?? 0) as RefereeTerritoryKind;
      let ter = s.territories.find((t) => t.team === team && t.kind === kind);
      if (!ter) {
        ter = {
          team,
          kind,
          fullOwner: team,
          temporaryOwner: null,
          highGroundHolder: null,
          captureProgress: 0,
          fullControlProgress: 0,
          redActive: false,
          blueActive: false,
        };
        s.territories.push(ter);
      }
      ter.fullOwner = tt.fullOwner === 1 ? 'blue' : 'red';
      ter.temporaryOwner = tt.temporaryOwner === 1 ? 'red' : tt.temporaryOwner === 2 ? 'blue' : null;
      ter.highGroundHolder = tt.highGroundHolder === 1 ? 'red' : tt.highGroundHolder === 2 ? 'blue' : null;
      if (finiteField(tt.captureProgressSeconds)) {
        ter.captureProgress = tt.captureProgressSeconds;
      }
      if (finiteField(tt.fullControlProgressSeconds)) {
        ter.fullControlProgress = tt.fullControlProgressSeconds;
      }
      if (typeof tt.redActive === 'boolean') ter.redActive = tt.redActive;
      if (typeof tt.blueActive === 'boolean') ter.blueActive = tt.blueActive;
    }
  } else {
    if (typeof tick.redOutpostOwner === 'number') {
      const t = s.territories.find((x) => x.team === 'red' && x.kind === RefereeTerritoryKind.Outpost);
      if (t) t.fullOwner = tick.redOutpostOwner === 1 ? 'blue' : 'red';
    }
    if (typeof tick.blueOutpostOwner === 'number') {
      const t = s.territories.find((x) => x.team === 'blue' && x.kind === RefereeTerritoryKind.Outpost);
      if (t) t.fullOwner = tick.blueOutpostOwner === 1 ? 'blue' : 'red';
    }
  }
}

export function hydrateMatchFields(state: RefereeRuntimeState, tick: MatchTickMsg): void {
  hydrateClock(state, tick);
  hydrateRound(state, tick);
  hydrateTeam(state, tick, 'red');
  hydrateTeam(state, tick, 'blue');
  hydrateZones(state, tick);
  hydrateTerritories(state, tick);
}
