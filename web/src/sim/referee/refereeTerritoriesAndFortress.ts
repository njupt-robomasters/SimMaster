import {
  RefereeBuffKind,
  RefereeBuffSource,
  RefereeTerritoryKind,
} from './RuleSet2027';
import {
  canActivateRobot,
  emitRefereeEvent,
  getTeamState,
  isPracticeStage,
  isRobotAlive,
  MATCH_STAGE,
  oppositeTeam,
  stopOutpostRotationState,
  teamIndex,
  type FieldRewardCallbacks,
  type RefereeBuffState,
  type RefereeRuntimeState,
  type RobotInternalState,
  type TerritoryInternal,
} from './refereeInternalTypes';
import { territoryProgressRate } from './fieldProgress';
import { updateSupply } from './refereeSupply';
import { nextRuneTransition } from './refereeRuneScoring';

export type ZoneFieldCallbacks = FieldRewardCallbacks;
export { computeHealingRate, friendlyOutpost, updateHealingRate, updateSupply } from './refereeSupply';

export function isFortressShieldBuff(b: RefereeBuffState): boolean {
  return b.sourceCode === RefereeBuffSource.Fortress && b.kind === RefereeBuffKind.Defense;
}

export function isEnemyFortressBuff(b: RefereeBuffState): boolean {
  return b.sourceCode === RefereeBuffSource.Fortress && b.kind === RefereeBuffKind.Vulnerability;
}

export function onFortress(robot: RobotInternalState, half: 'red' | 'blue'): boolean {
  return canActivateRobot(robot) && (robot.activeZoneMask & (1 << (4 + teamIndex(half)))) !== 0;
}

export function updateHighGroundState(
  state: RefereeRuntimeState,
  callbacks: ZoneFieldCallbacks,
): void {
  for (const r of state.robots.values()) {
    r.buffs = r.buffs.filter((b) => b.source !== 'terrain.CentralHighGround');
  }
  for (const t of state.territories) {
    if (t.kind !== RefereeTerritoryKind.Outpost) continue;
    const hillBit = 1 << (6 + teamIndex(t.team));
    const towerBit = 1 << (8 + teamIndex(t.team));
    let redHill = false;
    let blueHill = false;
    t.redActive = false;
    t.blueActive = false;
    for (const r of state.robots.values()) {
      if (!canActivateRobot(r)) continue;
      if ((r.activeZoneMask & hillBit) !== 0) {
        if (r.team === 'red') redHill = true;
        else blueHill = true;
        callbacks.addBuff(r.id, {
          kind: RefereeBuffKind.Defense,
          value: 0.25,
          remainingSeconds: 2,
          source: 'terrain.CentralHighGround',
          sourceCode: RefereeBuffSource.Highland,
          isSustainedActive: true,
        });
      } else if ((r.activeZoneMask & towerBit) === 0) {
        continue;
      }
      if (r.team === 'red') t.redActive = true;
      else t.blueActive = true;
    }
    // V1.1.0 §5.6.4.4 allows both teams on the same hill. This legacy
    // single-team display field is meaningful only when one team is alone.
    t.highGroundHolder = redHill === blueHill ? null : redHill ? 'red' : 'blue';
  }
}

export function releaseFortressState(
  state: RefereeRuntimeState,
  owner: RobotInternalState,
): void {
  owner.ammoReserve = 0;
  owner.buffs = owner.buffs.filter(
    (b) => !(b.sourceCode === RefereeBuffSource.Fortress && !isEnemyFortressBuff(b)),
  );
  state.fortressOwner[teamIndex(owner.team)] = null;
}

/** 0x0208 reports the team pool. Only the active defender can spend it. */
export function getFortressAmmo(state: RefereeRuntimeState, team: 'red' | 'blue'): number {
  if (state.rules.arenaId !== 'rmuc2027_7v7') return 0;
  const damage = state.rules.baseHp - getTeamState(state, team).minimumBaseHp;
  const capacity = Math.min(500, 100 + Math.floor(damage / 15));
  return Math.max(0, capacity - state.fortressSpent[teamIndex(team)]);
}

function allowsEnemyFortress(state: RefereeRuntimeState, post: TerritoryInternal): boolean {
  return (post.temporaryOwner ?? post.fullOwner) !== post.team &&
    (isPracticeStage(state) || state.matchElapsed >= 180 - 1e-8);
}

