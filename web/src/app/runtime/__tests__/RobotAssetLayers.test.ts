import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { unzipSync, zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import type { AssetManifest, RoomMemberView } from '@/contracts';
import { IdentityService } from '@/identity/IdentityService';
import { createRoomBus, MemoryStorage } from '@/net/__tests__/roomBus';
import { UnifiedMultiplayerManager } from '@/net/UnifiedMultiplayerManager';
import { loadRobotZipPackage } from '@/sim/RobotZipLoader';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { robotCatalogEntry, useAppStore } from '@/store';
import { resolveAssetObjectUrl } from '../bundleCatalogResolver';
import { buildRoomCommands } from '../commands/RoomCommands';
import { buildSessionCommands } from '../commands/SessionCommands';
import { syncRobotLocalCatalog } from '../RobotLocalCatalog';
import { createContext, paths } from './engineAssetFixture';

const state = useAppStore.getState;
const selected = () => state().robotCatalog.find(robot => robot.profileId === state().selectedProfileId)!;

function zipFromAssets(manifest: AssetManifest, id: string): Blob {
  const root = 'robots/' + id + '/';
  const files = Object.fromEntries(manifest.files.filter(file => file.path.startsWith(root)).map(file =>
    [file.path.slice(root.length), new Uint8Array(readFileSync(resolve(__dirname, '../../../../../assets', file.path)))],
  ));
  return new Blob([new Uint8Array(zipSync(files, { level: 6 }))]);
}

describe('driver-local robot packages', () => {
  it('keeps a body-only owner spectating a room that requires local MCU control', async () => {
    const { engine, assets, connect, binding } = await createContext({ local: true });
    await connect();
    const identityService = new IdentityService({ storage: new MemoryStorage() });
    await identityService.createIdentity('Driver');
    const multiplayer = new UnifiedMultiplayerManager({
      identityService, localEngineClient: engine, network: createRoomBus(), nowFn: () => 1_800_000_000_000,
    });
    const session = new WebLocalSession({ enableWasmWorker: false, allowKinematicFallback: true, autoRunLoop: false });
    try {
      const deps = { session, multiplayer, assets, startSoloSession: vi.fn(), switchArenaPreview: vi.fn() };
      const { selectSeat } = buildSessionCommands(deps);
      const { createRoom } = buildRoomCommands({ ...deps, joinRoomByCode: vi.fn() });
      const robot = selected();
      state().registerCustomRobot({ ...robot, local: undefined });
      await session.startArena('lab_flat', 'none', robot.profileId, 3);
      useAppStore.setState({ screen: 'arena', selectedTeam: 'red', selectedRobotId: 3 });
      await createRoom!({
        roomName: 'MCU', arenaId: 'lab_flat', venueId: 'none', preserveArenaSession: true,
        rules: { ...state().lobbyRules, allowDirectControl: false },
      });
      expect(multiplayer.getSnapshot().seatEligibility.canJoinCombatSeat).toBe(true);
      expect(state().selectedTeam).toBe('spectator');
      expect(multiplayer.getSnapshot().members[0].robotId).toBe(0);
      await selectSeat!(3, 0);
      expect(state().selectedTeam).toBe('spectator');
      expect(state().toastNotifications.at(-1)?.message).toBe('Direct control disabled');
      state().registerCustomRobot({ ...robot, local: { boardCount: 1 } });
      await selectSeat!(3, 0, 'mcu');
      expect(multiplayer.getSnapshot().members[0].robotId).toBe(3);
      expect(state().controlSource).toBe('mcu');
      await expect(binding.registerArchive(robot.profileId, new Blob(), new Map(), vi.fn()))
        .rejects.toThrow('Leave the driver');
      await selectSeat!(0, 1);
      expect(state().selectedTeam).toBe('spectator');
    } finally {
      session.dispose();
      await multiplayer.dispose();
    }
  });

  it('keeps a controller, remote member, spectator and direct driver on distinct asset plans', async () => {
    const { engine, connect, commits, plans, reads } = await createContext();
    await connect();
    const other = {
      robotId: 103, role: 0, isOnline: true, isVerifiedIdentity: true, profileId: 'tunnel_sentry',
    } as RoomMemberView;
    useAppStore.setState({ screen: 'arena', selectedTeam: 'red', selectedRobotId: 3, roomMembers: [other] });
    await engine.prepareAssets();
    expect(paths(commits[0])).toContain('robots/tunnel_sentry/robot.json');
    expect(paths(commits[0]).some(path => path.includes('/local/'))).toBe(false);
    expect(reads).toEqual(['manifest.json']);
    expect(selected().local).toBeUndefined();

    state().setControlSource('mcu');
    await engine.prepareAssets();
    expect(commits[1].localRobotIds).toEqual(['wheel_leg']);
    expect(paths(commits[1])).toContain('robots/wheel_leg/local/firmware/gimbal.elf');
    expect(paths(commits[1]).some(path => path.startsWith('robots/tunnel_sentry/local/'))).toBe(false);
    expect(selected().local?.firmwareControls?.vt13.fn1?.['zh-CN']).toBe('跳跃');
    expect(selected().local?.boardCount).toBe(2);

    state().setSelectedTeam('spectator');
    await engine.prepareAssets();
    expect(commits[2]).toEqual(commits[0]);
    state().setPlayerSelection({ team: 'red', robotId: 3, profileId: 'tunnel_sentry', controlSource: 'mcu' });
    await engine.prepareAssets();
    expect(commits[3].localRobotIds).toEqual(['tunnel_sentry']);
    expect(selected().local?.boardCount).toBe(1);
    expect(selected().local?.firmwareControls?.vt13.fn1?.['zh-CN']).toBe('测试');
    state().setControlSource('direct');
    await engine.prepareAssets();
    expect(commits[4].localRobotIds).toBeUndefined();
    expect(paths(commits[4]).some(path => path.includes('/local/'))).toBe(false);
    expect(reads.filter(path => path.includes('/local/'))).toEqual([
      'robots/wheel_leg/local/ecu.json', 'robots/tunnel_sentry/local/ecu.json',
    ]);
    expect(plans).toEqual(commits);
  });

  it('only reads selected metadata in a bundled installation and drops a removed ECU on refresh', async () => {
    const { engine, assets, connect, http, reads } = await createContext({ local: true });
    await connect();
    useAppStore.setState({ screen: 'arena', selectedTeam: 'red', selectedRobotId: 3, controlSource: 'mcu' });
    await engine.prepareAssets();
    expect(http).not.toHaveBeenCalled();
    expect(reads.filter(path => path.includes('/local/'))).toEqual(['robots/wheel_leg/local/ecu.json']);
    expect(selected().local?.boardCount).toBe(2);
    const next = structuredClone(assets.getManifest()!);
    next.files.find(file => file.path === 'robots/wheel_leg/robot.json')!.sha256 = 'a'.repeat(64);
    syncRobotLocalCatalog(next);
    expect(selected().local).toBeUndefined();
    expect(state().controlSource).toBe('mcu');
    next.files = next.files.filter(file => !file.path.includes('/local/'));
    syncRobotLocalCatalog(next);
    state().setControlSource('mcu');
    expect(state().controlSource).toBe('direct');
    expect(selected().local).toBeUndefined();
  });

  it('aborts an obsolete metadata read before direct control publishes a fresh view', async () => {
    const { engine, assets, connect, plans, commits } = await createContext();
    await connect();
    useAppStore.setState({ screen: 'arena', selectedTeam: 'red', selectedRobotId: 3 });
    await engine.prepareAssets();
    let pending: AbortSignal | undefined;
    const read = vi.spyOn(assets, 'getEngineBlob');
    read.mockImplementationOnce((_entries, signal) => new Promise((_resolve, reject) => {
      pending = signal;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    state().setControlSource('mcu');
    const transitioning = engine.prepareAssets();
    await vi.waitFor(() => expect(pending).toBeDefined());
    state().setControlSource('direct');
    await transitioning;
    expect(pending?.aborted).toBe(true);
    expect(selected().local).toBeUndefined();
    expect(state().toastNotifications).toEqual([]);
    expect(plans.every(plan => plan.localRobotIds === undefined)).toBe(true);
    expect(commits.at(-1)).toEqual(commits[0]);
  });

  it('can add or remove an optional ECU without replacing a live direct-drive body', async () => {
    const { binding, engine, assets, connect, commits, uploads } = await createContext({ local: true });
    await connect();
    useAppStore.setState({ screen: 'arena', selectedTeam: 'red', selectedRobotId: 3 });
    await engine.prepareAssets();
    const root = 'robots/wheel_leg/';
    const full = new Map(assets.getManifest()!.files.filter(file => file.path.startsWith(root))
      .map(file => [file.path.slice(root.length), file.sha256]));
    const bodyOnly = new Map([...full].filter(([path]) => !path.startsWith('local/')));
    const body = new Blob(['body']);
    const withLocal = new Blob(['body and extension']);
    const install = vi.fn();
    await binding.registerArchive('wheel_leg', body, bodyOnly, install);
    await binding.registerArchive('wheel_leg', withLocal, full, install, body);
    expect(install.mock.calls).toEqual([[false], [false]]);
    expect(uploads.every(blob => blob === body)).toBe(true);
    expect(commits.every(plan => plan.localRobotIds === undefined)).toBe(true);
    expect(state().controlSource).toBe('direct');
  });

  it('never forwards a remote custom ECU when the seated driver uses a different bundled robot', async () => {
    const { engine, binding, connect, commits, uploads } = await createContext({ local: true });
    await connect();
    const other = { ...state().robotCatalog[1], profileId: 'custom', local: { boardCount: 1 } };
    const body = new Blob(['body']);
    const full = new Blob(['body and private firmware']);
    await binding.registerArchive('custom', full, new Map([['robot.json', 'body'], ['local/ecu.json', 'ecu']]),
      () => state().registerCustomRobot(other), body);
    const member = {
      robotId: 103, role: 0, isOnline: true, isVerifiedIdentity: true, profileId: 'custom',
    } as RoomMemberView;
    useAppStore.setState({
      screen: 'arena', selectedTeam: 'red', selectedRobotId: 3, controlSource: 'mcu', roomMembers: [member],
    });
    await engine.prepareAssets();
    expect(commits.at(-1)?.localRobotIds).toEqual(['wheel_leg']);
    expect(paths(commits.at(-1)!)).toEqual(['imports/custom.zip']);
    expect(uploads.every(blob => blob === body)).toBe(true);
  });

  it('publishes a real body ZIP for import, direct play and spectators and the original only for MCU', async () => {
    const { engine, assets, binding, connect, commits, uploads, reads } = await createContext({ local: true });
    await connect();
    const original = zipFromAssets(assets.getManifest()!, 'tunnel_sentry');
    const result = await loadRobotZipPackage(original);
    expect(result.errors).toEqual([]);
    const pkg = result.package!;
    try {
      const models = new Map([[pkg.profileId, pkg]]);
      const root = 'robots/' + pkg.profileId + '/';
      await expect(resolveAssetObjectUrl(root + pkg.manifest.visualPath, models, assets)).resolves.toBe(pkg.visualBlobUrl);
      await expect(resolveAssetObjectUrl(root + 'local/ecu.json', models, assets)).rejects.toThrow('Invalid robot body');
      const install = () => state().registerCustomRobot({ ...robotCatalogEntry(pkg.manifest), local: pkg.local });
      await binding.registerArchive(pkg.profileId, original, result.fileHashes, install, pkg.bodyZip);
      expect(uploads[0]).toBe(pkg.bodyZip);
      const bodyFiles = unzipSync(new Uint8Array(await uploads[0].arrayBuffer()));
      expect(Object.keys(bodyFiles).sort()).toEqual(
        [...result.fileHashes.keys()].filter(file => !file.startsWith('local/')).sort(),
      );
      expect(Object.keys(bodyFiles)).toEqual(expect.arrayContaining(['robot.json', 'model/robot.glb', 'physics/mujoco.xml']));
      expect(commits[0].localRobotIds).toBeUndefined();
      state().setPlayerSelection({ profileId: pkg.profileId, team: 'red', robotId: 3, controlSource: 'direct' });
      state().setScreen('arena');
      await engine.prepareAssets();
      expect(uploads).toHaveLength(1);
      state().setControlSource('mcu');
      await engine.prepareAssets();
      expect(commits.at(-1)?.localRobotIds).toEqual([pkg.profileId]);
      expect(uploads.at(-1)).toBe(original);
      state().setSelectedTeam('spectator');
      await engine.prepareAssets();
      expect(uploads.at(-1)).toBe(pkg.bodyZip);
      expect(commits.at(-1)).toEqual(commits[0]);
      expect(reads).toEqual(['manifest.json']);
    } finally {
      pkg.dispose();
    }
  });

  it('refuses an archive with an extension when its separate body is absent', async () => {
    const { binding, connect, http } = await createContext({ local: true });
    await connect();
    const install = vi.fn();
    const files = new Map([['robot.json', 'a'], ['local/ecu.json', 'b']]);
    await expect(binding.registerArchive('custom', new Blob(['full']), files, install))
      .rejects.toThrow('Missing separate robot body ZIP');
    expect(http).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
  });
});
