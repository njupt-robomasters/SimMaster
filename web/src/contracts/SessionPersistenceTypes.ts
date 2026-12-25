import type { CameraMode } from './IRenderBackend';
import type { ArenaId, ControlSource, TeamSide, VenueId } from './ISimulationSession';

export type AppScreen = 'menu' | 'solo-setup' | 'lobby' | 'room' | 'arena';

export type PersistedScreen = 'menu' | 'solo' | 'lobby' | 'room' | 'arena';

export interface PersistedSessionState {
  schemaVersion: 2;
  appVersion: string;
  manifestHash: string;
  savedAtMs: number;
  screen: PersistedScreen;
  arenaId: ArenaId;
  venueId: VenueId;
  selectedProfileId: string;
  selectedTeam: TeamSide;
  selectedRobotId: number;
  controlSource: ControlSource;
  cameraMode: CameraMode;
  roomCode?: string;
  roomName?: string;
  wasRoomOwner?: boolean;
  hadCompletedInitialLoad: boolean;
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
    }
  | {
      mode: 'cold-boot';
      skipSplash: false;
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