/** A robot in the queue can read the card without owning the one defender slot. */
export function getActiveZoneMask(state: RefereeRuntimeState, robot: RobotInternalState): number {
  if (!canActivateRobot(robot) || state.stage === MATCH_STAGE.Settlement) return 0;
  let mask = robot.activeZoneMask;
  if (!(mask & 0x30)) return mask;
  const index = teamIndex(robot.team);
  if (state.fortressOwner[index] !== robot.id) mask &= ~(1 << (4 + index));
  const enemyBit = 1 << (5 - index);
  if (mask & enemyBit) {
    const post = state.territories.find(t => t.kind === RefereeTerritoryKind.Outpost && t.team !== robot.team);
    if (!post || !allowsEnemyFortress(state, post)) mask &= ~enemyBit;
  }
  return mask;
}

export function updateFortressesState(
  state: RefereeRuntimeState,
  callbacks: ZoneFieldCallbacks,
): void {
  for (let idx = state.fortressQueue.length - 1; idx >= 0; idx--) {
    const r = state.fortressQueue[idx];
    if (state.robots.get(r.id) !== r || !onFortress(r, r.team)) {
      state.fortressQueue.splice(idx, 1);
    }
  }
  for (const r of state.robots.values()) {
    if (onFortress(r, r.team) && !state.fortressQueue.includes(r)) {
      state.fortressQueue.push(r);
    }
  }

  for (const post of state.territories) {
    if (post.kind !== RefereeTerritoryKind.Outpost) continue;
    const side = post.team;
    const i = teamIndex(side);
    const controller = post.temporaryOwner ?? post.fullOwner;
    const active = controller !== side;
    const enemyAllowed = allowsEnemyFortress(state, post);

    const sector = state.territories.find(
      (t) => t.team === side && t.kind === RefereeTerritoryKind.Base,
    );
    if (sector) {
      sector.redActive = false;
      sector.blueActive = false;
      for (const r of state.robots.values()) {
        if (!canActivateRobot(r)) continue;
        // RMUC 2027 Table 5-21. A fortress opens armor independently.
        if (!(r.activeZoneMask & (1 << (2 + i)))) continue;
        if (r.team === 'red') sector.redActive = true;
        else sector.blueActive = true;
      }
    }

    const owner = active ? state.fortressQueue.find((r) => r.team === side) ?? null : null;
    const prevOwnerId = state.fortressOwner[i];
    if (prevOwnerId !== null && prevOwnerId !== owner?.id) {
      const previous = state.robots.get(prevOwnerId);
      if (previous) releaseFortressState(state, previous);
      else state.fortressOwner[i] = null;
    }

    if (owner) {
      state.fortressOwner[i] = owner.id;
      const delta = state.rules.baseHp - getTeamState(state, side).minimumBaseHp;
      callbacks.addBuff(owner.id, {
        kind: RefereeBuffKind.Defense,
        value: 0.5,
        remainingSeconds: 2.0,
        source: 'refereeModels.Fortress',
        sourceCode: RefereeBuffSource.Fortress,
        isSustainedActive: true,
      });
      if (delta >= 80) {
        callbacks.addBuff(owner.id, {
          kind: RefereeBuffKind.CoolingBonus,
          value: Math.min(75, Math.floor(delta / 80)),
          remainingSeconds: 2.0,
          source: 'refereeModels.Fortress',
          sourceCode: RefereeBuffSource.Fortress,
          isSustainedActive: true,
        });
      } else {
        owner.buffs = owner.buffs.filter(
          (b) =>
            !(
              b.sourceCode === RefereeBuffSource.Fortress &&
              b.kind === RefereeBuffKind.CoolingBonus
            ),
        );
      }
      owner.ammoReserve = getFortressAmmo(state, owner.team);
    }

    for (const r of state.robots.values()) {
      if (r.team === side) continue;
      if (!enemyAllowed || (state.openBaseMask & (1 << i)) !== 0 || !onFortress(r, side)) {
        r.buffs = r.buffs.filter((b) => !isEnemyFortressBuff(b));
      } else {
        callbacks.addBuff(r.id, {
          kind: RefereeBuffKind.Vulnerability,
          value: 1.0,
          remainingSeconds: 2.0,
          source: 'terrain.EnemyFortress',
          sourceCode: RefereeBuffSource.Fortress,
          isSustainedActive: true,
        });
      }
    }
  }
}

/** Both transfers in RMUC 2027 Table 5-22 use the same contest rules. */
function territoryRate(state: RefereeRuntimeState, t: TerritoryInternal): -1 | 0 | 1 {
  // In the practice sandbox a destroyed station rebuilds without a second player.
  if (!t.redActive && !t.blueActive && t.kind === RefereeTerritoryKind.Outpost &&
      t.temporaryOwner === t.fullOwner && isPracticeStage(state)) return 1;
  return territoryProgressRate(t.temporaryOwner ?? t.fullOwner, t.redActive, t.blueActive);
}

