import { describe, expect, it } from 'vitest';
import {
  MATCH_STAGE,
  RefereeBuffKind,
  RefereeEngine2027,
  RefereeTerritoryKind,
  RuneStage,
  WebLocalSession,
} from '../index';
import type { MatchTickMsg } from '@/net/ProtoCodec';

function makeDeterministicRng(seedStart = 0.17) {
  let s = seedStart;
  return () => {
    s = (s + 0.271) % 0.997;
    return s;
  };
}

function getRobot(ref: RefereeEngine2027, id: number) {
  const found = ref.getSnapshot().robots.find((r) => r.robotId === id);
  if (!found) throw new Error(`Robot ${id} not found`);
  return found;
}

describe('RefereeRulesParity — 1:1 the reference simulator Referee & ArenaProps Parity Suite', () => {
  it('Practice (NotStarted): destroying Outpost via combat damage unlocks Base shield, rebuilds to enemy 500 HP after 5s, and STAYS STOPPED in ArenaPropController', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 0,
      rng: makeDeterministicRng(),
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0, 3);

    const ref = session.getRefereeEngine();
    expect(ref.currentStage).toBe(MATCH_STAGE.NotStarted);
    expect(ref.isPractice).toBe(true);
    expect(ref.isBaseInvulnerable('red')).toBe(true);

    // Step briefly in NotStarted so Red Outpost is spinning normally
    session.stepFrame(0.2);
    expect(Math.abs(session.getArenaPropUiSnapshot().outpost[0].angularSpeedRadS)).toBeGreaterThan(2.0);

    // Shoot Red Outpost down to 0 HP in Practice (NotStarted) via 50 x 20 raw damage
    ref.drainEvents();
    for (let i = 0; i < 50; i++) {
      ref.applyOutpostDamage('red', 20, 103);
    }
    expect(ref.getSnapshot().redOutpostHp).toBe(0);
    expect(ref.isBaseInvulnerable('red')).toBe(false);
    expect(ref.isOutpostRotationStopped('red')).toBe(true);
    expect(ref.drainEvents().some((e) => e.code === 'outpost_destroyed_temporary')).toBe(true);

    // Advance 2.0s -> Outpost has braked smoothly to rest and HP is still 0 (< 5s rebuild delay)
    for (let i = 0; i < 20; i++) session.stepFrame(0.1);
    expect(session.getLatestMatchSnapshot().redOutpostHp).toBe(0);
    expect(session.getLatestRenderFrame().props.redOutpostHp).toBe(0);
    expect(session.getArenaPropUiSnapshot().outpost[0].angularSpeedRadS).toBeCloseTo(0, 5);

    // Advance remaining 3.5s (total 5.5s > 5s) -> Rebuilds as BLUE 500 HP, Base remains vulnerable, AND rotation stays STOPPED!
    for (let i = 0; i < 35; i++) session.stepFrame(0.1);
    const snap = session.getLatestMatchSnapshot();
    const props = session.getLatestRenderFrame().props;
    expect(snap.stage).toBe(MATCH_STAGE.NotStarted);
    expect(snap.redOutpostHp).toBe(500);
    expect(snap.redOutpostRebuilds).toBe(1);
    expect(snap.redBaseInvulnerable).toBe(false);
    expect(ref.getOutpostOwner('red')).toBe('blue');
    expect(props.redOutpostHp).toBe(500);
    expect(props.redOutpostOwner).toBe('blue');
    expect(session.getArenaPropUiSnapshot().outpost[0].angularSpeedRadS).toBeCloseTo(0, 5);

    // Step another 1.0s to prove the rebuilt 500 HP Outpost NEVER resumes spinning in NotStarted!
    const angleAfterRebuild = props.redOutpostAngleRad;
    for (let i = 0; i < 10; i++) session.stepFrame(0.1);
    expect(session.getArenaPropUiSnapshot().outpost[0].angularSpeedRadS).toBeCloseTo(0, 5);
    expect(session.getLatestRenderFrame().props.redOutpostAngleRad).toBeCloseTo(angleAfterRebuild, 6);

    // Base can now be damaged in Practice without ending the non-match session
    expect(ref.applyBaseDamage('red', 2500, 103)).toBe(2500);
    expect(ref.getSnapshot().redBaseHp).toBe(7500);
    expect(ref.currentStage).toBe(MATCH_STAGE.NotStarted);

    // Second destruction of the Blue-owned 500 HP Red Outpost rebuilds it back to RED 500 HP (`redOutpostRebuilds = 2`)
    ref.applyOutpostDamage('red', 500, 3);
    expect(ref.getSnapshot().redOutpostHp).toBe(0);
    for (let i = 0; i < 55; i++) session.stepFrame(0.1);
    expect(session.getLatestMatchSnapshot().redOutpostHp).toBe(500);
    expect(session.getLatestMatchSnapshot().redOutpostRebuilds).toBe(2);
    expect(ref.getOutpostOwner('red')).toBe('red');
    expect(ref.isBaseInvulnerable('red')).toBe(true);
    expect(session.getLatestRenderFrame().props.redOutpostOwner).toBe('red');
    expect(session.getLatestRenderFrame().props.redOutpostHp).toBe(500);
    expect(session.getArenaPropUiSnapshot().outpost[0].angularSpeedRadS).toBeCloseTo(0, 5);

    session.dispose();
  });

  it('Practice (NotStarted): Outpost destruction via prop edit / combat AFTER manual prop override clears lock, reflects live HP, and rebuilds to enemy 500 HP', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 0,
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0, 3);

    const ref = session.getRefereeEngine();

    // 1. User manually overrides Blue Outpost spin & speed in Props Console, then shoots it down
    session.applyPropCommand({ type: 'setOutpostSpeed', team: 'blue', speedRadS: 3.5 });
    session.applyPropCommand({ type: 'setOutpostSpin', team: 'blue', spinDir: 'ccw' });
    session.stepFrame(0.1);
    expect(session.getArenaPropController().hasManualOverride('blue', 'outpost')).toBe(true);

    // Partial bullet damage MUST update RenderPropState immediately (never frozen at 1000 by manual override!)
    ref.applyOutpostDamage('blue', 400, 3);
    session.stepFrame(0.05);
    expect(session.getLatestRenderFrame().props.blueOutpostHp).toBe(600);

    // Fatal bullet damage destroys Blue Outpost -> releases manual override, brakes, then rebuilds as Red 500 HP!
    ref.applyOutpostDamage('blue', 600, 3);
    session.stepFrame(0.05);
    expect(session.getLatestRenderFrame().props.blueOutpostHp).toBe(0);
    expect(session.getArenaPropController().hasManualOverride('blue', 'outpost')).toBe(false);
    for (let i = 0; i < 55; i++) session.stepFrame(0.1);
    expect(session.getLatestRenderFrame().props.blueOutpostOwner).toBe('red');
    expect(session.getLatestRenderFrame().props.blueOutpostHp).toBe(500);
    expect(session.getArenaPropUiSnapshot().outpost[1].angularSpeedRadS).toBeCloseTo(0, 5);

    // 2. PREVIEW_HP drag to 0 (`commit: false`) is visual-only: never unlocks Base, never brakes Outpost, expires in 1.5s
    session.applyPropCommand({ type: 'setOutpostHp', team: 'red', hp: 0, commit: false });
    expect(session.getLatestRenderFrame().props.redOutpostHp).toBe(0);
    expect(ref.getSnapshot().redOutpostHp).toBe(1000);
    expect(ref.isBaseInvulnerable('red')).toBe(true);
    session.stepFrame(0.2);
    expect(Math.abs(session.getArenaPropUiSnapshot().outpost[0].angularSpeedRadS)).toBeGreaterThan(2.0);
    for (let i = 0; i < 15; i++) session.stepFrame(0.1); // > 1.5s preview TTL
    expect(session.getLatestRenderFrame().props.redOutpostHp).toBe(1000);

    // 3. Committed 0 HP in Practice (`setOutpostHp(..., 0, commit: true)`) flips Red Outpost to Blue 500 HP after 5s and stays stopped
    session.applyPropCommand({ type: 'setOutpostHp', team: 'red', hp: 0, commit: true });
    for (let i = 0; i < 55; i++) session.stepFrame(0.1);
    expect(session.getLatestRenderFrame().props.redOutpostOwner).toBe('blue');
    expect(session.getLatestRenderFrame().props.redOutpostHp).toBe(500);
    expect(session.getArenaPropUiSnapshot().outpost[0].angularSpeedRadS).toBeCloseTo(0, 5);

    session.dispose();
  });

  it('Practice uses RMUC table 5-22 for a contested outpost and keeps editor repairs separate from capture', () => {
    // 1. Enemy holds temporary control of Red Outpost -> destroying it IMMEDIATELY rebuilds as Blue 500 HP (0s delay)
    const refInstant = new RefereeEngine2027('rmuc2027_7v7');
    expect(refInstant.currentStage).toBe(MATCH_STAGE.NotStarted);
    refInstant.drainEvents();
    refInstant.updateField(new Map([[103, { x: 11.2, y: 3.7, z: 0 }]]));
    refInstant.advance(5.0);
    expect(refInstant.drainEvents().some((e) => e.code === 'outpost_captured')).toBe(true);
    expect(refInstant.isBaseInvulnerable('red')).toBe(false);

    refInstant.applyOutpostDamage('red', 1000, 103);
    expect(refInstant.getSnapshot().redOutpostHp).toBe(500);
    expect(refInstant.getSnapshot().redOutpostRebuilds).toBe(1);
    expect(refInstant.getOutpostOwner('red')).toBe('blue');
    expect(refInstant.isOutpostRotationStopped('red')).toBe(true);

    // 2. RepairOutpost (`set-red-outpost-hp` > 0) cancels pending rebuild when destroyed (temporaryOwner === fullOwner)
    const refRepair = new RefereeEngine2027('rmuc2027_7v7');
    refRepair.executeRefereeCommand('set-red-outpost-hp', undefined, 0);
    expect(refRepair.getSnapshot().redOutpostHp).toBe(0);
    expect(refRepair.isBaseInvulnerable('red')).toBe(false);
    refRepair.advance(3.0); // 3s into 5s rebuild countdown
    refRepair.executeRefereeCommand('set-red-outpost-hp', undefined, 1000);
    expect(refRepair.getSnapshot().redOutpostHp).toBe(1000);
    expect(refRepair.isBaseInvulnerable('red')).toBe(true);
    const terrAfterRepair = refRepair
      .getSnapshot()
      .territories.find((t) => t.team === 'red' && t.kind === RefereeTerritoryKind.Outpost)!;
    expect(terrAfterRepair.temporaryOwner).toBe('none');
    // Advancing 10s must NOT flip the repaired outpost to Blue!
    refRepair.advance(10.0);
    expect(refRepair.getOutpostOwner('red')).toBe('red');
    expect(refRepair.getSnapshot().redOutpostHp).toBe(1000);
    expect(refRepair.getSnapshot().redOutpostRebuilds).toBe(0);

    // 3. RepairOutpost MUST NOT cancel an enemy's ongoing temporary occupation of an intact outpost
    const refOccupied = new RefereeEngine2027('rmuc2027_7v7');
    refOccupied.updateField(new Map([[103, { x: 11.2, y: 3.7, z: 0 }]]));
    refOccupied.advance(5.0);
    expect(refOccupied.isBaseInvulnerable('red')).toBe(false);
    refOccupied.executeRefereeCommand('set-red-outpost-hp', undefined, 1000);
    const terrOccupied = refOccupied
      .getSnapshot()
      .territories.find((t) => t.team === 'red' && t.kind === RefereeTerritoryKind.Outpost)!;
    expect(terrOccupied.temporaryOwner).toBe('blue');
    expect(refOccupied.isBaseInvulnerable('red')).toBe(false);
  });

  it('Practice Fortress, 3V3 Practice Control Drain, SelfCheck Health Reset, set-match-time >= 180s, and Dart Station 30s Window match the reference simulator', async () => {
    // 1. Practice Fortress unlocks immediately on Outpost loss, opens Base armor & stops opponent Outpost, resets on Countdown -> InProgress
    const refFort = new RefereeEngine2027('rmuc2027_7v7');
    refFort.applyOutpostDamage('red', 1000, 103);
    refFort.advance(5.0);
    expect(refFort.getOutpostOwner('red')).toBe('blue');
    expect(refFort.getSnapshot().redOutpostHp).toBe(500);
    // Blue 104 stands on Red Fortress (6.6, 7.5) for 10s in Practice -> opens Red Base & stops Blue Outpost!
    refFort.updateField(new Map([[104, { x: 6.6, y: 7.5, z: 0 }]]));
    refFort.advance(10.0);
    expect((refFort.openBaseBitmask & 1) !== 0).toBe(true);
    expect(refFort.isOutpostRotationStopped('blue')).toBe(true);
    // Transition through Prep -> SelfCheck -> Countdown -> InProgress resets warmup field cleanly
    expect(refFort.startMatch()).toBe(true);
    refFort.advance(200.0);
    expect(refFort.currentStage).toBe(MATCH_STAGE.InProgress);
    expect(refFort.getSnapshot().redOutpostHp).toBe(1000);
    expect(refFort.getOutpostOwner('red')).toBe('red');
    expect(refFort.openBaseBitmask).toBe(0);
    expect(refFort.isOutpostRotationStopped('red')).toBe(false);
    expect(refFort.isOutpostRotationStopped('blue')).toBe(false);

    // 2. 3V3 Practice drains Control to 0 without comeback gold or premature finish, then resets on InProgress
    const ref3 = new RefereeEngine2027('rmul2027_3v3');
    ref3.updateField(new Map([[3, { x: 6, y: 4, z: 0 }]]));
    ref3.advance(605.0);
    expect(ref3.getSnapshot().blueControl).toBe(0);
    expect(ref3.getSnapshot().blueGold).toBe(200);
    expect(ref3.currentStage).toBe(MATCH_STAGE.NotStarted);
    ref3.skipToStage(MATCH_STAGE.InProgress);
    expect(ref3.getSnapshot().blueControl).toBe(600);

    // 3. skipToStage(SelfCheck) heals non-ejected robots and clears respawn timer (MatchStateMachine.cs:145)
    const refCheck = new RefereeEngine2027('rmuc2027_7v7');
    refCheck.applyRobotDamage(103, 3, 200);
    expect(getRobot(refCheck, 3).isAlive).toBe(false);
    expect(getRobot(refCheck, 3).respawnRemainingSeconds).toBeGreaterThan(0);
    refCheck.skipToStage(MATCH_STAGE.SelfCheck);
    expect(getRobot(refCheck, 3).isAlive).toBe(true);
    expect(getRobot(refCheck, 3).hp).toBe(getRobot(refCheck, 3).maxHp);
    expect(getRobot(refCheck, 3).respawnRemainingSeconds).toBe(0);

    // 4. set-match-time jumping past 180s elapsed in InProgress updates Rune to Large & stops Outposts
    const refTime = new RefereeEngine2027('rmuc2027_7v7');
    refTime.skipToStage(MATCH_STAGE.InProgress);
    refTime.executeRefereeCommand('set-match-time', undefined, 220); // elapsed = 420 - 220 = 200s >= 180s
    expect(refTime.getRuneSides()[0].large).toBe(true);
    expect(refTime.isOutpostRotationStopped('red')).toBe(true);
    expect(refTime.isOutpostRotationStopped('blue')).toBe(true);

    // 5. The practice door tool starts one 30-second test window and closes it on demand.
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 0,
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0, 3);
    expect(session.getRefereeEngine().getTeamInternalStats('red').dartWindowSeconds).toBeNull();
    session.applyPropCommand({ type: 'setStationDoor', team: 'red', door: 1.0 });
    session.stepFrame(0.1);
    expect(session.getRefereeEngine().getTeamInternalStats('red').dartWindowSeconds).toBeCloseTo(30.0, 2);
    session.stepFrame(2.0);
    expect(session.getRefereeEngine().getTeamInternalStats('red').dartWindowSeconds).toBeCloseTo(28.0, 2);
    session.applyPropCommand({ type: 'setStationDoor', team: 'red', door: 0.0 });
    session.stepFrame(0.1);
    expect(session.getRefereeEngine().getTeamInternalStats('red').dartWindowSeconds).toBeNull();
    session.dispose();
  });

  it('Power Rune stepped demo & blanking parity: live stepped hits award buffs, button-stepped groups grant 0 buffs, and blanking darkens RenderPropState', async () => {
    const rng = makeDeterministicRng(0.31);
    const ref = new RefereeEngine2027('rmuc2027_7v7', rng);
    const hitLit = () => {
      const lit = ref.getRuneSides()[0].lit;
      const blade = Math.round(Math.log2(lit & -lit));
      expect(ref.hitPowerRune(3, 12, blade, 0, 0, 22, true)).toBe(true);
    };

    // 1. Stepped Large Rune: live 10-hit pairs succeed even after long pause & award full 60s buffs
    ref.setRuneDevice(0, 1, null, true, false, true);
    expect(ref.getRuneSides()[0].inStepMode).toBe(true);
    for (let g = 0; g < 5; g++) {
      hitLit();
      ref.advance(12.0); // extended pause during step mode must NOT time out second window
      hitLit();
      ref.advance(0.15);
    }
    const active = ref.getRuneSides()[0];
    expect(active.stage).toBe(RuneStage.Active);
    expect(active.inStepMode).toBe(false);
    expect(active.noTimeout).toBe(false);
    expect(active.remaining).toBeCloseTo(59.85, 2);
    expect(getRobot(ref, 3).buffs.some((b) => b.kind === RefereeBuffKind.Attack && b.value === 3)).toBe(true);

    // 2. Button-advanced group forfeits live reward (PowerRuneTests.ButtonAdvancedGroupsCannotBeCountedAsLivePairs)
    const refBtn = new RefereeEngine2027('rmuc2027_7v7', makeDeterministicRng(0.41));
    refBtn.setRuneDevice(0, 1, null, true, false, true);
    const lit0 = refBtn.getRuneSides()[0].lit;
    expect(refBtn.hitPowerRune(3, 12, Math.round(Math.log2(lit0 & -lit0)), 0, 0, 22, true)).toBe(true);
    expect(refBtn.advanceRuneDemo(0, false)).toBe(true); // button step forfeits group 0!
    for (let g = 1; g < 5; g++) {
      const m1 = refBtn.getRuneSides()[0].lit;
      expect(refBtn.hitPowerRune(3, 12, Math.round(Math.log2(m1 & -m1)), 0, 0, 22, true)).toBe(true);
      const m2 = refBtn.getRuneSides()[0].lit;
      expect(refBtn.hitPowerRune(3, 12, Math.round(Math.log2(m2 & -m2)), 0, 0, 22, true)).toBe(true);
      refBtn.advance(0.15);
    }
    expect(refBtn.getRuneSides()[0].stage).toBe(RuneStage.Active);
    expect(refBtn.getRuneSides()[0].noTimeout).toBe(true);
    expect(refBtn.getRuneSides()[0].completedLarge).toBe(0);
    expect(getRobot(refBtn, 3).buffs).toHaveLength(0);

    // 3. Blanking interval darkens ArenaPropController.toRenderPropState (Native ArenaProps.cs:178-180)
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 3,
      rng: makeDeterministicRng(0.51),
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3, 1);
    const sRef = session.getRefereeEngine();
    expect(sRef.triggerPowerRune(3)).toBe(true);
    const firstMask = sRef.getRuneSides()[0].lit;
    expect(sRef.hitPowerRune(3, 12, Math.round(Math.log2(firstMask & -firstMask)), 0, 0, 22, true)).toBe(true);
    expect(sRef.getRuneSides()[0].blanking).toBeCloseTo(0.15, 4);
    const blankProps = session.getArenaPropController().toRenderPropState(sRef.getSnapshot(), sRef);
    expect(blankProps.powerRuneLitMask).toBe(0);
    expect(blankProps.powerRuneLockedMask).toBe(0);
    session.dispose();
  });

  it('hydrateFromMatchTick preserves Fortress reserve/owner, ReadBar permanent weakness, OOC timer, and Sentry minutes across Host Migration', () => {
    const migrated = new RefereeEngine2027('rmuc2027_7v7');
    const tick: MatchTickMsg = {
      stage: MATCH_STAGE.InProgress,
      elapsed: 125,
      phaseRemainingSeconds: 295,
      redBaseHp: 8500,
      blueBaseHp: 10000,
      redOutpostHp: 500,
      blueOutpostHp: 1000,
      redRebuilds: 1,
      blueRebuilds: 0,
      stoppedOutposts: 1,
      robots: [
        {
          robotId: 3,
          hp: 200,
          maxHp: 200,
          online: true,
          reserve: 180,
          isFortressActive: true,
          combat: 4.5,
          lastAcceptedShot: 77,
          respawnPowerBoost: 3.5,
          pendingAmmoDelay: 2.5,
          pendingAmmo: 0,
        },
        {
          robotId: 4,
          hp: 20,
          maxHp: 200,
          online: true,
          invulnerable: 10,
          weaknessRemaining: 30,
          weaknessTotal: 30,
          readBarRespawn: true,
          isWeak: true,
        },
        {
          robotId: 7,
          hp: 400,
          maxHp: 400,
          online: true,
          ammoRemaining: 500,
          sentryMinutesCollected: 2,
        },
      ],
    };

    migrated.hydrateFromMatchTick(tick);

    // Fortress defender keeps reserve ammo in snapshot (not zeroed by missing fortressOwner!)
    expect(getRobot(migrated, 3).ammoReserve).toBe(180);
    // Out-of-combat timer preserved -> remote health rejected until 4.5s elapse
    expect(getRobot(migrated, 3).outOfCombatSeconds).toBeCloseTo(4.5, 2);
    expect(migrated.buyRemoteHealth(3).accepted).toBe(false);
    // RespawnPowerBoost & LastAcceptedShot & pendingAmmo fallback preserved
    expect(migrated.getRobotInternal(3)?.lastAcceptedShot).toBe(77);
    expect(migrated.getRobotInternal(3)?.pendingAmmo).toBe(100);
    expect(getRobot(migrated, 3).chassisPowerLimitWatts).toBe(90); // 45W * 2

    // Read-bar respawn permanent weakness persists past 35s until Supply/Base/Outpost card!
    migrated.advance(35.0);
    expect(getRobot(migrated, 4).invulnerableSeconds).toBe(0);
    expect(getRobot(migrated, 4).weaknessRemainingSeconds).toBeGreaterThan(0);

    // Sentry already collected 2 minutes -> standing at supply at t=160s (min=2) collects ZERO duplicate ammo!
    migrated.updateField(new Map([[7, { x: 2.0, y: 2.0, z: 0 }]]));
    expect(getRobot(migrated, 7).ammoRemaining).toBe(500);
  });
});
