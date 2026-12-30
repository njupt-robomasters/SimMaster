// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LOBBY_RULES,
  createDefaultMatchFormations,
  resolveRobotFormationPose,
  type ArenaId,
  type CameraMode,
} from '@/contracts';
import { IdentityService, type StorageLike } from '@/identity/IdentityService';
import {
  type BroadcastChannelConstructorLike,
  type BroadcastChannelLike,
} from '../BroadcastChannelRoomTransport';
import { LocalEngineClient } from '../LocalEngineClient';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import { isRobotSeatAvailableInArena, isValidRobotSeatForArena } from '../sync/ArenaMapCodec';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { yawFromQuat } from '@/sim/math3d';
import { useAppStore } from '@/store';
import {
  bindMultiplayerStoreSync,
  registerRuntimeCommands,
  type StartSoloCommandParams,
} from '@/app/runtime/RuntimeCommandRegistrar';
import { HudRoomPanel, getDefaultLobbyRulesForMode } from '@/ui/arena/HudRoomPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, v); }
  removeItem(k: string): void { this.map.delete(k); }
}

function createMockBroadcastChannelHub(): BroadcastChannelConstructorLike {
  const channelsByName = new Map<string, Set<MockBc>>();

  class MockBc implements BroadcastChannelLike {
    readonly name: string;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    private closed = false;

    constructor(name: string) {
      this.name = name;
      let set = channelsByName.get(name);
      if (!set) {
        set = new Set();
        channelsByName.set(name, set);
      }
      set.add(this);
    }

    postMessage(message: unknown): void {
      if (this.closed) return;
      const peers = Array.from(channelsByName.get(this.name) ?? []);
      queueMicrotask(() => {
        for (const peer of peers) {
          if (peer === this || peer.closed) continue;
          peer.onmessage?.({ data: message });
        }
      });
    }

    close(): void {
      this.closed = true;
      channelsByName.get(this.name)?.delete(this);
    }
  }

  return MockBc;
}

const blockedWebRtcLoader = async () => null;

let mountEl: HTMLDivElement | null = null;
let root: Root | null = null;

function mountElement(node: React.ReactElement): HTMLDivElement {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (mountEl) {
    mountEl.remove();
    mountEl = null;
  }
  mountEl = document.createElement('div');
  document.body.appendChild(mountEl);
  root = createRoot(mountEl);
  act(() => {
    root!.render(node);
  });
  return mountEl;
}

async function clickArenaTab(label: string): Promise<void> {
  const popover = document.body.querySelector('[data-room-popover]');
  expect(popover).not.toBeNull();
  const btn = Array.from(popover!.querySelectorAll('button[role="tab"]')).find(
    (b) => b.textContent?.trim() === label,
  );
  expect(btn).toBeTruthy();
  await act(async () => {
    btn!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 40));
  });
}

async function settleAsync(ms = 70): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

beforeEach(() => {
  useAppStore.getState().resetStore();
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (mountEl) {
    mountEl.remove();
    mountEl = null;
  }
  useAppStore.getState().resetStore();
});