export function splitAtFieldBoundary(state: RefereeRuntimeState, step: number): number {
  let s = step;
  for (const r of state.robots.values()) {
    for (const deadline of r.zoneGrace.values()) {
      const remaining = deadline - state.fieldClockSeconds;
      if (remaining > 1e-8) s = Math.min(s, remaining);
    }
    if (r.captureSeconds > 0 && r.captureSeconds < 10 - 1e-8 &&
        r.buffs.some(b => isEnemyFortressBuff(b) && b.isSustainedActive)) {
      s = Math.min(s, 10 - r.captureSeconds);
    }
  }
  for (const z of state.controlZones) {
    if (z.redActive && z.blueActive) continue;
    const own = z.redActive ? z.redProgress : z.blueProgress;
    const other = z.redActive ? z.blueProgress : z.redProgress;
    const boundary = z.redActive || z.blueActive
      ? other > 0 ? other : 5 - own
      : z.owner === null ? 0 : Math.max(own, other);
    if (boundary > 1e-8) s = Math.min(s, boundary);
  }
  if (state.rules.arenaId !== 'rmuc2027_7v7') return s;
  for (const side of state.runes) {
    const boundary = nextRuneTransition(side);
    if (boundary > 1e-8) s = Math.min(s, boundary);
  }
  if (state.stage === MATCH_STAGE.InProgress && state.matchElapsed < 180 - 1e-8) {
    s = Math.min(s, 180 - state.matchElapsed);
  }
  if (state.stage === MATCH_STAGE.InProgress && state.matchElapsed < 240 - 1e-8) {
    s = Math.min(s, 240 - state.matchElapsed);
  }
  for (const t of state.territories) {
    const progress = t.temporaryOwner !== null ? t.fullControlProgress : t.captureProgress;
    if (progress > 0 && progress < 5 - 1e-8 && territoryRate(state, t) === 1) s = Math.min(s, 5 - progress);
  }
  return s;
}

function onOutpostChanged(
  state: RefereeRuntimeState,
  post: TerritoryInternal,
  rebuilt: boolean,
  callbacks: ZoneFieldCallbacks,
  announce = true,
): void {
  for (const r of state.robots.values()) {
    const fullyControlled = post.temporaryOwner === null && post.fullOwner === r.team;
    if (!fullyControlled) {
      r.buffs = r.buffs.filter(
        (b) =>
          !(
            b.sourceCode === RefereeBuffSource.OutpostTerritory &&
            (b.outpostSide === post.team || b.outpostSide === undefined)
          ),
      );
    }
    if (r.isOnline && isRobotAlive(r)) updateSupply(state, r, callbacks);
  }
  updateHighGroundState(state, callbacks);
  updateFortressesState(state, callbacks);
  state.sequence++;
  if (!announce) return;
  const halfZh = post.team === 'red' ? '红方' : '蓝方';
  const controller = post.temporaryOwner ?? post.fullOwner;
  const ownerZh = controller === 'red' ? '红方' : '蓝方';
  if (rebuilt) {
    emitRefereeEvent(state, 'outpost_rebuilt', `${ownerZh}前哨站重建成功`, 'info', 0);
  } else if (post.temporaryOwner === null) {
    emitRefereeEvent(state, 'outpost_restored', `${ownerZh}恢复${halfZh}前哨站区完全控制`, 'info', 0);
  } else if (post.temporaryOwner === post.fullOwner) {
    emitRefereeEvent(
      state,
      'outpost_destroyed_temporary',
      `${halfZh}前哨站被击毁，${ownerZh}暂获该区控制权`,
      'info',
      0,
    );
  } else {
    emitRefereeEvent(state, 'outpost_captured', `${ownerZh}占领${halfZh}前哨站增益点`, 'info', 0);
  }
}

function setFullControl(
  state: RefereeRuntimeState,
  territory: TerritoryInternal,
  owner: 'red' | 'blue',
  callbacks: ZoneFieldCallbacks,
  announce = true,
): void {
  territory.temporaryOwner = null;
  territory.captureProgress = 0;
  territory.fullControlProgress = 0;
  if (territory.kind !== RefereeTerritoryKind.Outpost) return;
  const rebuild = owner !== territory.fullOwner;
  if (rebuild) {
    territory.fullOwner = owner;
    getTeamState(state, territory.team).outpostHp = 500;
    state.rebuildCounts[teamIndex(territory.team)]++;
  }
  onOutpostChanged(state, territory, rebuild, callbacks, announce);
}

