import { describe, expect, it } from 'vitest';
import { VENUE_IDS, type AssetManifest } from '@/contracts';
import { isValidVenueId } from '@/net/sync/ArenaMapCodec';
import {
  BUILD_STAMP_STORAGE_KEY,
  clearBuildStamp,
  clearPersistedSession,
  computeManifestHash,
  DEFAULT_SESSION_MAX_AGE_MS,
  evaluateBootRestore,
  fromPersistedScreen,
  getRequiredBundleIdsForSession,
  isReloadNavigation,
  loadBuildStamp,
  loadFreshPersistedSession,
  loadPersistedSession,
  parsePersistedSession,
  saveBuildStamp,
  savePersistedSession,
  RESUME_STORAGE_KEY,
  SESSION_STORAGE_KEY,
  toPersistedScreen,
  type PersistedSessionState,
  type StorageLike,
} from '../SessionPersistence';

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
}

function makeManifest(overrides: Partial<AssetManifest> = {}): AssetManifest {
  return {
    schemaVersion: 1,
    appVersion: '0.1.0',
    generatedAtIso: '2026-12-25T18:00:00.000Z',
    maxSingleFileBytes: 15_000_000,
    totalBytes: 42_000_000,
    bundles: {
      core: {
        id: 'core',
        labelKey: 'assetBundle.core',
        stage: 0,
        kind: 'core',
        totalBytes: 1_000_000,
        fileCount: 2,
        dependencies: [],
      },
      shared_arena_textures: {
        id: 'shared_arena_textures',
        labelKey: 'assetBundle.sharedArenaTextures',
        stage: 1,
        kind: 'arena',
        totalBytes: 1_500_000,
        fileCount: 1,
        dependencies: ['core'],
      },
      arena_rmuc2027_7v7: {
        id: 'arena_rmuc2027_7v7',
        labelKey: 'arena.rmuc2027_7v7.label',
        stage: 1,
        kind: 'arena',
        totalBytes: 28_000_000,
        fileCount: 1,
        dependencies: ['core', 'shared_arena_textures'],
      },
      venue_shenzhen_bay_sports_center_gymnasium: {
        id: 'venue_shenzhen_bay_sports_center_gymnasium',
        labelKey: 'venue.shenzhen_bay_sports_center_gymnasium.label',
        stage: 1,
        kind: 'venue',
        totalBytes: 3_000_000,
        fileCount: 1,
        dependencies: ['core'],
      },
      robot_wheel_leg: {
        id: 'robot_wheel_leg',
        labelKey: 'robotPackage.WheelLeggedInfantry',
        stage: 1,
        kind: 'robot',
        totalBytes: 8_500_000,
        fileCount: 1,
        dependencies: ['core'],
      },
    },
    files: [
      {
        path: 'i18n/zh-CN.json',
        sizeBytes: 50_000,
        sha256: 'aaaa1111',
        contentType: 'application/json',
        bundleId: 'core',
        stage: 0,
      },
      {
        path: 'robots/shared/armor-matrix.png',
        sizeBytes: 12_000,
        sha256: 'bbbb2222',
        contentType: 'image/png',
        bundleId: 'core',
        stage: 0,
      },
      {
        path: 'arenas/shared/floor.webp',
        sizeBytes: 1_500_000,
        sha256: 'cccc3333',
        contentType: 'image/webp',
        bundleId: 'shared_arena_textures',
        stage: 1,
      },
      {
        path: 'arenas/rmuc2027_7v7/field.glb',
        sizeBytes: 12_000_000,
        sha256: 'dddd4444',
        contentType: 'model/gltf-binary',
        bundleId: 'arena_rmuc2027_7v7',
        stage: 1,
      },
      {
        path: 'environments/shenzhen_bay_sports_center_gymnasium/stadium.glb',
        sizeBytes: 3_000_000,
        sha256: 'eeee5555',
        contentType: 'model/gltf-binary',
        bundleId: 'venue_shenzhen_bay_sports_center_gymnasium',
        stage: 1,
      },
      {
        path: 'robots/wheel_leg/model/robot.glb',
        sizeBytes: 8_500_000,
        sha256: 'ffff6666',
        contentType: 'model/gltf-binary',
        bundleId: 'robot_wheel_leg',
        stage: 1,
      },
    ],
    ...overrides,
  };
}

