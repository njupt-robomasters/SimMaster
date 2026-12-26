import {
  DEFAULT_BLUE_3V3_FORMATION,
  DEFAULT_RED_3V3_FORMATION,
  createDefaultMatchFormations,
  formations3v3Equal,
  normalizeTeam3v3Formation,
  normalizeTeamFormation,
  type ArenaId,
  type MatchStartingFormations,
  type Team3v3StartingFormation,
  type VenueId,
} from '@/contracts';
import {
  arenaIdToFormat,
  arenaIdToWireMapId,
  isValidArenaId,
  isValidVenueId,
  type WireArenaMapId,
} from './ArenaMapCodec';

export interface RoomAuthorityFence {
  authorityEpoch: number;
  metaRevision: number;
  arenaEpoch: number;
}

export interface AuthoritativeRoomState extends RoomAuthorityFence {
  arenaId: ArenaId;
  venueId: VenueId;
  format: string;
  startingFormations: MatchStartingFormations;
}

export type MatchTickFenceDecision = 'accept' | 'drop-stale' | 'need-resync';

export function cloneStartingFormations(
  formations: MatchStartingFormations,
): MatchStartingFormations {
  return {
    red: { ...formations.red },
    blue: { ...formations.blue },
    ...(formations.red3v3 ? { red3v3: { ...formations.red3v3 } } : {}),
    ...(formations.blue3v3 ? { blue3v3: { ...formations.blue3v3 } } : {}),
  };
}

export function sanitizeStartingFormations(
  raw: unknown,
  fallback: MatchStartingFormations = createDefaultMatchFormations(),
): MatchStartingFormations {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return cloneStartingFormations(fallback);
  }
  const obj = raw as { red?: unknown; blue?: unknown; red3v3?: unknown; blue3v3?: unknown };
  const red3v3 =
    obj.red3v3 && typeof obj.red3v3 === 'object' && !Array.isArray(obj.red3v3)
      ? normalizeTeam3v3Formation('red', obj.red3v3 as Partial<Team3v3StartingFormation>)
      : undefined;
  const blue3v3 =
    obj.blue3v3 && typeof obj.blue3v3 === 'object' && !Array.isArray(obj.blue3v3)
      ? normalizeTeam3v3Formation('blue', obj.blue3v3 as Partial<Team3v3StartingFormation>)
      : undefined;
  return {
    red: normalizeTeamFormation(
      'red',
      obj.red && typeof obj.red === 'object' && !Array.isArray(obj.red)
        ? (obj.red as Partial<MatchStartingFormations['red']>)
        : fallback.red,
    ),
    blue: normalizeTeamFormation(
      'blue',
      obj.blue && typeof obj.blue === 'object' && !Array.isArray(obj.blue)
        ? (obj.blue as Partial<MatchStartingFormations['blue']>)
        : fallback.blue,
    ),
    ...(red3v3 && !formations3v3Equal(red3v3, DEFAULT_RED_3V3_FORMATION) ? { red3v3 } : {}),
    ...(blue3v3 && !formations3v3Equal(blue3v3, DEFAULT_BLUE_3V3_FORMATION) ? { blue3v3 } : {}),
  };
}

/**
 * Compares two `(authorityEpoch, metaRevision)` tuples.
 * Returns `-1` if `incoming < current` (stale), `1` if `incoming > current`, `0` if equal.
 */
export function compareAuthorityRevision(
  incoming: { authorityEpoch?: number; metaRevision?: number },
  current: { authorityEpoch: number; metaRevision: number },
): -1 | 0 | 1 {
  const incEpoch =
    typeof incoming.authorityEpoch === 'number' && Number.isFinite(incoming.authorityEpoch) && incoming.authorityEpoch > 0
      ? Math.floor(incoming.authorityEpoch)
      : 0;
  const curEpoch = Math.max(0, Math.floor(current.authorityEpoch));
  if (incEpoch > 0 && curEpoch > 0 && incEpoch !== curEpoch) {
    return incEpoch > curEpoch ? 1 : -1;
  }

  const incRev =
    typeof incoming.metaRevision === 'number' && Number.isFinite(incoming.metaRevision) && incoming.metaRevision > 0
      ? Math.floor(incoming.metaRevision)
      : 0;
  const curRev = Math.max(0, Math.floor(current.metaRevision));
  if (incRev > 0 && curRev > 0 && incRev !== curRev) {
    return incRev > curRev ? 1 : -1;
  }
  return 0;
}

