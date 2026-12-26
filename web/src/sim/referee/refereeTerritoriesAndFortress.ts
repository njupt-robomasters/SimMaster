import {
  RefereeBuffKind,
  RefereeBuffSource,
  RefereeTerritoryKind,
} from './RuleSet2027';
import {
  canActivateRobot,
  emitRefereeEvent,
  getLogisticsLambdaForTeam,
  getTeamState,
  isOutOfCombat,
  isPracticeStage,
  isRobotAlive,
  MATCH_STAGE,
  oppositeTeam,
  stopOutpostRotationState,
  teamIndex,
  type RefereeBuffState,
  type RefereeRuntimeState,
  type RobotInternalState,
  type TerritoryInternal,
} from './refereeInternalTypes';

export interface ZoneFieldCallbacks {
  addBuff: (
    robotId: number,
    buff: Omit<RefereeBuffState, 'totalSeconds'> & { totalSeconds?: number },
  ) => void;
  addExperience: (robot: RobotInternalState, amount: number) => void;
}

export function isFortressShieldBuff(b: RefereeBuffState): boolean {
  return b.sourceCode === RefereeBuffSource.Fortress && b.kind === RefereeBuffKind.Defense;
}

export function isEnemyFortressBuff(b: RefereeBuffState): boolean {
  return b.sourceCode === RefereeBuffSource.Fortress && b.kind === RefereeBuffKind.Vulnerability;
}

export function onFortress(robot: RobotInternalState, half: 'red' | 'blue'): boolean {
  return canActivateRobot(robot) && (robot.rfidMask & (1n << BigInt(4 + teamIndex(half)))) !== 0n;
}

export function friendlyOutpost(
  state: RefereeRuntimeState,
  robot: RobotInternalState,
): 'red' | 'blue' | null {
  for (const t of state.territories) {
    if (
      t.kind === RefereeTerritoryKind.Outpost &&
      t.temporaryOwner === null &&
      t.fullOwner === robot.team &&
      (robot.rfidMask & (1n << BigInt(8 + teamIndex(t.team)))) !== 0n
    ) {
      return t.team;
    }
  }
  return null;
}

export function computeHealingRate(
  state: RefereeRuntimeState,
  robot: RobotInternalState,
): number {
  if (state.rules.arenaId === 'rmuc2027_7v7') {
    const rate = state.matchElapsed >= 240 - 1e-8 && isOutOfCombat(state, robot) ? 0.25 : 0.1;
    return robot.maxHp * rate * getLogisticsLambdaForTeam(state, robot.team);
  }
  const deficit =
    getTeamState(state, oppositeTeam(robot.team)).control - getTeamState(state, robot.team).control;
  return robot.maxHp * (deficit >= 400 ? 0.5 : deficit >= 200 ? 0.33 : 0.25);
}

export function updateHealingRate(state: RefereeRuntimeState, robot: RobotInternalState): void {
  for (const buff of robot.buffs) {
    if (
      buff.kind !== RefereeBuffKind.Healing ||
      (buff.sourceCode !== RefereeBuffSource.Supply &&
        buff.sourceCode !== RefereeBuffSource.OutpostTerritory)
    ) {
      continue;
    }
    buff.value =
      computeHealingRate(state, robot) *
      (buff.sourceCode === RefereeBuffSource.OutpostTerritory ? 0.5 : 1);
  }
}