describe('isRobotSeatAvailableInArena — Authoritative Seat Validity Helper', () => {
  it('validates exact robot IDs across 7V7, 3V3, 1V1, and lab_flat', () => {
    for (const id of [1, 3, 4, 7, 101, 103, 104, 107]) {
      expect(isRobotSeatAvailableInArena('rmuc2027_7v7', id)).toBe(true);
      expect(isRobotSeatAvailableInArena('lab_flat', id)).toBe(true);
    }
    for (const id of [6, 106]) {
      for (const arenaId of ['rmuc2027_7v7', 'lab_flat'] as const) {
        expect(isValidRobotSeatForArena(arenaId, id)).toBe(true);
        expect(isRobotSeatAvailableInArena(arenaId, id, { allowManualSentryControl: true })).toBe(false);
      }
    }
    for (const id of [0, -1, 2, 5, 8, 102, 105]) {
      expect(isRobotSeatAvailableInArena('rmuc2027_7v7', id)).toBe(false);
      expect(isRobotSeatAvailableInArena('lab_flat', id)).toBe(false);
    }

    for (const id of [1, 3, 7, 101, 103, 107]) {
      expect(isRobotSeatAvailableInArena('rmul2027_3v3', id)).toBe(true);
    }
    for (const id of [4, 6, 104, 106]) {
      expect(isRobotSeatAvailableInArena('rmul2027_3v3', id)).toBe(false);
    }

    expect(isRobotSeatAvailableInArena('rmul2027_1v1', 3)).toBe(true);
    expect(isRobotSeatAvailableInArena('rmul2027_1v1', 103)).toBe(true);
    for (const id of [1, 4, 6, 7, 101, 104, 106, 107]) {
      expect(isRobotSeatAvailableInArena('rmul2027_1v1', id)).toBe(false);
    }
  });

  it('disallows sentry seats (7 / 107) when rules.allowManualSentryControl is false', () => {
    const noSentry = { ...DEFAULT_LOBBY_RULES, allowManualSentryControl: false };
    const yesSentry = { ...DEFAULT_LOBBY_RULES, allowManualSentryControl: true };

    for (const arena of ['rmuc2027_7v7', 'rmul2027_3v3', 'lab_flat'] as ArenaId[]) {
      expect(isRobotSeatAvailableInArena(arena, 7, noSentry)).toBe(false);
      expect(isRobotSeatAvailableInArena(arena, 107, noSentry)).toBe(false);
      expect(isRobotSeatAvailableInArena(arena, 3, noSentry)).toBe(true);
      expect(isRobotSeatAvailableInArena(arena, 103, noSentry)).toBe(true);
      expect(isRobotSeatAvailableInArena(arena, 7, yesSentry)).toBe(true);
      expect(isRobotSeatAvailableInArena(arena, 107, yesSentry)).toBe(true);
    }
    expect(isRobotSeatAvailableInArena('rmul2027_1v1', 7, yesSentry)).toBe(false);
    expect(isRobotSeatAvailableInArena('rmul2027_1v1', 107, yesSentry)).toBe(false);
  });
});

