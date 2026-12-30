import { MatchStage, type MatchRobotSnapshot, type MatchSnapshot, type TeamSide } from '@/contracts';
import type { ArmorHitEvent0x0206, ProjectileInstance } from '@/sim/combat/BallisticsEngine';
import { audioManager, type AudioManager, type SfxTrackId } from './AudioManager';

export const BASE_ALARM_COOLDOWN_MS = 30_000;
const FIRE_SFX_MIN_INTERVAL_MS = 30;
const HIT_SFX_MIN_INTERVAL_MS = 45;
const RUNE_STAGE_ACTIVATING = 1;
const RUNE_STAGE_ACTIVE = 2;

type GameplayAudio = Pick<AudioManager, 'playSfx'> & Partial<Pick<AudioManager, 'preloadSfx'>>;

export interface GameplaySfxContext {
  localRobotId: number;
  viewerTeam: TeamSide;
  openBaseBitmask?: number;
}

export interface GameplaySfxControllerOptions {
  audio?: GameplayAudio;
  now?: () => number;
}

function isRobotParticipated(robot: MatchRobotSnapshot): boolean {
  return Boolean(robot.hasParticipated || robot.isOnline || !robot.isAlive || robot.isRedCardEjected);
}

/**
 * Headless event-to-SFX dispatcher mapping authoritative simulation events
 * (local firing, local incoming armor hits, power rune activation, base alarm/unfold/destroyed,
 * local level-up, robot deaths, killstreaks, first blood, ace, and dart events) to official
 * RoboMaster audio clips. UI clicks, modal actions, and minimap pings emit ZERO SFX.
 */
export class GameplaySfxController {
  private readonly audio: GameplayAudio;
  private readonly now: () => number;

  private prevSnapshot: MatchSnapshot | null = null;
  private lastOpenBaseBitmask = 0;
  private lastSeenEventSeq = 0;
  private firstBloodClaimed = false;
  private readonly killStreakByRobot = new Map<number, number>();
  private readonly lastBaseAlarmMs: Record<'red' | 'blue', number> = {
    red: -Infinity,
    blue: -Infinity,
  };
  private readonly lastFireSfxMs: Record<'17mm' | '42mm', number> = {
    '17mm': -Infinity,
    '42mm': -Infinity,
  };
  private lastHitSfxMs = -Infinity;

  constructor(options: GameplaySfxControllerOptions = {}) {
    this.audio = options.audio ?? audioManager;
    this.now = options.now ?? (() => Date.now());
  }

  resetMatchState(): void {
    this.firstBloodClaimed = false;
    this.killStreakByRobot.clear();
    this.lastBaseAlarmMs.red = -Infinity;
    this.lastBaseAlarmMs.blue = -Infinity;
    this.lastOpenBaseBitmask = 0;
    this.lastSeenEventSeq = 0;
  }

  dispose(): void {
    this.prevSnapshot = null;
    this.resetMatchState();
  }

  private play(sfxId: SfxTrackId): void {
    void this.audio.playSfx(sfxId);
  }

  handleShotFired(
    shot: Pick<ProjectileInstance, 'shooterId' | 'ammoType'>,
    localRobotId: number,
  ): void {
    if (localRobotId <= 0 || shot.shooterId !== localRobotId) return;
    const caliber = shot.ammoType === '42mm' ? '42mm' : '17mm';
    const t = this.now();
    if (t - this.lastFireSfxMs[caliber] < FIRE_SFX_MIN_INTERVAL_MS) return;
    this.lastFireSfxMs[caliber] = t;
    this.play(caliber === '42mm' ? 'fire_42mm' : 'fire_17mm');
  }

  handleArmorHit(
    hit: Pick<ArmorHitEvent0x0206, 'shooterId' | 'targetId' | 'surfaceKind' | 'ammoType'>,
    localRobotId: number,
  ): void {
    if (localRobotId <= 0) return;
    if (hit.targetId !== localRobotId || hit.surfaceKind !== 'robot-armor') return;
    const t = this.now();
    if (t - this.lastHitSfxMs < HIT_SFX_MIN_INTERVAL_MS) return;
    this.lastHitSfxMs = t;
    this.play(hit.ammoType === '42mm' ? 'hit_42mm' : 'hit_17mm');
  }