/**
 * Single canonical room-truth store fenced strictly by `(authorityEpoch, metaRevision, arenaEpoch)`.
 * Guarantees monotonic map/rule/formation progression with zero ping-pong and zero stale revert.
 */
export class AuthoritativeRoomStore {
  private authorityEpoch = 0;
  private metaRevision = 0;
  private arenaEpoch = 0;
  private hasAuthoritativeArena = false;
  private arenaId: ArenaId = 'rmul2027_3v3';
  private venueId: VenueId = 'default_studio';
  private format = '3V3';
  private startingFormations: MatchStartingFormations = createDefaultMatchFormations();

  reset(): void {
    this.authorityEpoch = 0;
    this.metaRevision = 0;
    this.arenaEpoch = 0;
    this.hasAuthoritativeArena = false;
    this.arenaId = 'rmul2027_3v3';
    this.venueId = 'default_studio';
    this.format = '3V3';
    this.startingFormations = createDefaultMatchFormations();
  }

  getFence(): RoomAuthorityFence {
    return {
      authorityEpoch: this.authorityEpoch,
      metaRevision: this.metaRevision,
      arenaEpoch: this.arenaEpoch,
    };
  }

  getState(): AuthoritativeRoomState {
    return {
      authorityEpoch: this.authorityEpoch,
      metaRevision: this.metaRevision,
      arenaEpoch: this.arenaEpoch,
      arenaId: this.arenaId,
      venueId: this.venueId,
      format: this.format,
      startingFormations: cloneStartingFormations(this.startingFormations),
    };
  }

  getWireMapId(): WireArenaMapId {
    return arenaIdToWireMapId(this.arenaId);
  }

  initAsHost(params: {
    arenaId: ArenaId;
    venueId: VenueId;
    format?: string;
    authorityEpoch?: number;
    metaRevision?: number;
    arenaEpoch?: number;
    startingFormations?: MatchStartingFormations;
  }): RoomAuthorityFence {
    this.authorityEpoch = Math.max(1, Math.floor(params.authorityEpoch ?? 1));
    this.metaRevision = Math.max(1, Math.floor(params.metaRevision ?? 1));
    this.arenaEpoch = Math.max(0, Math.floor(params.arenaEpoch ?? 0));
    this.hasAuthoritativeArena = true;
    this.arenaId = params.arenaId;
    this.venueId = params.venueId;
    this.format = params.format ?? arenaIdToFormat(params.arenaId);
    this.startingFormations = params.startingFormations
      ? sanitizeStartingFormations(params.startingFormations)
      : createDefaultMatchFormations();
    return this.getFence();
  }

  initAsMember(params: {
    arenaId?: ArenaId;
    venueId?: VenueId;
    format?: string;
    authorityEpoch?: number;
  }): RoomAuthorityFence {
    this.authorityEpoch = Math.max(0, Math.floor(params.authorityEpoch ?? 0));
    this.metaRevision = 0;
    this.arenaEpoch = 0;
    this.hasAuthoritativeArena = false;
    if (params.arenaId && isValidArenaId(params.arenaId)) {
      this.arenaId = params.arenaId;
      this.format = params.format ?? arenaIdToFormat(params.arenaId);
    }
    if (params.venueId && isValidVenueId(params.venueId)) {
      this.venueId = params.venueId;
    }
    this.startingFormations = createDefaultMatchFormations();
    return this.getFence();
  }

  syncAuthorityEpoch(epoch: number): void {
    if (Number.isSafeInteger(epoch) && epoch > this.authorityEpoch) {
      this.authorityEpoch = epoch;
    }
  }