describe('Solo Arena Switch — Seat Preservation & Fallback', () => {
  function wireSoloRuntime(session: WebLocalSession, mp: UnifiedMultiplayerManager) {
    registerRuntimeCommands({
      session,
      assets: {} as never,
      multiplayer: mp,
      turnResolver: {} as never,
      engineBridge: {} as never,
      registerCustomPackage: () => {},
      switchArenaPreview: async () => {},
      startSoloSession: async (params: StartSoloCommandParams) => {
        const st = useAppStore.getState();
        st.setArenaId(params.arenaId);
        st.setVenueId(params.venueId);
        st.setSelectedProfileId(params.profileId);
        st.setSelectedTeam(params.team);
        st.setSelectedRobotId(params.robotId);
        st.setControlSource(params.controlSource);
        const effRobotId = params.team === 'spectator' ? 0 : params.robotId;
        const camMode: CameraMode = params.initialCameraMode ?? (effRobotId > 0 ? 1 : 3);
        await session.startArena(params.arenaId, params.venueId, params.profileId, effRobotId, camMode);
        st.setCameraMode(camMode);
        st.setMatchSnapshot(session.getLatestMatchSnapshot());
      },
      joinRoomByCode: async () => {},
    });
  }

  it('Red 3 switching 7V7 -> 3V3 -> 1V1 -> lab_flat stays logged in as Red 3 (preserving driver camera & official spawn slots)', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, allowKinematicFallback: true, autoRunLoop: false });
    const mp = new UnifiedMultiplayerManager({
      identityService: new IdentityService({ storage: new MemoryStorage() }),
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: false,
      hostMigrationConfig: { enableTimers: false },
    });
    try {
      wireSoloRuntime(session, mp);
      await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3, 2);
      const st = useAppStore.getState();
      st.setScreen('arena');
      st.setArenaId('rmuc2027_7v7');
      st.setSelectedTeam('red');
      st.setSelectedRobotId(3);
      st.setSelectedProfileId('wheel_leg');
      st.setCameraMode(2);
      st.setMatchSnapshot(session.getLatestMatchSnapshot());

      mountElement(<HudRoomPanel inline defaultExpanded defaultTab="settings" session={session} multiplayer={mp} />);

      // 7V7 -> 3V3
      await clickArenaTab('3V3');
      expect(useAppStore.getState().arenaId).toBe('rmul2027_3v3');
      expect(useAppStore.getState().selectedTeam).toBe('red');
      expect(useAppStore.getState().selectedRobotId).toBe(3);
      expect(useAppStore.getState().cameraMode).toBe(2);
      expect(session.isSpectatorMode()).toBe(false);
      expect(session.getLocalRobotId()).toBe(3);
      const pose3v3 = session.getPhysicsBridge().getRobotState(3)!;
      expect(pose3v3.position.x).toBeCloseTo(4.75, 2);
      expect(pose3v3.position.y).toBeCloseTo(-1.5, 2);
      expect(yawFromQuat(pose3v3.orientation)).toBeCloseTo(Math.PI * 0.5, 2);

      // 3V3 -> 1V1
      await clickArenaTab('1V1');
      expect(useAppStore.getState().arenaId).toBe('rmul2027_1v1');
      expect(useAppStore.getState().selectedTeam).toBe('red');
      expect(useAppStore.getState().selectedRobotId).toBe(3);
      expect(useAppStore.getState().cameraMode).toBe(2);
      expect(session.isSpectatorMode()).toBe(false);
      expect(session.getLocalRobotId()).toBe(3);
      const pose1v1 = session.getPhysicsBridge().getRobotState(3)!;
      expect(pose1v1.position.x).toBeCloseTo(1.55, 2);
      expect(pose1v1.position.y).toBeCloseTo(-1.55, 2);
      expect(Math.abs(yawFromQuat(pose1v1.orientation))).toBeCloseTo(Math.PI, 2);

      // 1V1 -> lab_flat
      await clickArenaTab('平地');
      expect(useAppStore.getState().arenaId).toBe('lab_flat');
      expect(useAppStore.getState().selectedTeam).toBe('red');
      expect(useAppStore.getState().selectedRobotId).toBe(3);
      expect(useAppStore.getState().cameraMode).toBe(2);
      expect(session.isSpectatorMode()).toBe(false);
      expect(session.getLocalRobotId()).toBe(3);
      const expectedLabSpawn = resolveRobotFormationPose('lab_flat', 3, createDefaultMatchFormations())!;
      const poseLab = session.getPhysicsBridge().getRobotState(3)!;
      expect(poseLab.position.x).toBeCloseTo(expectedLabSpawn.position.x, 2);
      expect(poseLab.position.y).toBeCloseTo(expectedLabSpawn.position.y, 2);
      expect(poseLab.position.x).toBeCloseTo(2.0, 2);
      expect(poseLab.position.y).toBeCloseTo(0.9, 2);
    } finally {
      session.dispose();
      await mp.dispose();
    }
  });

  it('Red 1 stays Red 1 on 7V7 -> 3V3 and falls back to spectator on 3V3 -> 1V1', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, allowKinematicFallback: true, autoRunLoop: false });
    const mp = new UnifiedMultiplayerManager({
      identityService: new IdentityService({ storage: new MemoryStorage() }),
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: false,
      hostMigrationConfig: { enableTimers: false },
    });
    try {
      wireSoloRuntime(session, mp);
      await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 1, 1);
      const st = useAppStore.getState();
      st.setScreen('arena');
      st.setArenaId('rmuc2027_7v7');
      st.setSelectedTeam('red');
      st.setSelectedRobotId(1);
      st.setCameraMode(1);
      st.setMatchSnapshot(session.getLatestMatchSnapshot());

      mountElement(<HudRoomPanel inline defaultExpanded defaultTab="settings" session={session} multiplayer={mp} />);

      // 7V7 -> 3V3: Red 1 exists in 3V3 -> preserved at right slot (5.53, -1.5)!
      await clickArenaTab('3V3');
      expect(useAppStore.getState().selectedTeam).toBe('red');
      expect(useAppStore.getState().selectedRobotId).toBe(1);
      expect(useAppStore.getState().cameraMode).toBe(1);
      expect(session.isSpectatorMode()).toBe(false);
      expect(session.getLocalRobotId()).toBe(1);
      const pose3v3 = session.getPhysicsBridge().getRobotState(1)!;
      expect(pose3v3.position.x).toBeCloseTo(5.53, 2);
      expect(pose3v3.position.y).toBeCloseTo(-1.5, 2);

      // 3V3 -> 1V1: Red 1 does NOT exist in 1V1 -> cleanly falls back to spectator!
      await clickArenaTab('1V1');
      expect(useAppStore.getState().selectedTeam).toBe('spectator');
      expect(useAppStore.getState().selectedRobotId).toBe(0);
      expect(useAppStore.getState().cameraMode).toBe(3);
      expect(session.isSpectatorMode()).toBe(true);
      expect(session.getLocalRobotId()).toBe(0);
    } finally {
      session.dispose();
      await mp.dispose();
    }
  });

  it('Red 4 falls back to spectator when switching 7V7 -> 3V3', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, allowKinematicFallback: true, autoRunLoop: false });
    const mp = new UnifiedMultiplayerManager({
      identityService: new IdentityService({ storage: new MemoryStorage() }),
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: false,
      hostMigrationConfig: { enableTimers: false },
    });
    try {
      wireSoloRuntime(session, mp);
      await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 4, 1);
      const st = useAppStore.getState();
      st.setScreen('arena');
      st.setArenaId('rmuc2027_7v7');
      st.setSelectedTeam('red');
      st.setSelectedRobotId(4);
      st.setCameraMode(1);
      st.setMatchSnapshot(session.getLatestMatchSnapshot());

      mountElement(<HudRoomPanel inline defaultExpanded defaultTab="settings" session={session} multiplayer={mp} />);

      await clickArenaTab('3V3');
      expect(useAppStore.getState().arenaId).toBe('rmul2027_3v3');
      expect(useAppStore.getState().selectedTeam).toBe('spectator');
      expect(useAppStore.getState().selectedRobotId).toBe(0);
      expect(useAppStore.getState().cameraMode).toBe(3);
      expect(session.isSpectatorMode()).toBe(true);
      expect(session.getLocalRobotId()).toBe(0);
    } finally {
      session.dispose();
      await mp.dispose();
    }
  });
});

