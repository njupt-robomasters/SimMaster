import { isRobotSeatAvailableInArena } from '@/net/sync/ArenaMapCodec';
import type { ArenaId, ControlSource, TeamSide, VenueId } from '@/contracts';
import {
  DEFAULT_MCU_RUNTIME,
  supportsRobotMcu,
  type ArenaCatalogEntry,
  type RobotCatalogEntry,
  type VenueCatalogEntry,
} from './types';
import type { AppStoreData, CreateActions } from './appState';

export interface SelectionActions {
  setArenaCatalog: (arenas: ArenaCatalogEntry[]) => void;
  setVenueCatalog: (venues: VenueCatalogEntry[]) => void;
  setRobotCatalog: (robots: RobotCatalogEntry[]) => void;
  registerCustomRobot: (robot: RobotCatalogEntry) => void;
  setArenaId: (arenaId: ArenaId) => void;
  setVenueId: (venueId: VenueId) => void;
  setSelectedProfileId: (profileId: string) => void;
  setSelectedTeam: (team: TeamSide) => void;
  setPlayerSelection: (selection: PlayerSelection) => void;
  setSelectedRobotId: (robotId: number) => void;
  setControlSource: (source: ControlSource) => void;
}

function pickDefaultSeat(arenas: ArenaCatalogEntry[], arenaId: ArenaId, team: TeamSide): number {
  if (team === 'spectator') return 0;
  const arena = arenas.find((a) => a.id === arenaId) ?? arenas[0];
  if (!arena) return team === 'red' ? 3 : 103;
  const seats = team === 'red' ? arena.redSeatIds : arena.blueSeatIds;
  return seats.find((id) => isRobotSeatAvailableInArena(arenaId, id)) ?? (team === 'red' ? 3 : 103);
}

interface PlayerSelection {
  team: TeamSide;
  robotId: number;
  profileId?: string;
  controlSource?: ControlSource;
  arenaId?: ArenaId;
  venueId?: VenueId;
}

/** HIL subscribes synchronously. Publish one complete selection, including changes of team and profile. */
export function playerSelectionPatch(s: AppStoreData, input: PlayerSelection): Partial<AppStoreData> {
  // A resize alone must not interrupt a live hardware session. New phone seats use touch.
  const selection: PlayerSelection = s.handheld ? { ...input, controlSource: 'direct' } : input;
  const { team, robotId, profileId = s.selectedProfileId, arenaId = s.arenaId, venueId = s.venueId } = selection;
  const requested = selection.controlSource === 'mcu' && !s.capabilities.availableMcuBackends.length
    ? s.controlSource : selection.controlSource ?? s.controlSource;
  const controlSource = requested === 'mcu' &&
    !supportsRobotMcu(s.robotCatalog.find(robot => robot.profileId === profileId)) ? 'direct' : requested;
  const patch: Partial<AppStoreData> = {
    arenaId, venueId, controlSource, selectedTeam: team, selectedRobotId: robotId, selectedProfileId: profileId,
  };
  const spectator = team === 'spectator' || robotId <= 0;
  if (spectator && (s.openOverlays.oscilloscope || s.openOverlays.positionIndicators || s.openOverlays.vt13)) {
    patch.openOverlays = { ...s.openOverlays, oscilloscope: false, positionIndicators: false, vt13: false };
  }
  const seatChanged = robotId !== s.selectedRobotId || team !== s.selectedTeam ||
    arenaId !== s.arenaId || profileId !== s.selectedProfileId;
  const resetMcu = controlSource !== s.controlSource ||
    (controlSource === 'mcu' && s.screen === 'arena' && seatChanged) ||
    (selection.controlSource === 'direct' && s.mcuRuntime.phase !== 'idle');
  if (resetMcu) {
    const starting = controlSource === 'mcu' && !spectator;
    patch.oscilloscopeSamples = [];
    patch.oscilloscopeRevision = s.oscilloscopeRevision + 1;
    patch.mcuRuntime = { ...DEFAULT_MCU_RUNTIME, phase: starting ? 'starting' : 'idle' };
    patch.perfStats = {
      ...s.perfStats,
      localRobotTimeScale: starting ? 0 : 1,
      isLocalSlowdownActive: false,
      ...(controlSource === 'direct' && { engineBackend: 'mujoco-wasm' as const }),
    };
    patch.mcuBoards = starting && profileId === s.selectedProfileId
      ? s.mcuBoards.map(board => ({ ...board, running: false, simSpeedRatio: 0 })) : [];
    if (!starting && s.openOverlays.vt13) {
      patch.openOverlays = { ...(patch.openOverlays ?? s.openOverlays), vt13: false };
    }
  }
  return patch;
}

function catalogPatch(s: AppStoreData, robotCatalog: RobotCatalogEntry[]): Partial<AppStoreData> {
  const selected = robotCatalog.find(robot => robot.profileId === s.selectedProfileId);
  if (s.controlSource !== 'mcu' || supportsRobotMcu(selected)) return { robotCatalog };
  return {
    robotCatalog,
    ...playerSelectionPatch(s, { team: s.selectedTeam, robotId: s.selectedRobotId, controlSource: 'direct' }),
  };
}

export const createSelectionActions: CreateActions<SelectionActions> = (set) => ({
  setArenaCatalog: (arenaCatalog) => set({ arenaCatalog }),
  setVenueCatalog: (venueCatalog) => set({ venueCatalog }),
  setRobotCatalog: (robotCatalog) => set(s => catalogPatch(s, robotCatalog)),

  registerCustomRobot: (robot) =>
    set((s) => {
      const idx = s.robotCatalog.findIndex((r) => r.profileId === robot.profileId);
      const next = [...s.robotCatalog];
      if (idx >= 0) {
        next[idx] = { ...robot, isCustomImported: true };
      } else {
        next.push({ ...robot, isCustomImported: true });
      }
      return catalogPatch(s, next);
    }),

  setArenaId: (arenaId) =>
    set((s) => {
      const arena = s.arenaCatalog.find((a) => a.id === arenaId);
      const validSeats = s.selectedTeam === 'red' ? arena?.redSeatIds : arena?.blueSeatIds;
      const keepSeat = s.selectedTeam === 'spectator' || (validSeats?.includes(s.selectedRobotId)
        && isRobotSeatAvailableInArena(arenaId, s.selectedRobotId, s.lobbyRules));
      const robotId = keepSeat ? s.selectedRobotId : pickDefaultSeat(s.arenaCatalog, arenaId, s.selectedTeam);
      return playerSelectionPatch(s, { arenaId, team: s.selectedTeam, robotId });
    }),

  setVenueId: (venueId) => set({ venueId }),

  setPlayerSelection: (selection) => set((s) => playerSelectionPatch(s, selection)),

  setSelectedProfileId: (profileId) => set((s) =>
    playerSelectionPatch(s, { profileId, team: s.selectedTeam, robotId: s.selectedRobotId })),

  setSelectedTeam: (team) => set((s) =>
    playerSelectionPatch(s, { team, robotId: pickDefaultSeat(s.arenaCatalog, s.arenaId, team) })),

  setSelectedRobotId: (robotId) => set((s) => playerSelectionPatch(s, { team: s.selectedTeam, robotId })),

  setControlSource: (controlSource) => set((s) =>
    playerSelectionPatch(s, { controlSource, team: s.selectedTeam, robotId: s.selectedRobotId })),
});