export function advanceTerritoriesState(
  state: RefereeRuntimeState,
  dt: number,
  callbacks: ZoneFieldCallbacks,
): void {
  if (state.rules.arenaId !== 'rmuc2027_7v7') return;
  for (const t of state.territories) {
    if (t.team !== 'red') continue;
    const other = state.territories.find((x) => x.kind === t.kind && x.team === 'blue');
    if (!other) continue;
    const c1 = t.temporaryOwner ?? t.fullOwner;
    const c2 = other.temporaryOwner ?? other.fullOwner;
    if (c1 === c2) {
      getTeamState(state, c1).control += dt * (t.kind === RefereeTerritoryKind.Outpost ? 1 : 3);
    }
  }

  for (let idx = state.territories.length - 1; idx >= 0; idx--) {
    const t = state.territories[idx];
    const rate = territoryRate(state, t);
    if (!rate) continue;
    if (t.temporaryOwner !== null) {
      t.fullControlProgress = Math.max(0, t.fullControlProgress + rate * dt);
      if (t.fullControlProgress >= 5 - 1e-8) {
        setFullControl(state, t, oppositeTeam(t.temporaryOwner), callbacks);
      }
      continue;
    }
    t.captureProgress = Math.max(0, t.captureProgress + rate * dt);
    if (t.captureProgress < 5 - 1e-8) continue;
    t.temporaryOwner = oppositeTeam(t.fullOwner);
    t.captureProgress = 0;
    if (t.kind === RefereeTerritoryKind.Outpost) {
      onOutpostChanged(state, t, false, callbacks);
    }
  }

  if (
    state.stage === MATCH_STAGE.InProgress &&
    state.matchElapsed >= 180 - 1e-8 &&
    state.matchElapsed - dt < 180 - 1e-8
  ) {
    updateFortressesState(state, callbacks);
  }
}

export function recordOutpostDestroyedState(
  state: RefereeRuntimeState,
  destroyedTeam: 'red' | 'blue',
  callbacks: ZoneFieldCallbacks,
  announce = true,
): void {
  if (state.rules.arenaId !== 'rmuc2027_7v7') return;
  const post = state.territories.find(
    (t) => t.team === destroyedTeam && t.kind === RefereeTerritoryKind.Outpost,
  );
  if (!post) return;
  stopOutpostRotationState(state, destroyedTeam);
  if (post.temporaryOwner !== null && post.temporaryOwner !== post.fullOwner) {
    setFullControl(state, post, post.temporaryOwner, callbacks, announce);
    return;
  }
  getTeamState(state, destroyedTeam).outpostHp = 0;
  if (post.temporaryOwner !== null) return;
  post.temporaryOwner = post.fullOwner;
  post.captureProgress = 0;
  post.fullControlProgress = 0;
  onOutpostChanged(state, post, false, callbacks, announce);
}

/**
 * Native `RefereeEngine.RepairOutpost`:
 * Restoring HP (> 0) through the referee panel cancels a pending rebuild
 * (`temporaryOwner === fullOwner`), not an ongoing enemy occupation (`temporaryOwner !== fullOwner`).
 */
export function repairOutpostState(
  state: RefereeRuntimeState,
  side: 'red' | 'blue',
  callbacks: ZoneFieldCallbacks,
): void {
  if (state.rules.arenaId !== 'rmuc2027_7v7' || getTeamState(state, side).outpostHp <= 0) return;
  const post = state.territories.find(
    (t) => t.team === side && t.kind === RefereeTerritoryKind.Outpost,
  );
  if (post && post.temporaryOwner === post.fullOwner) {
    setFullControl(state, post, post.fullOwner, callbacks, false);
  }
}

/** Fully restores an outpost's HP, original team ownership, rebuild count, and spin permission. */
export function resetOutpostState(
  state: RefereeRuntimeState,
  side: 'red' | 'blue',
  callbacks: ZoneFieldCallbacks,
): void {
  if (state.rules.arenaId !== 'rmuc2027_7v7') return;
  const idx = teamIndex(side);
  getTeamState(state, side).outpostHp = state.rules.outpostHp;
  getTeamState(state, side).outpostStoppedAt = null;
  state.rebuildCounts[idx] = 0;
  state.outpostSpinStoppedMask &= ~(side === 'red' ? 1 : 2);
  const post = state.territories.find(
    (t) => t.team === side && t.kind === RefereeTerritoryKind.Outpost,
  );
  if (post) {
    post.fullOwner = side;
    post.temporaryOwner = null;
    post.captureProgress = 0;
    post.fullControlProgress = 0;
    onOutpostChanged(state, post, false, callbacks, false);
  } else {
    state.sequence++;
  }
}