export function updateSupply(
  state: RefereeRuntimeState,
  robot: RobotInternalState,
  callbacks: ZoneFieldCallbacks,
): void {
  const seven = state.rules.arenaId === 'rmuc2027_7v7';
  const atBase = seven && (robot.rfidMask & (1n << BigInt(2 + teamIndex(robot.team)))) !== 0n;
  const post = friendlyOutpost(state, robot);

  if (robot.weaknessRemaining > 0) {
    if (!robot.atSupply && !atBase && post === null) return;
    robot.weaknessRemaining = 0;
    robot.weaknessTotal = 0;
    if (!seven || robot.invulnerableFromReadBarRespawn) {
      const minimum = seven ? 10 : 0;
      robot.invulnerableRemaining = Math.min(
        robot.invulnerableRemaining,
        Math.max(0, minimum - robot.invulnerableElapsed),
      );
      if (robot.invulnerableRemaining <= 1e-8) {
        robot.invulnerableRemaining = 0;
        robot.invulnerableTotal = 0;
        robot.invulnerableFromReadBarRespawn = false;
      } else {
        robot.invulnerableTotal = minimum;
      }
    }
  }

  robot.canBuyHere =
    robot.atSupply ||
    atBase ||
    post !== null ||
    (seven && (robot.rfidMask & (1n << 10n)) !== 0n);

  if (atBase) {
    callbacks.addBuff(robot.id, {
      kind: RefereeBuffKind.Defense,
      value: 0.5,
      remainingSeconds: 2.0,
      source: 'renderOptionsSchema.Base',
      sourceCode: RefereeBuffSource.BaseTerritory,
      isSustainedActive: true,
    });
  }
  if (robot.atSupply) {
    callbacks.addBuff(robot.id, {
      kind: RefereeBuffKind.Healing,
      value: computeHealingRate(state, robot),
      remainingSeconds: 2.0,
      source: 'refereeModels.SupplyZone',
      sourceCode: RefereeBuffSource.Supply,
      isSustainedActive: true,
    });
  }
  if (post !== null) {
    callbacks.addBuff(robot.id, {
      kind: RefereeBuffKind.Healing,
      value: computeHealingRate(state, robot) / 2,
      remainingSeconds: 2.0,
      source: 'terrain.OutpostPoint',
      sourceCode: RefereeBuffSource.OutpostTerritory,
      isSustainedActive: true,
      outpostSide: post,
    });
  }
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
    const hillBit = 1n << BigInt(6 + teamIndex(t.team));
    const towerBit = 1n << BigInt(8 + teamIndex(t.team));
    const onHill = (r: RobotInternalState) => canActivateRobot(r) && (r.rfidMask & hillBit) !== 0n;

    let holderStillOn = false;
    for (const r of state.robots.values()) {
      if (r.team === t.highGroundHolder && onHill(r)) {
        holderStillOn = true;
        break;
      }
    }
    if (!holderStillOn) {
      let nextHolder: 'red' | 'blue' | null = null;
      for (const r of state.robots.values()) {
        if (onHill(r)) {
          nextHolder = r.team;
          break;
        }
      }
      t.highGroundHolder = nextHolder;
    }

    t.redActive = false;
    t.blueActive = false;
    for (const r of state.robots.values()) {
      if (!canActivateRobot(r)) continue;
      if (r.team === t.highGroundHolder && (r.rfidMask & hillBit) !== 0n) {
        callbacks.addBuff(r.id, {
          kind: RefereeBuffKind.Defense,
          value: 0.25,
          remainingSeconds: 2.0,
          source: 'terrain.CentralHighGround',
          sourceCode: RefereeBuffSource.Highland,
          isSustainedActive: true,
        });
      } else if ((r.rfidMask & towerBit) === 0n) {
        continue;
      }
      if (r.team === 'red') t.redActive = true;
      else t.blueActive = true;
    }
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

function refreshReserveAmmo(state: RefereeRuntimeState, owner: RobotInternalState): void {
  const i = teamIndex(owner.team);
  const t = getTeamState(state, owner.team);
  const damage = state.rules.baseHp - t.minimumBaseHp;
  owner.ammoReserve = Math.max(
    0,
    Math.min(500, 100 + Math.floor(damage / 15)) - state.fortressSpent[i],
  );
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
    const enemyAllowed =
      controller !== side && (isPracticeStage(state) || state.matchElapsed >= 180 - 1e-8);

    const sector = state.territories.find(
      (t) => t.team === side && t.kind === RefereeTerritoryKind.Base,
    );
    if (sector) {
      sector.redActive = false;
      sector.blueActive = false;
      for (const r of state.robots.values()) {
        if (!canActivateRobot(r)) continue;
        const onBase = (r.rfidMask & (1n << BigInt(2 + i))) !== 0n;
        const onF = (r.team === side ? active : enemyAllowed) && onFortress(r, side);
        if (!onBase && !onF) continue;
        if (r.team === 'red') sector.redActive = true;
        else sector.blueActive = true;
      }
    }

    const owner = active ? state.fortressQueue.find((r) => r.team === side) ?? null : null;
    const prevOwnerId = state.fortressOwner[i];
    if (prevOwnerId !== null && prevOwnerId !== owner?.id) {
      const previous = state.robots.get(prevOwnerId);
      if (previous && (!active || owner !== null || !canActivateRobot(previous))) {
        releaseFortressState(state, previous);
      }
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
      refreshReserveAmmo(state, owner);
    }

    if (!enemyAllowed) {
      for (const enemy of state.robots.values()) {
        if (enemy.team !== side) {
          enemy.buffs = enemy.buffs.filter((b) => !isEnemyFortressBuff(b));
        }
      }
      continue;
    }

    if ((state.openBaseMask & (1 << i)) !== 0) {
      for (const enemy of state.robots.values()) {
        if (enemy.team !== side) {
          enemy.buffs = enemy.buffs.filter((b) => !isEnemyFortressBuff(b));
        }
      }
      continue;
    }
    for (const r of state.robots.values()) {
      if (r.team !== side && onFortress(r, side)) {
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

export function splitAtFieldBoundary(state: RefereeRuntimeState, step: number): number {
  let s = step;
  if (state.stage === MATCH_STAGE.InProgress && state.matchElapsed < 180 - 1e-8) {
    s = Math.min(s, 180 - state.matchElapsed);
  }
  if (state.stage === MATCH_STAGE.InProgress && state.matchElapsed < 240 - 1e-8) {
    s = Math.min(s, 240 - state.matchElapsed);
  }
  for (const t of state.territories) {
    const progress = t.temporaryOwner !== null ? t.fullControlProgress : t.captureProgress;
    if (progress <= 0 || progress >= 5 - 1e-8) continue;
    const activeFor = (side: 'red' | 'blue') => (side === 'red' ? t.redActive : t.blueActive);
    const progressing =
      t.temporaryOwner !== null
        ? !activeFor(t.temporaryOwner)
        : !activeFor(t.fullOwner) && activeFor(oppositeTeam(t.fullOwner));
    if (progressing) s = Math.min(s, 5 - progress);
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
    const activeFor = (side: 'red' | 'blue') => (side === 'red' ? t.redActive : t.blueActive);
    if (t.temporaryOwner !== null) {
      t.fullControlProgress = activeFor(t.temporaryOwner) ? 0 : t.fullControlProgress + dt;
      if (t.fullControlProgress >= 5 - 1e-8) {
        setFullControl(state, t, oppositeTeam(t.temporaryOwner), callbacks);
      }
      continue;
    }
    if (t.redActive && t.blueActive) continue;
    const attacker = oppositeTeam(t.fullOwner);
    if (!activeFor(attacker)) {
      t.captureProgress = Math.max(0, t.captureProgress - dt);
      continue;
    }
    t.captureProgress += dt;
    if (t.captureProgress < 5 - 1e-8) continue;
    t.temporaryOwner = attacker;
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
