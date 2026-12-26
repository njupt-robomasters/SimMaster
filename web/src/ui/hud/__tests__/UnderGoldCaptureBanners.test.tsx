// @vitest-environment jsdom
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  MatchStage,
  type MatchControlZoneSnapshot,
  type MatchRobotSnapshot,
  type MatchSnapshot,
  type MatchTerritorySnapshot,
} from '@/contracts';
import {
  MATCH_STAGE,
  RefereeBuffKind,
  RefereeBuffSource,
  RefereeEngine2027,
  RefereeTerritoryKind,
} from '@/sim/referee';
import { derive3v3ControlZones } from '../hudUtils';
import { CONTROL_ZONE_COLORS, ControlZoneStrip } from '../ControlZoneStrip';
import {
  CAPTURE_BANNER_COLORS,
  UnderGoldCaptureBanners,
  computeOutpostProgress,
  evaluateControlZoneCards,
  evaluateFortressBanner,
  evaluateTerritoryBanner,
} from '../overlays/UnderGoldCaptureBanners';

function makeRobot(overrides: Partial<MatchRobotSnapshot> = {}): MatchRobotSnapshot {
  return {
    robotId: 3,
    team: 'red',
    profileId: 'wheel_leg',
    hp: 200,
    maxHp: 200,
    level: 1,
    experience: 0,
    ammoRemaining: 50,
    ammoReserve: 0,
    currentHeat: 0,
    heatLimit: 100,
    coolingRate: 20,
    chassisPowerWatts: 40,
    chassisPowerLimitWatts: 45,
    superCapEnergyRatio: 1,
    chassisCutSeconds: 0,
    overpowerRemainingSeconds: 0,
    respawnRemainingSeconds: 0,
    respawnTotalSeconds: 15,
    invulnerableSeconds: 0,
    weaknessRemainingSeconds: 0,
    fireLockRemainingSeconds: 0,
    isAlive: true,
    isOnline: true,
    isDisabled: false,
    isHeatLocked: false,
    isRedCardEjected: false,
    yellowCards: 0,
    inSupplyZone: false,
    damageDealt: 0,
    kills: 0,
    rfidMask1: 0,
    rfidMask2: 0,
    captureSeconds: 0,
    captureHoldSeconds: 0,
    buffs: [],
    ...overrides,
  };
}