describe('Multiplayer Arena Switch — Host + Guests Seat Preservation & Sentry Rule Eviction', () => {
  it('Host (Red 3) + Guest1 (Blue 3) keep their seats across 7V7 -> 3V3 -> 1V1 -> lab_flat while Guest2 (Blue 4) and disallowed Sentry Guest3 (Red 7) revert to spectator', async () => {
    const MockBc = createMockBroadcastChannelHub();
    const channelName = 'simmaster-wt33-mp-keep-seat';

    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const hostId = await hostIdSvc.createIdentity('HostRed3');
    const guest1IdSvc = new IdentityService({ storage: new MemoryStorage() });
    const guest1Id = await guest1IdSvc.createIdentity('GuestBlue3');
    const guest2IdSvc = new IdentityService({ storage: new MemoryStorage() });
    const guest2Id = await guest2IdSvc.createIdentity('GuestBlue4');
    const guest3IdSvc = new IdentityService({ storage: new MemoryStorage() });
    const guest3Id = await guest3IdSvc.createIdentity('GuestRed7');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: channelName,
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });
    const guest1Mgr = new UnifiedMultiplayerManager({
      identityService: guest1IdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: channelName,
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });
    const guest2Mgr = new UnifiedMultiplayerManager({
      identityService: guest2IdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: channelName,
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });
    const guest3Mgr = new UnifiedMultiplayerManager({
      identityService: guest3IdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: channelName,
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });

    const hostSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 3,
      initialCameraMode: 1,
    });
    const guest1Session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 103,
      initialCameraMode: 2,
    });
    const guest2Session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 104,
      initialCameraMode: 1,
    });

    const hostBridge = new MultiplayerSessionBridge(hostMgr, hostSession, { enableFallbackTimer: false });
    const guest1Bridge = new MultiplayerSessionBridge(guest1Mgr, guest1Session, { enableFallbackTimer: false });
    const guest2Bridge = new MultiplayerSessionBridge(guest2Mgr, guest2Session, { enableFallbackTimer: false });

    try {
      await hostSession.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3, 1);
      await guest1Session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 103, 2);
      await guest2Session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 104, 1);

      hostBridge.start();
      guest1Bridge.start();
      guest2Bridge.start();

      // Bind Host to global app store to test live `bindMultiplayerStoreSync` seat preservation on Host!
      const st = useAppStore.getState();
      st.setIdentity(hostId);
      st.setScreen('arena');
      st.setArenaId('rmuc2027_7v7');
      st.setSelectedTeam('red');
      st.setSelectedRobotId(3);
      st.setSelectedProfileId('wheel_leg');
      st.setCameraMode(1);
      bindMultiplayerStoreSync(hostMgr, undefined, hostSession);

      await hostMgr.hostRoom({
        roomName: 'WT33 Seat Keep 7V7',
        arenaId: 'rmuc2027_7v7',
        venueId: 'default_studio',
        format: '7V7',
        roomCode: '337733',
        rules: { ...DEFAULT_LOBBY_RULES, allowManualSentryControl: true },
        role: 0,
        robotId: 3,
        profileId: 'wheel_leg',
      });

      await guest1Mgr.joinRoomByCode('337733');
      await guest2Mgr.joinRoomByCode('337733');
      await guest3Mgr.joinRoomByCode('337733');
      await settleAsync(100);

      expect(hostMgr.selectSeat(6, 0).ok).toBe(false);
      expect(guest1Mgr.selectSeat(106, 0).ok).toBe(false);
      expect(guest1Mgr.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
      expect(guest2Mgr.selectSeat(104, 0, 'wheel_leg').ok).toBe(true);
      expect(guest3Mgr.selectSeat(7, 0, 'tunnel_sentry').ok).toBe(true);
      await settleAsync(80);

      // Verify initial 7V7 seats on Host
      const hostMembers7v7 = hostMgr.getSnapshot().members;
      expect(hostMembers7v7.find((m) => m.publicPlayerId === hostId.publicPlayerId)).toMatchObject({ role: 0, robotId: 3 });
      expect(hostMembers7v7.find((m) => m.publicPlayerId === guest1Id.publicPlayerId)).toMatchObject({ role: 0, robotId: 103 });
      expect(hostMembers7v7.find((m) => m.publicPlayerId === guest2Id.publicPlayerId)).toMatchObject({ role: 0, robotId: 104 });
      expect(hostMembers7v7.find((m) => m.publicPlayerId === guest3Id.publicPlayerId)).toMatchObject({ role: 0, robotId: 7 });

      // Simulate Guest1 & Guest2 local arena switch listener matching `bindMultiplayerStoreSync`
      const bindGuestArenaSwitch = (
        mgr: UnifiedMultiplayerManager,
        sess: WebLocalSession,
        initialSeat: { robotId: number; camMode: CameraMode },
      ) => {
        const state = { arenaId: 'rmuc2027_7v7' as ArenaId, robotId: initialSeat.robotId, camMode: initialSeat.camMode };
        mgr.subscribe((snap) => {
          if (!snap.roomId || snap.status === 'idle' || snap.arenaId === state.arenaId) return;
          state.arenaId = snap.arenaId;
          const keep =
            state.robotId > 0 && isRobotSeatAvailableInArena(snap.arenaId, state.robotId, snap.rules);
          state.robotId = keep ? state.robotId : 0;
          state.camMode = keep ? (state.camMode === 3 ? 1 : state.camMode) : 3;
          void sess.startArena(snap.arenaId, snap.venueId, 'wheel_leg', state.robotId, state.camMode, {
            minResetSequence: snap.arenaEpoch,
          });
        });
        return state;
      };
      const guest1State = bindGuestArenaSwitch(guest1Mgr, guest1Session, { robotId: 103, camMode: 2 });
      const guest2State = bindGuestArenaSwitch(guest2Mgr, guest2Session, { robotId: 104, camMode: 1 });

      // 1) Switch 7V7 -> 3V3: default rules enable manual sentry, and explicit false still evicts sentry seats.
      const defaultRules3v3 = getDefaultLobbyRulesForMode('rmul2027_3v3', true);
      expect(defaultRules3v3.allowManualSentryControl).toBe(true);
      const rules3v3 = { ...defaultRules3v3, allowManualSentryControl: false };
      expect(hostMgr.updateArena('rmul2027_3v3', undefined, rules3v3)).toBe(true);
      await settleAsync(120);

      // Host (Red 3) & Guest1 (Blue 3) BOTH preserved; Guest2 (Blue 4) & Guest3 (Red 7 sentry disallowed) evicted!
      for (const mgr of [hostMgr, guest1Mgr, guest2Mgr, guest3Mgr]) {
        const snap = mgr.getSnapshot();
        expect(snap.arenaId).toBe('rmul2027_3v3');
        expect(snap.members.find((m) => m.publicPlayerId === hostId.publicPlayerId)).toMatchObject({ role: 0, robotId: 3 });
        expect(snap.members.find((m) => m.publicPlayerId === guest1Id.publicPlayerId)).toMatchObject({ role: 0, robotId: 103 });
        expect(snap.members.find((m) => m.publicPlayerId === guest2Id.publicPlayerId)).toMatchObject({ role: 1, robotId: 0 });
        expect(snap.members.find((m) => m.publicPlayerId === guest3Id.publicPlayerId)).toMatchObject({ role: 1, robotId: 0 });
      }

      // Host store & live session kept Red 3 at 3V3 official center spawn (4.75, -1.5) AND spawned Guest1 Blue 3 at (-4.75, +1.5)!
      expect(useAppStore.getState().arenaId).toBe('rmul2027_3v3');
      expect(useAppStore.getState().selectedTeam).toBe('red');
      expect(useAppStore.getState().selectedRobotId).toBe(3);
      expect(useAppStore.getState().cameraMode).toBe(1);
      expect(hostSession.getArenaId()).toBe('rmul2027_3v3');
      expect(hostSession.isSpectatorMode()).toBe(false);
      expect(hostSession.getLocalRobotId()).toBe(3);
      const hostRed3Pose = hostSession.getPhysicsBridge().getRobotState(3)!;
      expect(hostRed3Pose.position.x).toBeCloseTo(4.75, 2);
      expect(hostRed3Pose.position.y).toBeCloseTo(-1.5, 2);
      const hostRemoteBlue3Pose = hostSession.getPhysicsBridge().getRobotState(103)!;
      expect(hostRemoteBlue3Pose.position.x).toBeCloseTo(-4.75, 2);
      expect(hostRemoteBlue3Pose.position.y).toBeCloseTo(1.5, 2);

      // Guest1 kept Blue 3 (camera mode 2 preserved) at 3V3 Blue official center spawn (-4.75, 1.5)!
      expect(guest1State.robotId).toBe(103);
      expect(guest1State.camMode).toBe(2);
      expect(guest1Session.getArenaId()).toBe('rmul2027_3v3');
      expect(guest1Session.isSpectatorMode()).toBe(false);
      expect(guest1Session.getLocalRobotId()).toBe(103);
      const guest1Pose = guest1Session.getPhysicsBridge().getRobotState(103)!;
      expect(guest1Pose.position.x).toBeCloseTo(-4.75, 2);
      expect(guest1Pose.position.y).toBeCloseTo(1.5, 2);

      // Guest2 cleanly reverted to Spectator!
      expect(guest2State.robotId).toBe(0);
      expect(guest2State.camMode).toBe(3);
      expect(guest2Session.getArenaId()).toBe('rmul2027_3v3');
      expect(guest2Session.isSpectatorMode()).toBe(true);
      expect(guest2Session.getLocalRobotId()).toBe(0);

      // 2) Switch 3V3 -> 1V1 -> lab_flat: Host (Red 3) & Guest1 (Blue 3) stay seated through both transitions!
      expect(hostMgr.updateArena('rmul2027_1v1', undefined, getDefaultLobbyRulesForMode('rmul2027_1v1', true))).toBe(true);
      await settleAsync(100);
      expect(useAppStore.getState().selectedRobotId).toBe(3);
      expect(hostSession.getLocalRobotId()).toBe(3);
      expect(hostSession.getPhysicsBridge().getRobotState(3)!.position.x).toBeCloseTo(1.55, 2);
      expect(guest1Session.getLocalRobotId()).toBe(103);
      expect(guest1Session.getPhysicsBridge().getRobotState(103)!.position.x).toBeCloseTo(-1.55, 2);

      expect(hostMgr.updateArena('lab_flat', undefined, getDefaultLobbyRulesForMode('lab_flat', true))).toBe(true);
      await settleAsync(100);
      expect(useAppStore.getState().selectedRobotId).toBe(3);
      expect(hostSession.getLocalRobotId()).toBe(3);
      expect(hostSession.getPhysicsBridge().getRobotState(3)!.position.x).toBeCloseTo(2.0, 2);
      expect(guest1Session.getLocalRobotId()).toBe(103);
      expect(guest1Session.getPhysicsBridge().getRobotState(103)!.position.x).toBeCloseTo(-2.0, 2);
    } finally {
      hostBridge.stop();
      guest1Bridge.stop();
      guest2Bridge.stop();
      hostSession.dispose();
      guest1Session.dispose();
      guest2Session.dispose();
      await guest3Mgr.dispose();
      await guest2Mgr.dispose();
      await guest1Mgr.dispose();
      await hostMgr.dispose();
    }
  });

  it('keeps Sentry seat (Red 7) on 7V7 -> 3V3 when allowManualSentryControl is true', async () => {
    const MockBc = createMockBroadcastChannelHub();
    const channelName = 'simmaster-wt33-sentry-keep';

    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const hostId = await hostIdSvc.createIdentity('HostSentry7');
    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: channelName,
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });

    try {
      await hostMgr.hostRoom({
        roomName: 'WT33 Sentry Keep',
        arenaId: 'rmuc2027_7v7',
        venueId: 'default_studio',
        format: '7V7',
        roomCode: '337707',
        rules: { ...DEFAULT_LOBBY_RULES, allowManualSentryControl: true },
        role: 0,
        robotId: 7,
        profileId: 'tunnel_sentry',
      });

      // Switch 7V7 -> 3V3 keeping allowManualSentryControl: true -> Red 7 preserved!
      expect(hostMgr.updateArena('rmul2027_3v3', undefined, { allowManualSentryControl: true })).toBe(true);
      expect(
        hostMgr.getSnapshot().members.find((m) => m.publicPlayerId === hostId.publicPlayerId),
      ).toMatchObject({ role: 0, robotId: 7 });

      // Switch 3V3 -> lab_flat with allowManualSentryControl: false -> Red 7 cleanly reverts to spectator!
      expect(hostMgr.updateArena('lab_flat', undefined, { allowManualSentryControl: false })).toBe(true);
      expect(
        hostMgr.getSnapshot().members.find((m) => m.publicPlayerId === hostId.publicPlayerId),
      ).toMatchObject({ role: 1, robotId: 0 });
    } finally {
      await hostMgr.dispose();
    }
  });
});
