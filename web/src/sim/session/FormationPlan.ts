import {
  assign3v3FormationSlotWithSwap, assignFormationSlotWithSwap,
  createDefaultMatchFormations, createDefaultTeamFormation,
  DEFAULT_BLUE_3V3_FORMATION, DEFAULT_RED_3V3_FORMATION, FORMATION_3V3_SLOT_KEYS, FORMATION_SLOT_KEYS,
  formations3v3Equal, normalizeTeam3v3Formation, normalizeTeamFormation, resolveTeam3v3Formation,
  type ArenaId, type Formation3v3SlotKey, type FormationSlotKey, type FormationTeam,
  type MatchStartingFormations, type Team3v3StartingFormation, type TeamStartingFormation,
} from '@/contracts';
import { resolveSessionSpawnPose } from '../sessionFrameAssembler';

function with3v3(formations: MatchStartingFormations, team: FormationTeam, next: Team3v3StartingFormation) {
  const updated = { ...formations };
  const key = team === 'red' ? 'red3v3' : 'blue3v3';
  const preset = team === 'red' ? DEFAULT_RED_3V3_FORMATION : DEFAULT_BLUE_3V3_FORMATION;
  if (formations3v3Equal(next, preset)) delete updated[key];
  else updated[key] = next;
  return updated;
}

/** Slot edits are swaps. Bulk imports are normalized without swapping unedited slots. */
export class FormationPlan {
  private current = createDefaultMatchFormations();
  private readonly listeners = new Set<(snapshot: MatchStartingFormations) => void>();

  constructor(private readonly reposition: (previous: MatchStartingFormations) => void) {}

  subscribe(listener: (snapshot: MatchStartingFormations) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  spawn(arenaId: ArenaId, robotId: number) {
    return resolveSessionSpawnPose(arenaId, robotId, this.current);
  }

  team(side: FormationTeam): TeamStartingFormation {
    return { ...this.current[side] };
  }

  team3v3(side: FormationTeam): Team3v3StartingFormation {
    return resolveTeam3v3Formation(this.current, side);
  }

  snapshot(): MatchStartingFormations {
    const { red3v3, blue3v3 } = this.current;
    return {
      red: this.team('red'), blue: this.team('blue'),
      ...(red3v3 ? { red3v3: { ...red3v3 } } : {}),
      ...(blue3v3 ? { blue3v3: { ...blue3v3 } } : {}),
    };
  }

  private commit(next: MatchStartingFormations): void {
    const previous = this.current;
    this.current = next;
    this.reposition(previous);
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  replace(formations: MatchStartingFormations): MatchStartingFormations {
    let next: MatchStartingFormations = {
      red: normalizeTeamFormation('red', formations.red),
      blue: normalizeTeamFormation('blue', formations.blue),
    };
    if (formations.red3v3) next = with3v3(next, 'red', normalizeTeam3v3Formation('red', formations.red3v3));
    if (formations.blue3v3) next = with3v3(next, 'blue', normalizeTeam3v3Formation('blue', formations.blue3v3));
    this.commit(next);
    return this.snapshot();
  }

  update(team: FormationTeam, patch: Partial<TeamStartingFormation>): TeamStartingFormation {
    const current = this.current[team];
    const changes = FORMATION_SLOT_KEYS.filter(slot => patch[slot] !== undefined && patch[slot] !== current[slot]);
    if (changes.length === 1) return this.assign(team, changes[0], patch[changes[0]]!);
    return this.commitTeam(team, normalizeTeamFormation(team, { ...current, ...patch }));
  }

  update3v3(team: FormationTeam, patch: Partial<Team3v3StartingFormation>): Team3v3StartingFormation {
    const current = this.team3v3(team);
    const changes = FORMATION_3V3_SLOT_KEYS.filter(slot => patch[slot] !== undefined && patch[slot] !== current[slot]);
    const next = changes.length === 1
      ? assign3v3FormationSlotWithSwap(current, changes[0], patch[changes[0]]!)
      : normalizeTeam3v3Formation(team, { ...current, ...patch });
    return this.commitTeam3v3(team, next);
  }

  assign(team: FormationTeam, slot: FormationSlotKey, robotId: number): TeamStartingFormation {
    return this.commitTeam(team, assignFormationSlotWithSwap(this.current[team], slot, robotId));
  }

  assign3v3(team: FormationTeam, slot: Formation3v3SlotKey, robotId: number): Team3v3StartingFormation {
    return this.commitTeam3v3(team, assign3v3FormationSlotWithSwap(this.team3v3(team), slot, robotId));
  }

  private commitTeam(team: FormationTeam, next: TeamStartingFormation): TeamStartingFormation {
    this.commit({ ...this.current, [team]: next });
    return { ...next };
  }

  private commitTeam3v3(team: FormationTeam, next: Team3v3StartingFormation): Team3v3StartingFormation {
    this.commit(with3v3(this.current, team, next));
    return { ...next };
  }

  reset(team?: FormationTeam, arenaId?: ArenaId): MatchStartingFormations {
    const next = { ...this.current };
    for (const side of ['red', 'blue'] as const) {
      if (team && team !== side) continue;
      if (arenaId !== 'rmul2027_3v3') next[side] = createDefaultTeamFormation(side);
      if (arenaId !== 'rmuc2027_7v7' && arenaId !== 'lab_flat') {
        delete next[side === 'red' ? 'red3v3' : 'blue3v3'];
      }
    }
    this.commit(next);
    return this.snapshot();
  }
}