  handleDartHit(): void {
    this.play('dart_hit');
  }

  handleMatchSnapshot(snapshot: MatchSnapshot, ctx: GameplaySfxContext): void {
    const prev = this.prevSnapshot;
    const openMask = ctx.openBaseBitmask;

    // The first lit group precedes the activation cue. Never start audio on a state snapshot.
    if (
      (prev?.rune?.redStage !== RUNE_STAGE_ACTIVATING && snapshot.rune?.redStage === RUNE_STAGE_ACTIVATING) ||
      (prev?.rune?.blueStage !== RUNE_STAGE_ACTIVATING && snapshot.rune?.blueStage === RUNE_STAGE_ACTIVATING)
    ) {
      void this.audio.preloadSfx?.('rune_activate');
    }

    if (!prev) {
      this.prevSnapshot = snapshot;
      if (openMask !== undefined) this.lastOpenBaseBitmask = openMask;
      this.seedSeenEvents(snapshot);
      return;
    }

    const matchReset =
      snapshot.resetSequence !== prev.resetSequence ||
      snapshot.arenaId !== prev.arenaId ||
      (prev.stage !== MatchStage.InProgress &&
        prev.stage !== MatchStage.Paused &&
        snapshot.stage === MatchStage.InProgress) ||
      (prev.stage !== MatchStage.NotStarted && snapshot.stage === MatchStage.NotStarted);

    if (matchReset) {
      this.resetMatchState();
      this.prevSnapshot = snapshot;
      if (openMask !== undefined) this.lastOpenBaseBitmask = openMask;
      this.seedSeenEvents(snapshot);
      return;
    }

    // 1. Power Rune activated (`RuneStage.Active === 2`)
    const redRuneActivated =
      prev.rune?.redStage !== RUNE_STAGE_ACTIVE && snapshot.rune?.redStage === RUNE_STAGE_ACTIVE;
    const blueRuneActivated =
      prev.rune?.blueStage !== RUNE_STAGE_ACTIVE && snapshot.rune?.blueStage === RUNE_STAGE_ACTIVE;
    if (redRuneActivated || blueRuneActivated) {
      this.play('rune_activate');
    }

    // 2. Base armor unfold (openBaseBitmask transition or `fortress_captured` event)
    let playedBaseUnfold = false;
    if (openMask !== undefined) {
      if ((openMask & ~this.lastOpenBaseBitmask) !== 0) {
        this.play('base_unfold');
        playedBaseUnfold = true;
      }
      this.lastOpenBaseBitmask = openMask;
    }

    // 3. Recent referee events (base unfold fallback + dart hits)
    if (Array.isArray(snapshot.recentEvents)) {
      for (const evt of snapshot.recentEvents) {
        if (evt.seq <= this.lastSeenEventSeq) continue;
        this.lastSeenEventSeq = evt.seq;
        if (evt.code === 'fortress_captured' && !playedBaseUnfold) {
          this.play('base_unfold');
          playedBaseUnfold = true;
        } else if (evt.code === 'dart_hit') {
          this.play('dart_hit');
        }
      }
    }

    // 4. Base under attack (official 30s cooldown) & Base destroyed
    this.checkBaseAudio('red', prev.redBaseHp, snapshot.redBaseHp, ctx.viewerTeam);
    this.checkBaseAudio('blue', prev.blueBaseHp, snapshot.blueBaseHp, ctx.viewerTeam);

    // 5. Dart station missile launch window opened
    const redDartOpened =
      prev.redDartWindowSeconds == null && snapshot.redDartWindowSeconds != null;
    const blueDartOpened =
      prev.blueDartWindowSeconds == null && snapshot.blueDartWindowSeconds != null;
    if (redDartOpened || blueDartOpened) {
      this.play('missile');
    }

    // 6. Local robot level-up
    const prevById = new Map<number, MatchRobotSnapshot>();
    for (const r of prev.robots) prevById.set(r.robotId, r);

    if (ctx.localRobotId > 0) {
      const prevLocal = prevById.get(ctx.localRobotId);
      const nextLocal = snapshot.robots.find((r) => r.robotId === ctx.localRobotId);
      if (prevLocal && nextLocal && nextLocal.level > prevLocal.level) {
        this.play('level_up');
      }
    }

    // 7. Robot deaths / ejections & match kill announcements
    const newlyDead: MatchRobotSnapshot[] = [];
    let maxNewKillerStreak = 0;

    for (const nextRobot of snapshot.robots) {
      const prevRobot = prevById.get(nextRobot.robotId);
      if (!prevRobot) continue;

      if (nextRobot.kills > prevRobot.kills) {
        const delta = nextRobot.kills - prevRobot.kills;
        const streak = (this.killStreakByRobot.get(nextRobot.robotId) ?? 0) + delta;
        this.killStreakByRobot.set(nextRobot.robotId, streak);
        if (streak > maxNewKillerStreak) {
          maxNewKillerStreak = streak;
        }
      }

      const becameDead = prevRobot.isAlive && !nextRobot.isAlive;
      const becameEjected = !prevRobot.isRedCardEjected && nextRobot.isRedCardEjected;
      if (becameDead || becameEjected) {
        this.killStreakByRobot.delete(nextRobot.robotId);
        if (prevRobot.isOnline || nextRobot.isOnline || becameEjected) {
          newlyDead.push(nextRobot);
        }
      }
    }

    if (newlyDead.length > 0) {
      this.play('robot_death');

      if (snapshot.stage === MatchStage.InProgress) {
        const announcement = this.resolveKillAnnouncement(
          snapshot,
          newlyDead,
          maxNewKillerStreak,
          ctx,
        );
        if (announcement) {
          this.play(announcement);
        }
      }
    }

    this.prevSnapshot = snapshot;
  }

