import type { CameraMode } from './IRenderBackend';
import type { ArenaId, ControlSource, TeamSide, VenueId } from './ISimulationSession';
import type { LobbyRules } from './NetworkTypes';
import type { MatchStartingFormations } from './StartingFormation';

export type AppScreen = 'menu' | 'solo-setup' | 'lobby' | 'room' | 'arena';

export type PersistedScreen = 'menu' | 'solo' | 'lobby' | 'room' | 'arena';

export interface PersistedSessionState {
  schemaVersion: 2;
  appVersion: string;
  buildVersion?: string;
  manifestHash: string;
  savedAtMs: number;
  screen: PersistedScreen;
  arenaId: ArenaId;
  venueId: VenueId;
  selectedProfileId: string;
  slotVehicles?: Record<string, string>;
  selectedTeam: TeamSide;
  selectedRobotId: number;
  controlSource: ControlSource;
  cameraMode: CameraMode;
  lastRobotId?: number;
  roomId?: string;
  roomCode?: string;
  roomName?: string;
  roomPlayerId?: string;
  hasPassword?: boolean;
  wasRoomOwner?: boolean;
  wasSoloOwner?: boolean;
  rules?: LobbyRules;
  allowJoin?: boolean;
  publicVisible?: boolean;
  startingFormations?: MatchStartingFormations;
  authorityEpoch?: number;
  metaRevision?: number;
  arenaEpoch?: number;
  hadCompletedInitialLoad: boolean;
}

/**
 * Lightweight build/manifest stamp persisted in `localStorage` strictly for
 * cross-visit version update detection (never stores active screen or match state).
 */
export interface PersistedBuildStamp {
  schemaVersion: 1;
  buildVersion: string;
  appVersion: string;
  manifestHash: string;
  savedAtMs: number;
}

export type SessionNavigationType = 'navigate' | 'reload' | 'back_forward' | 'prerender' | 'unknown';

export interface LoadPersistedSessionOptions {
  /** Override detected browser Navigation Timing type for deterministic tests. */
  navigationType?: SessionNavigationType;
  /** Optional strict reload-only lookup for callers that explicitly need this behavior. */
  requireReloadNavigation?: boolean;
}

/** Alias kept for clarity across session persistence & contract consumers. */
export type PersistedSessionSnapshot = PersistedSessionState;

export type BootRestoreDecision =
  | {
      mode: 'instant-restore';
      skipSplash: true;
      targetState: PersistedSessionState;
      manifestHash: string;
    }
  | {
      mode: 'full-reload-updated';
      skipSplash: false;
      reason: 'app-or-assets-updated';
      fallbackScreen: 'menu';
      previousVersion: string;
      nextVersion: string;
      manifestHash: string;
      /** True when the update runs silently on Main Menu (suppresses update badge and toast). */
      silent?: boolean;
    }
  | {
      mode: 'cold-boot';
      skipSplash: boolean;
      reason: 'no-prior-state' | 'initial-load-incomplete' | 'expired' | 'cache-missing';
      fallbackScreen: 'menu';
      manifestHash: string;
    };

export interface EvaluateBootRestoreOptions {
  nowMs?: number;
  /** Maximum age before persisted state expires back to cold boot (default 24h; pass Infinity to disable) */
  maxAgeMs?: number;
  /** Optional explicit flag from cache check; `false` forces cold boot + splash */
  cachedBundlesReady?: boolean;
  /** Optional cached `path -> sha256` lookup to verify required bundles against `remoteManifest` */
  cachedFileHashes?: Record<string, string> | ReadonlyMap<string, string>;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SessionStorageAdapter {
  local?: StorageLike | null;
  session?: StorageLike | null;
}