function makePersistedState(
  manifest: AssetManifest,
  overrides: Partial<PersistedSessionState> = {},
): PersistedSessionState {
  return {
    schemaVersion: 2,
    appVersion: manifest.appVersion,
    manifestHash: computeManifestHash(manifest),
    savedAtMs: 1_700_000_000_000,
    screen: 'arena',
    arenaId: 'rmuc2027_7v7',
    venueId: 'shenzhen_bay_sports_center_gymnasium',
    selectedProfileId: 'wheel_leg',
    selectedTeam: 'red',
    selectedRobotId: 3,
    controlSource: 'direct',
    cameraMode: 2,
    roomCode: '482916',
    pwdHash: '',
    hadCompletedInitialLoad: true,
    ...overrides,
  };
}

describe('SessionPersistence & Zero-Splash Boot Restore', () => {
  it.each(['default_studio', 'classic_studio', 'basic_studio'])(
    'migrates %s before resolving cached bundles and only saves the current id', alias => {
      const expected = VENUE_IDS[0];
      expect(isValidVenueId(alias)).toBe(false);
      const session = createMemoryStorage();
      const original = makePersistedState(makeManifest());
      session.setItem(SESSION_STORAGE_KEY, JSON.stringify({ ...original, venueId: alias }));
      const restored = loadPersistedSession({ session }, { navigationType: 'reload' })!;
      expect(restored.venueId).toBe(expected);
      expect(savePersistedSession(restored, { session })).toBe(true);
      expect(JSON.parse(session.getItem(SESSION_STORAGE_KEY)!).venueId).toBe(expected);
    },
  );

  it.each(VENUE_IDS)('restores %s from the same tab and checks its menu and arena assets', venueId => {
    const manifest = makeManifest();
    const id = 'venue_' + venueId;
    manifest.bundles[id] = { ...manifest.bundles.venue_shenzhen_bay_sports_center_gymnasium, id };
    const session = createMemoryStorage();
    const state = makePersistedState(manifest, { venueId });
    expect(isValidVenueId(venueId)).toBe(true);
    expect(savePersistedSession(state, { session })).toBe(true);
    expect(loadPersistedSession({ session }, { navigationType: 'reload' })?.venueId).toBe(venueId);
    for (const screen of ['menu', 'arena'] as const) {
      const bundles = getRequiredBundleIdsForSession(manifest, { ...state, screen });
      expect(bundles.filter(bundle => bundle.startsWith('venue_'))).toEqual([id]);
    }
    expect(parsePersistedSession(JSON.stringify({ ...state, venueId: 'unknown' }))).toBeNull();
  });

  it('accepts only a six-digit room code and a valid JOIN digest, without restoring local authority', () => {
    const state = makePersistedState(makeManifest(), { pwdHash: 'a'.repeat(64) });
    expect(parsePersistedSession(JSON.stringify({
      ...state, slotVehicles: { 3: 'tunnel_sentry' }, password: 'plaintext', epoch: 4, isAdmin: true,
    }))).toEqual(state);
    for (const patch of [{ roomCode: '12345' }, { roomCode: '1234ab' }, { pwdHash: undefined },
      { pwdHash: 'password' }, { pwdHash: 'g'.repeat(64) }]) {
      expect(parsePersistedSession(JSON.stringify({ ...state, ...patch }))).toBeNull();
    }
  });

  it('restores solo vehicles per seat and defers room vehicles to the host', () => {
    const saved = makePersistedState(makeManifest(), { slotVehicles: { 3: 'tunnel_sentry', 7: 'wheel_leg' } });
    expect(parsePersistedSession(JSON.stringify(saved))?.slotVehicles).toBeUndefined();
    const solo = parsePersistedSession(JSON.stringify({ ...saved, roomCode: undefined }));
    expect(solo?.selectedProfileId).toBe('tunnel_sentry');
    expect(solo?.slotVehicles).toEqual(saved.slotVehicles);
  });

  it('Case 1: returns instant-restore with skipSplash=true when appVersion, manifestHash, and cache match', () => {
    const manifest = makeManifest();
    const persisted = makePersistedState(manifest);
    const cachedFileHashes: Record<string, string> = {};
    for (const file of manifest.files) {
      cachedFileHashes[file.path] = file.sha256;
    }

    const decision = evaluateBootRestore(persisted, manifest, {
      nowMs: persisted.savedAtMs + 60_000,
      cachedFileHashes,
    });

    expect(decision.mode).toBe('instant-restore');
    expect(decision.skipSplash).toBe(true);
    if (decision.mode === 'instant-restore') {
      expect(decision.targetState.screen).toBe('arena');
      expect(decision.targetState.arenaId).toBe('rmuc2027_7v7');
      expect(decision.targetState.selectedRobotId).toBe(3);
      expect(decision.targetState.cameraMode).toBe(2);
      expect(decision.targetState.roomCode).toBe('482916');
    }
  });

  it('Case 2a: returns full-reload-updated with skipSplash=false when appVersion changes', () => {
    const oldManifest = makeManifest({ appVersion: '0.1.0' });
    const newManifest = makeManifest({ appVersion: '0.14.0' });
    const persisted = makePersistedState(oldManifest);

    const decision = evaluateBootRestore(persisted, newManifest, {
      nowMs: persisted.savedAtMs + 5_000,
    });

    expect(decision.mode).toBe('full-reload-updated');
    expect(decision.skipSplash).toBe(false);
    if (decision.mode === 'full-reload-updated') {
      expect(decision.reason).toBe('app-or-assets-updated');
      expect(decision.fallbackScreen).toBe('menu');
      expect(decision.previousVersion).toBe('0.1.0');
      expect(decision.nextVersion).toBe('0.14.0');
    }
  });

  it('Case 2b: returns full-reload-updated when cloud asset SHA-256 hash changes even with same appVersion', () => {
    const oldManifest = makeManifest();
    const updatedManifest = makeManifest({
      files: oldManifest.files.map((f) =>
        f.path === 'arenas/rmuc2027_7v7/field.glb'
          ? { ...f, sha256: '9999deadbeef' }
          : f,
      ),
    });
    const persisted = makePersistedState(oldManifest);

    expect(computeManifestHash(oldManifest)).not.toBe(computeManifestHash(updatedManifest));

    const decision = evaluateBootRestore(persisted, updatedManifest, {
      nowMs: persisted.savedAtMs + 10_000,
    });

    expect(decision.mode).toBe('full-reload-updated');
    expect(decision.skipSplash).toBe(false);
    if (decision.mode === 'full-reload-updated') {
      expect(decision.reason).toBe('app-or-assets-updated');
      expect(decision.fallbackScreen).toBe('menu');
    }
  });

  it('includes catalog changes in the boot fingerprint even when all file digests match', () => {
    const initial = makeManifest({
      arenas: [{ id: 'rmuc2027_7v7', labelKey: 'arena.rmuc2027_7v7.label', enabled: true, assetPath: 'arenas/rmuc2027_7v7/field.glb' }],
      venues: [{ id: 'shenzhen_bay_sports_center_gymnasium', labelKey: 'venue.shenzhen_bay_sports_center_gymnasium.label', assetPath: 'environments/shenzhen_bay_sports_center_gymnasium/stadium.glb' }],
    });
    const before = computeManifestHash(initial);
    expect(computeManifestHash({ ...initial, generatedAtIso: 'later' })).toBe(before);
    expect(computeManifestHash({ ...initial, arenas: [] })).not.toBe(before);
    expect(computeManifestHash({ ...initial, venues: [] })).not.toBe(before);
  });

  it('Case 2c: detects per-file cached SHA-256 mismatch and triggers full-reload-updated', () => {
    const manifest = makeManifest();
    const persisted = makePersistedState(manifest);
    const cachedFileHashes = new Map<string, string>(
      manifest.files.map((f) => [f.path, f.sha256]),
    );
    cachedFileHashes.set('robots/wheel_leg/model/robot.glb', 'stale_old_sha');

    const decision = evaluateBootRestore(persisted, manifest, {
      nowMs: persisted.savedAtMs + 1_000,
      cachedFileHashes,
    });

    expect(decision.mode).toBe('full-reload-updated');
    expect(decision.skipSplash).toBe(false);
  });

  it('Case 3: returns cold-boot with skipSplash=false on first visit or incomplete initial load', () => {
    const manifest = makeManifest();

    const cold = evaluateBootRestore(null, manifest);
    expect(cold.mode).toBe('cold-boot');
    expect(cold.skipSplash).toBe(false);
    if (cold.mode === 'cold-boot') {
      expect(cold.reason).toBe('no-prior-state');
    }

    const incomplete = evaluateBootRestore(
      makePersistedState(manifest, { hadCompletedInitialLoad: false }),
      manifest,
    );
    expect(incomplete.mode).toBe('cold-boot');
    expect(incomplete.skipSplash).toBe(false);
    if (incomplete.mode === 'cold-boot') {
      expect(incomplete.reason).toBe('initial-load-incomplete');
    }
  });

  it('triggers cold-boot when required cached bundles are missing', () => {
    const manifest = makeManifest();
    const persisted = makePersistedState(manifest, { screen: 'arena' });

    const required = getRequiredBundleIdsForSession(manifest, persisted);
    expect(required).toContain('core');
    expect(required).toContain('arena_rmuc2027_7v7');
    expect(required).toContain('robot_wheel_leg');

    const missingCacheDecision = evaluateBootRestore(persisted, manifest, {
      nowMs: persisted.savedAtMs + 10_000,
      cachedFileHashes: {
        'i18n/zh-CN.json': 'aaaa1111',
      },
    });
    expect(missingCacheDecision.mode).toBe('cold-boot');
    expect(missingCacheDecision.skipSplash).toBe(false);
    if (missingCacheDecision.mode === 'cold-boot') {
      expect(missingCacheDecision.reason).toBe('cache-missing');
    }

    const explicitFlagDecision = evaluateBootRestore(persisted, manifest, {
      nowMs: persisted.savedAtMs + 10_000,
      cachedBundlesReady: false,
    });
    expect(explicitFlagDecision.mode).toBe('cold-boot');
    expect(explicitFlagDecision.skipSplash).toBe(false);
  });

  it('expires stale persisted sessions older than 24h safely back to cold-boot', () => {
    const manifest = makeManifest();
    const persisted = makePersistedState(manifest, { savedAtMs: 1_700_000_000_000 });

    const stillFresh = evaluateBootRestore(persisted, manifest, {
      nowMs: persisted.savedAtMs + DEFAULT_SESSION_MAX_AGE_MS - 1000,
    });
    expect(stillFresh.mode).toBe('instant-restore');
    expect(stillFresh.skipSplash).toBe(true);

    const expired = evaluateBootRestore(persisted, manifest, {
      nowMs: persisted.savedAtMs + DEFAULT_SESSION_MAX_AGE_MS + 1000,
    });
    expect(expired.mode).toBe('cold-boot');
    expect(expired.skipSplash).toBe(false);
    if (expired.mode === 'cold-boot') {
      expect(expired.reason).toBe('expired');
    }
  });

  it.each([6, 106])('restores a legacy aerial seat %i as a spectator in the same room', (robotId) => {
    const session = createMemoryStorage();
    const local = createMemoryStorage();
    const saved = makePersistedState(makeManifest(), {
      selectedRobotId: robotId, lastRobotId: robotId, selectedTeam: robotId === 6 ? 'red' : 'blue',
      controlSource: 'mcu',
    });
    session.setItem(SESSION_STORAGE_KEY, JSON.stringify(saved));
    const restored = loadPersistedSession({ local, session }, { navigationType: 'reload' });
    expect(restored).toMatchObject({
      selectedRobotId: 0, selectedTeam: 'spectator', controlSource: 'direct', cameraMode: 3, roomCode: saved.roomCode,
    });
    expect(restored?.lastRobotId).toBeUndefined();
  });

  it('restores only explicit reloads and erases profile-scoped room state while preserving the build stamp', () => {
    const manifest = makeManifest();
    const local = createMemoryStorage();
    const session = createMemoryStorage();

    const stateMenu = makePersistedState(manifest, { screen: 'menu', cameraMode: 3 });
    const stateArena = makePersistedState(manifest, { screen: 'arena', cameraMode: 1 });

    // Pre-seed a legacy cross-tab localStorage arena session (pre-fix bug vector)
    local.setItem(SESSION_STORAGE_KEY, JSON.stringify(stateArena));
    local.setItem(RESUME_STORAGE_KEY, JSON.stringify(stateArena));

    // Fresh tab with empty sessionStorage MUST NEVER inherit stale arena from localStorage!
    expect(loadPersistedSession({ local, session })).toBeNull();
    expect(loadFreshPersistedSession({ local, session }, { nowMs: stateArena.savedAtMs + 1000 })).toBeNull();

    expect(savePersistedSession(stateMenu, { local, session })).toBe(true);
    expect(session.getItem(SESSION_STORAGE_KEY)).toBeTruthy();
    expect(local.getItem(SESSION_STORAGE_KEY)).toBeNull();

    const saved = { ...stateArena, lastRobotId: 3 };
    savePersistedSession(saved, { local, session });
    expect(local.getItem(RESUME_STORAGE_KEY)).toBeNull();
    expect(isReloadNavigation('reload')).toBe(true);
    expect(isReloadNavigation('navigate')).toBe(false);
    expect(isReloadNavigation('back_forward')).toBe(false);
    expect(loadPersistedSession({ local, session }, { navigationType: 'reload' })).toEqual(saved);
    for (const navigationType of ['navigate', 'back_forward', 'prerender', 'unknown'] as const) {
      expect(loadPersistedSession({ local, session }, { navigationType })).toBeNull();
    }
    expect(loadFreshPersistedSession({ local, session }, {
      navigationType: 'reload', nowMs: saved.savedAtMs + DEFAULT_SESSION_MAX_AGE_MS + 1,
    })).toBeNull();
    session.removeItem(SESSION_STORAGE_KEY);
    expect(loadFreshPersistedSession({ local, session }, {
      nowMs: saved.savedAtMs + 1000, navigationType: 'navigate',
    })).toBeNull();
    session.setItem(SESSION_STORAGE_KEY, '{corrupted-json!!!');
    expect(loadPersistedSession({ local, session }, { navigationType: 'reload' })).toBeNull();

    // Invalid enum / field validation checks
    expect(parsePersistedSession('')).toBeNull();
    expect(parsePersistedSession('null')).toBeNull();
    expect(
      parsePersistedSession(
        JSON.stringify({ ...stateArena, cameraMode: 99 }),
      ),
    ).toBeNull();
    expect(
      parsePersistedSession(
        JSON.stringify({ ...stateArena, arenaId: 'unknown_arena' }),
      ),
    ).toBeNull();

    // Lightweight localStorage build stamp stores ONLY build/manifest fingerprint (never screen/match state)
    expect(
      saveBuildStamp(
        {
          schemaVersion: 1,
          buildVersion: '3da95a0#build1',
          appVersion: '0.1.0',
          manifestHash: computeManifestHash(manifest),
          savedAtMs: 1_700_000_000_000,
        },
        { local, session },
      ),
    ).toBe(true);
    expect(local.getItem(BUILD_STAMP_STORAGE_KEY)).toBeTruthy();
    expect(loadBuildStamp({ local, session })?.buildVersion).toBe('3da95a0#build1');
    clearBuildStamp({ local, session });
    expect(loadBuildStamp({ local, session })).toBeNull();

    // Clear removes sessionStorage & any legacy localStorage mirror
    savePersistedSession(stateArena, { local, session });
    local.setItem(SESSION_STORAGE_KEY, JSON.stringify(stateArena));
    clearPersistedSession({ local, session });
    expect(local.getItem(SESSION_STORAGE_KEY)).toBeNull();
    expect(session.getItem(SESSION_STORAGE_KEY)).toBeNull();
    expect(local.getItem(RESUME_STORAGE_KEY)).toBeNull();
  });

  it('maps AppScreen solo-setup <-> PersistedScreen solo cleanly', () => {
    expect(toPersistedScreen('solo-setup')).toBe('solo');
    expect(fromPersistedScreen('solo')).toBe('solo-setup');
    expect(toPersistedScreen('arena')).toBe('arena');
    expect(fromPersistedScreen('arena')).toBe('arena');
  });
});