  /**
   * Resets the `metaRevision` fence baseline when a follower switches to a different
   * acting host (e.g. equal-epoch split-brain step-down), because `metaRevision` is only
   * monotonic within a single `(authorityEpoch, actingHostPeerId)` timeline.
   */
  rebaseForHostSwitch(authorityEpoch?: number): void {
    if (
      typeof authorityEpoch === 'number' &&
      Number.isSafeInteger(authorityEpoch) &&
      authorityEpoch > this.authorityEpoch
    ) {
      this.authorityEpoch = authorityEpoch;
    }
    this.metaRevision = 0;
  }

  syncArenaEpoch(epoch: number): number {
    if (Number.isSafeInteger(epoch) && epoch > this.arenaEpoch) {
      this.arenaEpoch = epoch;
    }
    return this.arenaEpoch;
  }

  bumpArenaEpoch(minEpoch?: number): number {
    const next = Math.max(
      this.arenaEpoch + 1,
      typeof minEpoch === 'number' && Number.isSafeInteger(minEpoch) ? minEpoch : 0,
    );
    this.arenaEpoch = next;
    return this.arenaEpoch;
  }

  /**
   * Authoritative Host mutation commit: atomically bumps `metaRevision` and monotonically bumps
   * `arenaEpoch` (`resetSequence`) whenever `arenaId` changes or `bumpArenaEpoch` is requested.
   */
  commitHostMutation(params: {
    authorityEpoch?: number;
    arenaId?: ArenaId;
    venueId?: VenueId;
    startingFormations?: MatchStartingFormations;
    bumpArenaEpoch?: boolean;
  }): { fence: RoomAuthorityFence; arenaChanged: boolean } {
    if (typeof params.authorityEpoch === 'number' && Number.isSafeInteger(params.authorityEpoch)) {
      this.authorityEpoch = Math.max(this.authorityEpoch, params.authorityEpoch);
    }
    const prevArenaId = this.arenaId;
    if (params.arenaId && isValidArenaId(params.arenaId)) {
      this.arenaId = params.arenaId;
      this.format = arenaIdToFormat(params.arenaId);
    }
    if (params.venueId && isValidVenueId(params.venueId)) {
      this.venueId = params.venueId;
    }
    if (params.startingFormations) {
      this.startingFormations = sanitizeStartingFormations(
        params.startingFormations,
        this.startingFormations,
      );
    }

    const arenaChanged = this.arenaId !== prevArenaId;
    this.metaRevision += 1;
    if (arenaChanged || params.bumpArenaEpoch) {
      this.arenaEpoch += 1;
    }
    return { fence: this.getFence(), arenaChanged };
  }

  /**
   * Strict revision fence for inbound `RoomMeta`.
   * Rejects any `RoomMeta` whose `(authorityEpoch, metaRevision)` is older than local truth.
   */
  shouldAcceptRoomMeta(metaRevision?: number, authorityEpoch?: number): boolean {
    const cmp = compareAuthorityRevision(
      { authorityEpoch, metaRevision },
      { authorityEpoch: this.authorityEpoch, metaRevision: this.metaRevision },
    );
    return cmp >= 0;
  }

  /**
   * Strict revision fence for inbound `host_checkpoint` (`SMM1`).
   * An older `host_checkpoint` can NEVER overwrite a newer `RoomMeta` or newer `arenaEpoch`.
   */
  shouldAcceptCheckpoint(params: {
    authorityEpoch: number;
    metaRevision?: number;
    arenaEpoch?: number;
  }): boolean {
    if (!Number.isSafeInteger(params.authorityEpoch) || params.authorityEpoch < 1) {
      return false;
    }
    if (this.authorityEpoch > 0 && params.authorityEpoch < this.authorityEpoch) {
      return false;
    }
    if (this.authorityEpoch > 0 && params.authorityEpoch === this.authorityEpoch) {
      const cpMetaRev =
        typeof params.metaRevision === 'number' && Number.isFinite(params.metaRevision) && params.metaRevision > 0
          ? Math.floor(params.metaRevision)
          : 0;
      if (cpMetaRev > 0 && this.metaRevision > 0 && cpMetaRev < this.metaRevision) {
        return false;
      }
      const cpArenaEpoch =
        typeof params.arenaEpoch === 'number' && Number.isFinite(params.arenaEpoch) && params.arenaEpoch >= 0
          ? Math.floor(params.arenaEpoch)
          : -1;
      if (cpArenaEpoch >= 0 && this.arenaEpoch > 0 && cpArenaEpoch < this.arenaEpoch) {
        return false;
      }
    }
    return true;
  }