  private seedSeenEvents(snapshot: MatchSnapshot): void {
    if (!Array.isArray(snapshot.recentEvents)) return;
    for (const evt of snapshot.recentEvents) {
      if (evt.seq > this.lastSeenEventSeq) {
        this.lastSeenEventSeq = evt.seq;
      }
    }
  }

  private checkBaseAudio(
    side: 'red' | 'blue',
    prevHp: number,
    nextHp: number,
    viewerTeam: TeamSide,
  ): void {
    if (prevHp > 0 && nextHp === 0) {
      this.play('base_destroyed');
      return;
    }
    if (nextHp < prevHp && nextHp > 0) {
      if (viewerTeam !== 'spectator' && viewerTeam !== side) return;
      const t = this.now();
      if (t - this.lastBaseAlarmMs[side] >= BASE_ALARM_COOLDOWN_MS) {
        this.lastBaseAlarmMs[side] = t;
        this.play('base_alarm');
      }
    }
  }

  private resolveKillAnnouncement(
    snapshot: MatchSnapshot,
    newlyDead: readonly MatchRobotSnapshot[],
    maxNewKillerStreak: number,
    ctx: GameplaySfxContext,
  ): SfxTrackId | null {
    // Priority 1: Ace (entire team wiped with >= 2 participated robots)
    const checkedTeams = new Set<'red' | 'blue'>();
    for (const victim of newlyDead) {
      if (checkedTeams.has(victim.team)) continue;
      checkedTeams.add(victim.team);
      const teamMembers = snapshot.robots.filter(
        (r) => r.team === victim.team && isRobotParticipated(r),
      );
      if (teamMembers.length >= 2 && teamMembers.every((r) => !r.isAlive)) {
        return 'ace';
      }
    }

    // Priority 2: First Blood
    if (!this.firstBloodClaimed) {
      this.firstBloodClaimed = true;
      return 'firstblood';
    }

    // Priority 3: Multi-kill streak (double / triple / quadra / penta)
    if (maxNewKillerStreak >= 5) return 'pentakill';
    if (maxNewKillerStreak === 4) return 'quadrakill';
    if (maxNewKillerStreak === 3) return 'triplekill';
    if (maxNewKillerStreak === 2) return 'doublekill';

    // Priority 4: Team-relative kill callout
    const primaryVictim =
      newlyDead.find((v) => v.robotId === ctx.localRobotId) ?? newlyDead[0];
    if (!primaryVictim) return null;
    if (ctx.localRobotId > 0 && primaryVictim.robotId === ctx.localRobotId) {
      return 'self_killed';
    }
    if (ctx.viewerTeam !== 'spectator') {
      return primaryVictim.team === ctx.viewerTeam ? 'ally_killed' : 'enemy_killed';
    }
    return null;
  }
}