function makeTerritory(overrides: Partial<MatchTerritorySnapshot> = {}): MatchTerritorySnapshot {
  return {
    team: 'red',
    kind: RefereeTerritoryKind.Outpost,
    fullOwner: 'red',
    temporaryOwner: 'none',
    captureProgressSeconds: 0,
    fullControlProgressSeconds: 0,
    highGroundHolder: 'none',
    redActive: false,
    blueActive: false,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<MatchSnapshot> = {}): MatchSnapshot {
  return {
    sequence: 1,
    resetSequence: 1,
    arenaId: 'rmuc2027_7v7',
    stage: MatchStage.InProgress,
    phaseRemainingSeconds: 300,
    elapsedSeconds: 190,
    redGold: 800,
    blueGold: 800,
    redBaseHp: 10000,
    blueBaseHp: 10000,
    redOutpostHp: 1000,
    blueOutpostHp: 1000,
    redScore: 0,
    blueScore: 0,
    redControl: 0,
    blueControl: 0,
    winnerTeam: 0,
    winReasonCode: 0,
    currentRound: 1,
    totalRounds: 3,
    robots: [
      makeRobot({ robotId: 3, team: 'red' }),
      makeRobot({ robotId: 103, team: 'blue' }),
    ],
    territories: [],
    controlZones: [],
    rune: {
      angleRad: 0,
      direction: 1,
      redStage: 0,
      blueStage: 0,
      redLitMask: 0,
      blueLitMask: 0,
      redRemainingSec: 0,
      blueRemainingSec: 0,
      isLarge: false,
      isStopped: false,
    },
    customUiGraphics: [],
    muzzleSpeedMps: 24,
    ...overrides,
  };
}

describe('UnderGoldCaptureBanners — Outpost Territory Capture / Retreat / Contested / Recovery', () => {
  it('increases 0 -> 5s while active, smoothly decays on retreat, freezes when contested, and counts down recovery on temporaryOwner', () => {
    const redOutpostRfid = 1 << 8; // Red Outpost point bit 8
    const blueAttacker = makeRobot({ robotId: 103, team: 'blue', rfidMask1: redOutpostRfid });
    const redDefender = makeRobot({ robotId: 3, team: 'red', rfidMask1: redOutpostRfid });

    // 1. Active capture: 2.0s -> +0.4s => 2.4s / 5.0s
    const capturingSnap = makeSnapshot({
      robots: [redDefender, blueAttacker],
      territories: [
        makeTerritory({
          team: 'red',
          fullOwner: 'red',
          captureProgressSeconds: 2.0,
          redActive: false,
          blueActive: true,
        }),
      ],
    });

    const cap0 = evaluateTerritoryBanner(capturingSnap, 103, 0);
    expect(cap0).not.toBeNull();
    expect(cap0!.mode).toBe('capture');
    expect(cap0!.value).toBeCloseTo(2.0, 4);
    expect(cap0!.maximum).toBe(5);
    expect(cap0!.text).toContain('占领敌方前哨阵地中');
    expect(cap0!.text).toContain('2.0s / 5.0s');
    expect(cap0!.animate).toBe(true);

    const capPlus = evaluateTerritoryBanner(capturingSnap, 103, 0.4);
    expect(capPlus!.value).toBeCloseTo(2.4, 4);
    expect(capPlus!.text).toContain('2.4s / 5.0s');

    // Clamps interpolation at 0.65s (legacy InterpolationLimit) and never exceeds 5.0s
    expect(computeOutpostProgress(capturingSnap.territories[0], 2.0)).toBeCloseTo(2.65, 4);
    expect(
      computeOutpostProgress(
        makeTerritory({ captureProgressSeconds: 4.8, blueActive: true }),
        0.5,
      ),
    ).toBe(5);

    // Defender does NOT see attacker capture banner; Spectator DOES
    expect(evaluateTerritoryBanner(capturingSnap, 3, 0)).toBeNull();
    expect(evaluateTerritoryBanner(capturingSnap, null, 0.2)?.value).toBeCloseTo(2.2, 4);

    // 2. Retreating (!redActive && !blueActive): smoothly decays (-dt) and hides at 0
    const retreatingSnap = makeSnapshot({
      robots: [redDefender, makeRobot({ robotId: 103, team: 'blue', rfidMask1: 0 })],
      territories: [
        makeTerritory({
          team: 'red',
          fullOwner: 'red',
          captureProgressSeconds: 0.5,
          redActive: false,
          blueActive: false,
        }),
      ],
    });

    const retStart = evaluateTerritoryBanner(retreatingSnap, 103, 0);
    expect(retStart!.mode).toBe('retreat');
    expect(retStart!.value).toBeCloseTo(0.5, 4);
    expect(retStart!.barColor).toBe(CAPTURE_BANNER_COLORS.amberBar);
    expect(retStart!.barColor).toBe('#FFD376');
    expect(retStart!.accentColor).toBe('#F4A261');
    expect(retStart!.text).toContain('前哨阵地占领回退中');
    expect(retStart!.text).toContain('0.5s / 5.0s');

    // Red attacking Blue's outpost ALWAYS uses Theme Blue (#1FA4F5, NEVER Red!) for active capture/recovery,
    // and Warning Yellow/Amber (#FFD376 / #F4A261) for retreat & contested states.
    const blueOutpostRfid = 1 << 9; // Blue Outpost point bit 9
    const redAttacker = makeRobot({ robotId: 3, team: 'red', rfidMask1: blueOutpostRfid });
    const redCapturingBlueSnap = makeSnapshot({
      robots: [redAttacker, makeRobot({ robotId: 103, team: 'blue' })],
      territories: [
        makeTerritory({
          team: 'blue',
          fullOwner: 'blue',
          captureProgressSeconds: 2.2,
          redActive: true,
          blueActive: false,
        }),
      ],
    });
    const redCap = evaluateTerritoryBanner(redCapturingBlueSnap, 3, 0);
    expect(redCap!.mode).toBe('capture');
    expect(redCap!.barColor).toBe('#1FA4F5');
    expect(redCap!.accentColor).toBe('#1FA4F5');
    expect(redCap!.barColor).not.toBe('#FF4655');

    const redRetreatSnap = makeSnapshot({
      robots: [makeRobot({ robotId: 3, team: 'red', rfidMask1: 0 }), makeRobot({ robotId: 103, team: 'blue' })],
      territories: [
        makeTerritory({
          team: 'blue',
          fullOwner: 'blue',
          captureProgressSeconds: 1.4,
          redActive: false,
          blueActive: false,
        }),
      ],
    });
    const redRet = evaluateTerritoryBanner(redRetreatSnap, 3, 0);
    expect(redRet!.mode).toBe('retreat');
    expect(redRet!.barColor).toBe('#FFD376');
    expect(redRet!.accentColor).toBe('#F4A261');
    expect(redRet!.barColor).not.toBe('#FF4655');

    const retMid = evaluateTerritoryBanner(retreatingSnap, 103, 0.3);
    expect(retMid!.value).toBeCloseTo(0.2, 4);
    expect(retMid!.text).toContain('0.2s / 5.0s');

    // Once decayed to 0, banner disappears cleanly
    expect(evaluateTerritoryBanner(retreatingSnap, 103, 0.6)).toBeNull();

    // 3. Contested (redActive && blueActive): freezes progress & shows contested copy
    const contestedSnap = makeSnapshot({
      robots: [redDefender, blueAttacker],
      territories: [
        makeTerritory({
          team: 'red',
          fullOwner: 'red',
          captureProgressSeconds: 3.1,
          redActive: true,
          blueActive: true,
        }),
      ],
    });
    const contested = evaluateTerritoryBanner(contestedSnap, 103, 0.5);
    expect(contested!.mode).toBe('contested');
    expect(contested!.value).toBeCloseTo(3.1, 4);
    expect(contested!.animate).toBe(false);
    expect(contested!.text).toBe('前哨阵地争夺中（已暂停）');
    expect(contested!.barColor).toBe(CAPTURE_BANNER_COLORS.amberBar);

    // Paused match freezes progress; Settlement hides banner
    const paused = evaluateTerritoryBanner(
      { ...capturingSnap, stage: MatchStage.Paused },
      103,
      0.5,
    );
    expect(paused!.value).toBeCloseTo(2.0, 4);
    expect(paused!.animate).toBe(false);
    expect(
      evaluateTerritoryBanner({ ...capturingSnap, stage: MatchStage.Settlement }, 103, 0),
    ).toBeNull();

    // 4. Recovery when temporaryOwner is set and fullControlProgressSeconds > 0
    const recoverySnap = makeSnapshot({
      territories: [
        makeTerritory({
          team: 'red',
          fullOwner: 'red',
          temporaryOwner: 'blue',
          captureProgressSeconds: 0,
          fullControlProgressSeconds: 1.5,
          redActive: false,
          blueActive: false,
        }),
      ],
    });
    const rec0 = evaluateTerritoryBanner(recoverySnap, 3, 0);
    expect(rec0!.mode).toBe('recovery');
    expect(rec0!.value).toBeCloseTo(3.5, 4);
    expect(rec0!.barColor).toBe('#1FA4F5');
    expect(rec0!.accentColor).toBe('#1FA4F5');
    expect(rec0!.text).toContain('前哨阵地恢复完全控制');
    expect(rec0!.text).toContain('3.5s');

    const recDt = evaluateTerritoryBanner(recoverySnap, 3, 0.4);
    expect(recDt!.value).toBeCloseTo(3.1, 4);

    // SSR output verifies ChamferFrame styling & non-collision positioning
    const html = renderToStaticMarkup(
      React.createElement(UnderGoldCaptureBanners, {
        snapshot: capturingSnap,
        focusRobotId: 103,
        hudScale: 1,
        elapsedSecondsOverride: 0.2,
      }),
    );
    expect(html).toContain('data-under-gold-capture-banners');
    expect(html).toContain('data-territory-banner="true"');
    expect(html).toContain('data-banner-mode="capture"');
    expect(html).toContain('min-w-[260px]');
    expect(html).toContain('pointer-events-none');
    expect(html).toContain('top:188px'); // cleanly below Row 2 Gold bar (y=181px) & above DeliveryCountdownBanner (244px)
    expect(html).toContain('2.2s / 5.0s');
  });
});

describe('UnderGoldCaptureBanners — Enemy Fortress 10s Capture + 3s Amber Retention', () => {
  it('progresses 0 -> 10s in cyan while occupying and switches to 3s amber hold countdown when leaving before 10s', () => {
    const activeAttacker = makeRobot({
      robotId: 103,
      team: 'blue',
      captureSeconds: 4.5,
      captureHoldSeconds: 3.0,
      buffs: [
        {
          kind: RefereeBuffKind.Vulnerability,
          value: 1.0,
          remainingSeconds: 2.0,
          totalSeconds: 2.0,
          sourceCode: RefereeBuffSource.Fortress,
          isSustainedActive: true,
        },
      ],
    });

    const activeSnap = makeSnapshot({
      robots: [makeRobot({ robotId: 3, team: 'red' }), activeAttacker],
    });

    const cap = evaluateFortressBanner(activeSnap, 103, 0.1);
    expect(cap).not.toBeNull();
    expect(cap!.mode).toBe('capture');
    expect(cap!.maximum).toBe(10);
    expect(cap!.value).toBeCloseTo(4.6, 4);
    expect(cap!.text).toBe('堡垒占领中 4.6s / 10s');
    expect(cap!.barColor).toBe(CAPTURE_BANNER_COLORS.blue);

    // Red attacker capturing enemy fortress ALSO uses Theme Blue (#1FA4F5, NEVER Red!)
    const redFortAttacker = makeRobot({
      robotId: 3,
      team: 'red',
      captureSeconds: 3.2,
      captureHoldSeconds: 3.0,
      buffs: [
        {
          kind: RefereeBuffKind.Vulnerability,
          value: 1.0,
          remainingSeconds: 2.0,
          totalSeconds: 2.0,
          sourceCode: RefereeBuffSource.Fortress,
          isSustainedActive: true,
        },
      ],
    });
    const redFortCap = evaluateFortressBanner(
      makeSnapshot({ robots: [redFortAttacker, makeRobot({ robotId: 103, team: 'blue' })] }),
      3,
      0,
    );
    expect(redFortCap?.mode).toBe('capture');
    expect(redFortCap?.barColor).toBe('#1FA4F5');
    expect(redFortCap?.accentColor).toBe('#1FA4F5');
    expect(redFortCap?.barColor).not.toBe('#FF4655');

    // Another player does NOT see attacker's fortress progress; Spectator DOES
    expect(evaluateFortressBanner(activeSnap, 3, 0)).toBeNull();
    expect(evaluateFortressBanner(activeSnap, null, 0)?.mode).toBe('capture');

    // Robot leaves before 10s -> sustained buff clears, captureHoldSeconds counts down 3 -> 0s in AMBER
    const holdingAttacker = makeRobot({
      robotId: 103,
      team: 'blue',
      captureSeconds: 4.6,
      captureHoldSeconds: 2.4,
      buffs: [
        {
          kind: RefereeBuffKind.Vulnerability,
          value: 1.0,
          remainingSeconds: 1.4,
          totalSeconds: 2.0,
          sourceCode: RefereeBuffSource.Fortress,
          isSustainedActive: false,
        },
      ],
    });
    const holdSnap = makeSnapshot({
      robots: [makeRobot({ robotId: 3, team: 'red' }), holdingAttacker],
    });

    const hold = evaluateFortressBanner(holdSnap, 103, 0.4);
    expect(hold).not.toBeNull();
    expect(hold!.mode).toBe('hold');
    expect(hold!.maximum).toBe(3);
    expect(hold!.value).toBeCloseTo(2.0, 4);
    expect(hold!.text).toBe('堡垒进度保留 4.6s / 10s · 2.0s 后清空');
    expect(hold!.accentColor).toBe('#F4A261');
    expect(hold!.barColor).toBe('#FFD376');

    // Once hold reaches 0, banner clears
    expect(evaluateFortressBanner(holdSnap, 103, 2.5)).toBeNull();

    // Render SSR and verify amber hold styling & copy
    const html = renderToStaticMarkup(
      React.createElement(UnderGoldCaptureBanners, {
        snapshot: holdSnap,
        focusRobotId: 103,
        hudScale: 0.75,
        elapsedSecondsOverride: 0.4,
      }),
    );
    expect(html).toContain('data-fortress-banner="true"');
    expect(html).toContain('data-banner-mode="hold"');
    expect(html).toContain('#F4A261');
    expect(html).toContain('#FFD376');
    expect(html).toContain('堡垒进度保留 4.6s / 10s · 2.0s 后清空');
    expect(html).toContain(`top:${Math.round(188 * 0.75)}px`);
  });
});

describe('UnderGoldCaptureBanners — 3V3 ControlZoneStrip 3-Card Row', () => {
  it('renders 红方高地 / 中央控制区 / 蓝方高地 in canonical order with rising/falling X.X/5 bars and contested amber border', () => {
    const zones: MatchControlZoneSnapshot[] = [
      {
        id: 0, // Red High Ground: red capturing (2.5 -> +0.5 = 3.0)
        owner: 'none',
        redActive: true,
        blueActive: false,
        redCaptureProgressSeconds: 2.5,
        blueCaptureProgressSeconds: 0,
      },
      {
        id: 1, // Blue High Ground: owned by blue, vacated -> decaying (4.0 -> -0.5 = 3.5)
        owner: 'blue',
        redActive: false,
        blueActive: false,
        redCaptureProgressSeconds: 0,
        blueCaptureProgressSeconds: 4.0,
      },
      {
        id: 2, // Center Control Zone: contested -> frozen at 1.8 with #FFD376 border
        owner: 'none',
        redActive: true,
        blueActive: true,
        redCaptureProgressSeconds: 1.8,
        blueCaptureProgressSeconds: 0,
      },
    ];

    const snap3v3 = makeSnapshot({
      arenaId: 'rmul2027_3v3',
      controlZones: zones,
    });

    const cards = evaluateControlZoneCards(snap3v3, 0.5);
    expect(cards.map((c) => [c.id, c.title])).toEqual([
      [0, '红方高地'],
      [2, '中央控制区'],
      [1, '蓝方高地'],
    ]);

    // Red High Ground rising: 2.5 + 0.5 = 3.0/5 in vivid official RoboMaster Red (#FF4655)
    expect(cards[0].progressSeconds).toBeCloseTo(3.0, 4);
    expect(cards[0].timeText).toBe('3.0/5');
    expect(cards[0].statusText).toBe('红方占领中');
    expect(cards[0].color).toBe('#FF4655');
    expect(cards[0].borderColor).toBe('#FF4655');

    // Center Control Zone contested: frozen at 1.8/5 with #FFD376 border
    expect(cards[1].contested).toBe(true);
    expect(cards[1].progressSeconds).toBeCloseTo(1.8, 4);
    expect(cards[1].timeText).toBe('1.8/5');
    expect(cards[1].statusText).toBe('争夺中');
    expect(cards[1].borderColor).toBe('#FFD376');
    expect(cards[1].animate).toBe(false);

    // Blue High Ground vacated: decaying 4.0 - 0.5 = 3.5/5 in vivid official RoboMaster Blue (#1FA4F5)
    expect(cards[2].owner).toBe('blue');
    expect(cards[2].progressSeconds).toBeCloseTo(3.5, 4);
    expect(cards[2].timeText).toBe('3.5/5');
    expect(cards[2].statusText).toBe('蓝方已占领');
    expect(cards[2].color).toBe('#1FA4F5');

    const html = renderToStaticMarkup(
      React.createElement(UnderGoldCaptureBanners, {
        snapshot: snap3v3,
        hudScale: 1,
        elapsedSecondsOverride: 0.5,
      }),
    );
    expect(html).toContain('data-under-gold-control-zones');
    expect(html).toContain('红方高地');
    expect(html).toContain('中央控制区');
    expect(html).toContain('蓝方高地');
    expect(html).toContain('3.0/5');
    expect(html).toContain('1.8/5');
    expect(html).toContain('3.5/5');
    expect(html).toContain('data-zone-contested="true"');
    expect(html).toContain('data-border-color="#FFD376"');
    expect(html).toContain('#FF4655');
    expect(html).toContain('#1FA4F5');
    expect(html).not.toContain('#FF8993');
    expect(html).not.toContain('#79CDFF');

    // Standalone ControlZoneStrip uses the same vivid official RoboMaster Red & Blue palette
    expect(CONTROL_ZONE_COLORS.red).toBe('#FF4655');
    expect(CONTROL_ZONE_COLORS.blue).toBe('#1FA4F5');
    const stripHtml = renderToStaticMarkup(
      React.createElement(ControlZoneStrip, {
        zones: derive3v3ControlZones(snap3v3),
        width: 522,
      }),
    );
    expect(stripHtml).toContain('data-control-zone-strip');
    expect(stripHtml).toContain('data-zone-color="#FF4655"');
    expect(stripHtml).toContain('data-zone-color="#1FA4F5"');
    expect(stripHtml).toContain('#E63946');
    expect(stripHtml).toContain('#28B2FF');
    expect(stripHtml).not.toContain('#FF8993');
    expect(stripHtml).not.toContain('#79CDFF');
  });
});

describe('Live RefereeEngine2027 Snapshot Telemetry Integration', () => {
  it('populates territories[].redActive/blueActive, robots[].captureSeconds/captureHoldSeconds, and controlZones[] end-to-end', () => {
    // --- A. 7V7 Outpost capture -> retreat -> contested -> temporaryOwner recovery + Enemy Fortress 10s/3s ---
    const ref7v7 = new RefereeEngine2027('rmuc2027_7v7');
    ref7v7.skipToStage(MATCH_STAGE.InProgress);
    ref7v7.advance(185); // >= 180s unlocks enemy fortress capture in live match

    const redOutpostPos = { x: 2.8, y: 3.8, z: 0 }; // Red Outpost point (RFID bit 8)
    const redFortressPos = { x: 7.3, y: 0.0, z: 0 }; // Red Fortress (RFID bit 4)
    const offZonePos = { x: 0, y: 0, z: 0 };

    // Blue 103 occupies Red Outpost for 2.5s
    ref7v7.updateField(new Map([[103, redOutpostPos]]));
    ref7v7.advance(2.5);
    let snap = ref7v7.getSnapshot();
    let redOutpost = snap.territories.find(
      (t) => t.team === 'red' && t.kind === RefereeTerritoryKind.Outpost,
    )!;
    expect(redOutpost.blueActive).toBe(true);
    expect(redOutpost.redActive).toBe(false);
    expect(redOutpost.captureProgressSeconds).toBeCloseTo(2.5, 2);
    expect(evaluateTerritoryBanner(snap, 103)?.mode).toBe('capture');
    expect(evaluateTerritoryBanner(snap, 103)?.value).toBeCloseTo(2.5, 2);

    // Blue 103 leaves -> retreats by 1.0s (2.5 -> 1.5s)
    ref7v7.updateField(new Map([[103, offZonePos]]));
    ref7v7.advance(1.0);
    snap = ref7v7.getSnapshot();
    redOutpost = snap.territories.find(
      (t) => t.team === 'red' && t.kind === RefereeTerritoryKind.Outpost,
    )!;
    expect(redOutpost.blueActive).toBe(false);
    expect(redOutpost.redActive).toBe(false);
    expect(redOutpost.captureProgressSeconds).toBeCloseTo(1.5, 2);
    expect(evaluateTerritoryBanner(snap, 103)?.mode).toBe('retreat');

    // Both Red 3 and Blue 103 stand on Red Outpost -> contested (progress frozen at 1.5s)
    ref7v7.updateField(
      new Map([
        [3, redOutpostPos],
        [103, redOutpostPos],
      ]),
    );
    ref7v7.advance(1.0);
    snap = ref7v7.getSnapshot();
    redOutpost = snap.territories.find(
      (t) => t.team === 'red' && t.kind === RefereeTerritoryKind.Outpost,
    )!;
    expect(redOutpost.redActive).toBe(true);
    expect(redOutpost.blueActive).toBe(true);
    expect(redOutpost.captureProgressSeconds).toBeCloseTo(1.5, 2);
    expect(evaluateTerritoryBanner(snap, 103)?.mode).toBe('contested');

    // Blue 103 finishes capturing Red Outpost (remaining 3.5s -> temporaryOwner = 'blue')
    ref7v7.updateField(new Map([[103, redOutpostPos]]));
    ref7v7.advance(3.6);
    snap = ref7v7.getSnapshot();
    redOutpost = snap.territories.find(
      (t) => t.team === 'red' && t.kind === RefereeTerritoryKind.Outpost,
    )!;
    expect(redOutpost.temporaryOwner).toBe('blue');

    // Blue 103 moves to Red Fortress (enemy fortress is now unlocked because Red Outpost is temp-controlled by Blue)
    ref7v7.updateField(new Map([[103, redFortressPos]]));
    ref7v7.advance(2.0);
    snap = ref7v7.getSnapshot();
    // Outpost is simultaneously recovering while Blue is away (2.0s elapsed -> 3.0s remaining)
    const recovery = evaluateTerritoryBanner(snap, 103);
    expect(recovery?.mode).toBe('recovery');
    expect(recovery?.value).toBeCloseTo(3.0, 2);

    // Fortress capture progress is populated on Blue 103
    let b103 = snap.robots.find((r) => r.robotId === 103)!;
    expect(b103.captureSeconds).toBeCloseTo(2.0, 2);
    expect(b103.captureHoldSeconds).toBeCloseTo(3.0, 2);
    const fortActive = evaluateFortressBanner(snap, 103);
    expect(fortActive?.mode).toBe('capture');
    expect(fortActive?.value).toBeCloseTo(2.0, 2);

    // Blue 103 leaves Red Fortress -> switches to 3s amber retention countdown
    ref7v7.updateField(new Map([[103, offZonePos]]));
    ref7v7.advance(1.2);
    snap = ref7v7.getSnapshot();
    b103 = snap.robots.find((r) => r.robotId === 103)!;
    expect(b103.captureSeconds).toBeCloseTo(2.0, 2);
    expect(b103.captureHoldSeconds).toBeCloseTo(1.8, 2);
    const fortHold = evaluateFortressBanner(snap, 103);
    expect(fortHold?.mode).toBe('hold');
    expect(fortHold?.value).toBeCloseTo(1.8, 2);
    expect(fortHold?.barColor).toBe('#FFD376');

    // Wait out remaining hold (> 1.8s) -> clears cleanly
    ref7v7.advance(2.0);
    snap = ref7v7.getSnapshot();
    b103 = snap.robots.find((r) => r.robotId === 103)!;
    expect(b103.captureSeconds).toBe(0);
    expect(b103.captureHoldSeconds).toBe(0);
    expect(evaluateFortressBanner(snap, 103)).toBeNull();

    // --- B. 3V3 Control Zones snapshot telemetry ---
    const ref3v3 = new RefereeEngine2027('rmul2027_3v3');
    ref3v3.skipToStage(MATCH_STAGE.InProgress);
    ref3v3.setControlZoneOccupancy(0, true, false); // Red High Ground
    ref3v3.setControlZoneOccupancy(2, true, true); // Center Contested
    ref3v3.advance(2.5);

    let snap3 = ref3v3.getSnapshot();
    expect(snap3.controlZones).toHaveLength(3);
    const z0 = snap3.controlZones!.find((z) => z.id === 0)!;
    const z2 = snap3.controlZones!.find((z) => z.id === 2)!;
    expect(z0.redActive).toBe(true);
    expect(z0.blueActive).toBe(false);
    expect(z0.redCaptureProgressSeconds).toBeCloseTo(2.5, 2);
    expect(z2.redActive).toBe(true);
    expect(z2.blueActive).toBe(true);

    // Vacate zone 0 -> smoothly decays (2.5 -> 1.5s)
    ref3v3.setControlZoneOccupancy(0, false, false);
    ref3v3.advance(1.0);
    snap3 = ref3v3.getSnapshot();
    expect(snap3.controlZones!.find((z) => z.id === 0)!.redCaptureProgressSeconds).toBeCloseTo(
      1.5,
      2,
    );

    const cards3 = evaluateControlZoneCards(snap3);
    expect(cards3[0].progressSeconds).toBeCloseTo(1.5, 2);
    expect(cards3[1].contested).toBe(true);
    expect(cards3[1].borderColor).toBe('#FFD376');

    // Shared derive3v3ControlZones helper also consumes live snapshot.controlZones
    const derived = derive3v3ControlZones(snap3);
    expect(derived[0].progressSec).toBeCloseTo(1.5, 2);
    expect(derived[1].contested).toBe(true);
  });
});