  commitInboundState(params: {
    authorityEpoch?: number;
    metaRevision?: number;
    arenaEpoch?: number;
    arenaId?: ArenaId;
    venueId?: VenueId;
    format?: string;
    startingFormations?: MatchStartingFormations;
  }): { arenaChanged: boolean; authorityEpochAdvanced: boolean; fence: RoomAuthorityFence } {
    const prevArenaId = this.arenaId;
    const prevAuthorityEpoch = this.authorityEpoch;
    const hadAuthoritativeArena = this.hasAuthoritativeArena;
    let authorityEpochAdvanced = false;
    if (typeof params.authorityEpoch === 'number' && Number.isSafeInteger(params.authorityEpoch) && params.authorityEpoch > 0) {
      if (prevAuthorityEpoch > 0 && params.authorityEpoch > prevAuthorityEpoch) {
        authorityEpochAdvanced = true;
      }
      this.authorityEpoch = Math.max(this.authorityEpoch, params.authorityEpoch);
    }
    if (typeof params.metaRevision === 'number' && Number.isSafeInteger(params.metaRevision) && params.metaRevision > 0) {
      // When switching onto a strictly higher authorityEpoch (e.g., healed split-brain),
      // rebase metaRevision to the winning epoch's revision so lower-epoch mutations can never lock out the new authority.
      this.metaRevision = authorityEpochAdvanced
        ? params.metaRevision
        : Math.max(this.metaRevision, params.metaRevision);
    }
    if (params.arenaId && isValidArenaId(params.arenaId)) {
      this.arenaId = params.arenaId;
      this.format = params.format ?? arenaIdToFormat(params.arenaId);
      this.hasAuthoritativeArena = true;
    } else if (params.format) {
      this.format = params.format;
    }
    if (params.venueId && isValidVenueId(params.venueId)) {
      this.venueId = params.venueId;
    }
    if (params.startingFormations) {
      this.startingFormations = sanitizeStartingFormations(
        params.startingFormations,
        this.startingFormations,
      );
    }

    const arenaChanged = this.arenaId !== prevArenaId;
    if (typeof params.arenaEpoch === 'number' && Number.isSafeInteger(params.arenaEpoch) && params.arenaEpoch >= 0) {
      this.arenaEpoch = authorityEpochAdvanced
        ? params.arenaEpoch
        : Math.max(this.arenaEpoch, params.arenaEpoch);
    } else if (hadAuthoritativeArena && arenaChanged) {
      this.arenaEpoch += 1;
    }
    return { arenaChanged, authorityEpochAdvanced, fence: this.getFence() };
  }

  /**
   * Evaluates an inbound `MatchTick` against `(metaRevision, arenaEpoch)`.
   */
  evaluateInboundMatchTick(
    tickMetaRevision?: number,
    tickResetSequence?: number,
  ): MatchTickFenceDecision {
    if (
      typeof tickResetSequence === 'number' &&
      Number.isSafeInteger(tickResetSequence) &&
      this.arenaEpoch > 0 &&
      tickResetSequence < this.arenaEpoch
    ) {
      return 'drop-stale';
    }
    if (
      typeof tickMetaRevision === 'number' &&
      Number.isSafeInteger(tickMetaRevision) &&
      tickMetaRevision > 0 &&
      this.metaRevision > 0
    ) {
      if (tickMetaRevision < this.metaRevision) return 'drop-stale';
      if (tickMetaRevision > this.metaRevision) return 'need-resync';
    }
    return 'accept';
  }

  isMatchingWireMapId(wireMapId: number | undefined | null): boolean {
    const resolved = wireMapId === undefined || wireMapId === null ? 0 : wireMapId;
    return resolved === arenaIdToWireMapId(this.arenaId);
  }
}
