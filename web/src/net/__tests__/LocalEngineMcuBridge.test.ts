import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WEB_CAPABILITIES,
  LOCAL_ENGINE_PROTOCOL_VERSION,
  MatchStage,
  type EngineWelcomePayload,
  type IRenderBackend,
  type RenderFrameState,
} from '@/contracts';
import { PlatformShellAdapter } from '@/app/PlatformShellAdapter';
import { ArenaViewportController } from '@/app/ArenaViewportController';
import { SimMasterRuntime } from '@/app/SimMasterRuntime';
import {
  LocalEngineBridge,
  computeVt13KeyBitmaskFromRecord,
  mapVt13ControlStateToPayload,
} from '@/app/runtime/LocalEngineBridge';
import { InputAdapter, VT13_KEY_BIT_F } from '@/input';
import { LocalEngineClient, type EngineWebSocketLike, type McuHilPosePayload } from '@/net';
import { DEFAULT_VT13_STATE, useAppStore } from '@/store';
import type { Vt13ControlState } from '@/store/types';

function createFakeLocalEngineWs(assetInfo: Pick<EngineWelcomePayload, 'assetsLocal' | 'assetSession'> = {}) {
  const sentEnvelopes: Array<{ id?: string; type: string; payload: Record<string, unknown> }> = [];
  let activeSocket: FakeWs | null = null;

  class FakeWs implements EngineWebSocketLike {
    readyState = 0;
    bufferedAmount = 0;
    binaryType = 'arraybuffer';
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    onclose: ((ev: unknown) => void) | null = null;

    constructor() {
      activeSocket = this;
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.({});
      });
    }

    emitServer(type: string, payload: unknown, id?: string): void {
      this.onmessage?.({
        data: JSON.stringify({ ...(id ? { id } : {}), type, payload }),
      });
    }

    send(data: string | Uint8Array | ArrayBuffer): void {
      if (typeof data !== 'string') return;
      const env = JSON.parse(data) as { id?: string; type: string; payload: Record<string, unknown> };
      sentEnvelopes.push(env);

      if (env.type === 'engine.hello') {
        const welcome: EngineWelcomePayload = {
          ...assetInfo,
          protocolVersion: LOCAL_ENGINE_PROTOCOL_VERSION,
          engineApiVersion: 2,
          hostMode: 'standalone' as const,
          engineVersion: '0.13.0',
          enginePid: 4242,
          osPlatform: 'windows',
          capabilities: {
            ...DEFAULT_WEB_CAPABILITIES,
            localEngineConnected: true,
            availableMcuBackends: ['qemu'], canUseOpenOcd: true,
            canBridgeWslSensors: true,
          },
          lease: {
            activeControllerClientId: String(env.payload.clientId ?? 'cli-1'),
            activeControllerKind: 'browser',
            activeControllerLabel: 'Test Browser',
            isSelfActiveController: true,
            connectedClientsCount: 1,
            leaseEpoch: 1,
          },
          gpus: [],
          render: {
            available: false,
            running: false,
            width: 0,
            height: 0,
          },
          sensors: {
            enabled: false,
            usbipPort: 0,
            usbipListening: false,
            cameraMode: 'uvc-mjpeg',
            cameraWidth: 1280,
            cameraHeight: 720,
            cameraFps: 60,
            cameraBandwidthMbps: 0,
            cdcSerialAttached: false,
            mid360UdpEnabled: false,
            mid360TargetHost: '127.0.0.1',
            mid360TargetPort: 56301,
            mid360PointsPerSec: 0,
            selectedWslDistro: '',
            availableWslDistros: [],
            lastError: null,
          },
          mcuBoards: [
            {
              boardId: 'up',
              boardName: 'Gimbal Board',
              role: 'stm32f407',
              firmwarePath: '/robots/wheel_leg/up.elf',
              running: false,
              simSpeedRatio: 0,
              mips: 45,
              gdbPort: 0,
              gdbConnected: false,
              canTxRateHz: 0,
              canRxRateHz: 0,
              uartTxBytes: 0,
              uartRxBytes: 0,
              faultText: null,
            },
          ],
        };
        queueMicrotask(() => this.emitServer('engine.welcome', welcome, env.id));
      } else if (env.type === 'sensors.wslList') {
        queueMicrotask(() =>
          this.emitServer(
            'sensors.wslList',
            { distros: ['Ubuntu-22.04', 'Debian'], selectedDistro: 'Ubuntu-22.04' },
            env.id,
          ),
        );
      } else if (env.type === 'mcu.startHil') {
        // The engine broadcasts this intermediate state before replying to startHil.
        queueMicrotask(() => this.emitServer('mcu.hilStatus', {
          ...env.payload, running: false, phase: 'starting', boards: [], localRobotTimeScale: 0,
        }));
        queueMicrotask(() =>
          this.emitServer(
            'mcu.hilStatus',
            {
              running: true,
              arenaId: String(env.payload.arenaId ?? 'rmuc2027_7v7'),
              profileId: String(env.payload.profileId ?? 'wheel_leg'),
              robotId: Number(env.payload.robotId ?? 3),
              localRobotTimeScale: 1.0,
              publishHz: 60,
              backend: env.payload.backend ?? 'qemu',
              propJointCount: 40,
              activeRemoteCount: 0,
              boards: [
                {
                  boardId: 'up',
                  boardName: 'Gimbal Board',
                  role: 'stm32f407',
                  firmwarePath: '/robots/wheel_leg/up.elf',
                  running: true,
                  simSpeedRatio: 1.0,
                  mips: 45,
                  gdbPort: 0,
                  gdbConnected: false,
                  canTxRateHz: 500,
                  canRxRateHz: 500,
                  uartTxBytes: 0,
                  uartRxBytes: 0,
                  faultText: null,
                },
              ],
            },
            env.id,
          ),
        );
      } else if (env.type === 'mcu.stopHil') {
        queueMicrotask(() =>
          this.emitServer(
            'mcu.hilStatus',
            {
              running: false,
              arenaId: 'rmuc2027_7v7',
              profileId: 'wheel_leg',
              robotId: 3,
              localRobotTimeScale: 0,
              publishHz: 60,
              backend: 'qemu',
              propJointCount: 0,
              activeRemoteCount: 0,
              boards: [],
            },
            env.id,
          ),
        );
      }
    }

    close(): void {
      this.readyState = 3;
    }
  }

  return {
    WsCtor: FakeWs,
    sentEnvelopes,
    getSocket: () => activeSocket,
  };
}

describe('VT13 Payload Mapping & Fire-and-Forget Verification (MCU P0-2)', () => {
  it('maps every single VT13 bit (0..15 including KeyF bit 9 = 0x0200), C/N/S mode, power->disconnected, and mouse fields 1:1 with the native VT13 payload', () => {
    const bitTable: ReadonlyArray<readonly [string, number]> = [
      ['KeyW', 1 << 0],
      ['KeyS', 1 << 1],
      ['KeyA', 1 << 2],
      ['KeyD', 1 << 3],
      ['ShiftLeft', 1 << 4],
      ['ShiftRight', 1 << 4],
      ['ControlLeft', 1 << 5],
      ['ControlRight', 1 << 5],
      ['KeyQ', 1 << 6],
      ['KeyE', 1 << 7],
      ['KeyR', 1 << 8],
      ['KeyF', 0x0200],
      ['KeyG', 1 << 10],
      ['KeyZ', 1 << 11],
      ['KeyX', 1 << 12],
      ['KeyC', 1 << 13],
      ['KeyV', 1 << 14],
      ['KeyB', 1 << 15],
    ];

    expect(VT13_KEY_BIT_F).toBe(0x0200);
    for (const [code, expectedBit] of bitTable) {
      expect(computeVt13KeyBitmaskFromRecord({ [code]: true })).toBe(expectedBit);
    }

    // All 16 bits combined -> 0xFFFF
    const allPressed: Record<string, boolean> = {};
    for (const [code] of bitTable) allPressed[code] = true;
    expect(computeVt13KeyBitmaskFromRecord(allPressed)).toBe(0xffff);

    // Verify mode C=0, N=1, S=2 and disconnected = !power
    const base: Vt13ControlState = {
      ...DEFAULT_VT13_STATE,
      leftX: -0.75,
      leftY: 0.5,
      rightX: 0.25,
      rightY: -1.5, // clamped to -1
      wheel: 2.0, // clamped to +1
      pause: true,
      fn1: true,
      fn2: false,
      trigger: true,
      power: true,
      modeSwitch: 'C',
      pressedKeys: { KeyW: true, KeyF: true },
    };

    const payloadC = mapVt13ControlStateToPayload(base, {
      mouseX: 120,
      mouseY: -45,
      mouseZ: 3,
      mouseLeft: true,
      mouseRight: false,
      mouseMiddle: true,
    });
    expect(payloadC).toEqual({
      mode: 0,
      leftX: -0.75,
      leftY: 0.5,
      rightX: 0.25,
      rightY: -1,
      wheel: 1,
      pause: true,
      fn1: true,
      fn2: false,
      trigger: true,
      mouseX: 120,
      mouseY: -45,
      mouseZ: 3,
      mouseLeft: true,
      mouseRight: false,
      mouseMiddle: true,
      keys: 0x0001 | 0x0200,
      disconnected: false,
    });

    const payloadN = mapVt13ControlStateToPayload({ ...base, modeSwitch: 'N', power: false });
    expect(payloadN.mode).toBe(1);
    expect(payloadN.disconnected).toBe(true);

    const payloadS = mapVt13ControlStateToPayload(
      { ...base, modeSwitch: 'S', pressedKeys: {} },
      { mouseX: 99999, mouseY: -99999, keysMask: 0x0200 },
    );
    expect(payloadS.mode).toBe(2);
    expect(payloadS.mouseX).toBe(32767);
    expect(payloadS.mouseY).toBe(-32768);
    expect(payloadS.keys).toBe(0x0200);
  });

  it('sends 120 Hz VT13 frames strictly fire-and-forget (no envelope id, zero leaked 5s request timers)', async () => {
    useAppStore.getState().resetStore();
    const { WsCtor, sentEnvelopes } = createFakeLocalEngineWs();
    const client = new LocalEngineClient({ clientId: 'vt13-cli', WebSocketImpl: WsCtor });
    const bridge = new LocalEngineBridge({ localEngine: client });
    bridge.bind();
    await client.connectToPort(18740);

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const callsBefore = setTimeoutSpy.mock.calls.length;

    for (let i = 0; i < 120; i++) {
      expect(
        bridge.sendVt13Input(
          { ...DEFAULT_VT13_STATE, modeSwitch: 'S', leftY: 0.5, pressedKeys: { KeyF: true } },
          { mouseX: i, mouseY: -i, mouseLeft: true },
        ),
      ).toBe(true);
    }

    expect(setTimeoutSpy.mock.calls.length).toBe(callsBefore);
    const vt13Envs = sentEnvelopes.filter((e) => e.type === 'mcu.vt13');
    expect(vt13Envs).toHaveLength(120);
    expect(vt13Envs.every((e) => e.id === undefined)).toBe(true);
    expect(vt13Envs[10].payload).toMatchObject({
      mode: 2,
      leftY: 0.5,
      keys: 0x0200,
      mouseX: 10,
      mouseY: -10,
      mouseLeft: true,
      disconnected: false,
    });

    setTimeoutSpy.mockRestore();
    bridge.dispose();
    client.disconnect();
  });
});

describe('LocalEngineBridge MCU HIL Lifecycle & WSL Auto-Fetch (MCU P0-1 & Sensors Glue)', () => {
  beforeEach(() => {
    useAppStore.getState().resetStore();
  });

  it('notifies a running renderer only when the asset root changes', async () => {
    const { WsCtor } = createFakeLocalEngineWs({ assetsLocal: true, assetSession: 'socket' });
    const client = new LocalEngineClient({ token: 'token', WebSocketImpl: WsCtor });
    await client.connectToPort(18740);
    const listener = vi.fn();
    const unsubscribe = client.onAssetsCommitted(listener);
    client.setAssetPreparer(async () => {});
    await client.prepareAssets();
    expect(listener).not.toHaveBeenCalled();
    client.setAssetPreparer(async (_transport, _local, _signal, onCommitted) => onCommitted());
    await client.prepareAssets();
    unsubscribe();
    await client.prepareAssets();
    expect(listener).toHaveBeenCalledTimes(1);
    client.disconnect();
  });

  it('waits for asset publication and cancels pending MCU starts on stop or lease loss', async () => {
    const { WsCtor, sentEnvelopes, getSocket } = createFakeLocalEngineWs({ assetsLocal: false, assetSession: 'lease-secret' });
    const client = new LocalEngineClient({ token: 'client-token', WebSocketImpl: WsCtor });
    await client.connectToPort(18740);
    expect(JSON.stringify(client.getSnapshot())).not.toContain('lease-secret');
    await expect(client.mcuStartHil()).rejects.toThrow('asset synchronization');
    let release!: () => void;
    let signal!: AbortSignal;
    client.setAssetPreparer((transport, mode, lease) => {
      expect(transport).toBe(client.getHttpClient());
      expect(mode).toEqual({ local: false, overridden: false });
      signal = lease;
      return new Promise(resolve => { release = resolve; });
    });
    const starts = () => sentEnvelopes.filter(e => e.type === 'mcu.startHil');
    const cancelled = client.mcuStartHil();
    await client.mcuStopHil();
    release();
    await expect(cancelled).rejects.toThrow('superseded');
    const start = client.mcuStartHil();
    expect(starts()).toHaveLength(0);
    release();
    await expect(start).resolves.toMatchObject({ running: true });
    const stale = client.mcuStartHil();
    getSocket()!.emitServer('control.leaseChanged', {
      ...client.getControlLease(), isSelfActiveController: false, leaseEpoch: 2,
    });
    expect(signal.aborted).toBe(true);
    release();
    await expect(stale).rejects.toMatchObject({ name: 'AbortError' });
    await expect(client.prepareAssets()).rejects.toThrow('controller lease');
    expect(starts()).toHaveLength(1);
    client.disconnect();
  });

  it('auto-fetches sensors.wslList on engine.welcome, wires mcu.startHil/stopHil on mode/robot/arena transitions, and throttles propSync/refereeSync', async () => {
    const { WsCtor, sentEnvelopes } = createFakeLocalEngineWs();
    const client = new LocalEngineClient({ clientId: 'hil-cli', WebSocketImpl: WsCtor });
    const bridge = new LocalEngineBridge({ localEngine: client });
    bridge.bind();

    const st = useAppStore.getState();
    st.setScreen('arena');
    st.setArenaId('rmuc2027_7v7');
    st.setSelectedTeam('red');
    st.setSelectedRobotId(3);
    st.setSelectedProfileId('wheel_leg');

    await client.connectToPort(18740);
    await new Promise((r) => setTimeout(r, 20));

    // Auto-fetched WSL distros right after engine.welcome!
    expect(sentEnvelopes.some((e) => e.type === 'sensors.wslList')).toBe(true);
    expect(useAppStore.getState().sensorsStatus.availableWslDistros).toEqual([
      'Ubuntu-22.04',
      'Debian',
    ]);
    expect(useAppStore.getState().sensorsStatus.selectedWslDistro).toBe('Ubuntu-22.04');

    // Switch controlSource -> 'mcu' -> triggers mcu.startHil with full payload
    useAppStore.getState().setControlSource('mcu');
    await new Promise((r) => setTimeout(r, 20));
    const starts1 = sentEnvelopes.filter((e) => e.type === 'mcu.startHil');
    expect(starts1).toHaveLength(1);
    expect(starts1[0].payload).toMatchObject({
      arenaId: 'rmuc2027_7v7',
      profileId: 'wheel_leg',
      robotId: 3,
      publishHz: 60,
    });
    expect(bridge.isMcuHilActive()).toBe(true);

    // Prop sync & referee sync forward cleanly when HIL active and throttle rapid calls
    expect(
      bridge.syncPropState({
        redBaseOpening: 0.5,
        blueBaseOpening: 0,
        redOutpostAngleRad: 1.2,
      }),
    ).toBe(true);
    expect(bridge.syncPropState({ redBaseOpening: 0.6 })).toBe(false); // throttled within 50ms
    expect(sentEnvelopes.filter((e) => e.type === 'sim.propSync')).toHaveLength(1);

    useAppStore.getState().setMatchSnapshot({
      sequence: 10,
      resetSequence: 1,
      arenaId: 'rmuc2027_7v7',
      stage: MatchStage.InProgress,
      phaseRemainingSeconds: 400,
      elapsedSeconds: 20,
      redGold: 250,
      blueGold: 200,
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
      totalRounds: 1,
      robots: [],
      territories: [],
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
        isStopped: true,
      },
      customUiGraphics: [],
      muzzleSpeedMps: 24,
    });
    expect(sentEnvelopes.filter((e) => e.type === 'sim.refereeSync').length).toBeGreaterThanOrEqual(1);

    const now = vi.spyOn(performance, 'now');
    try {
      now.mockReturnValue(1000);
      expect(bridge.syncRemotePoses([])).toBe(true);
      now.mockReturnValue(1060);
      expect(bridge.syncRemotePoses([])).toBe(false);
      expect(bridge.syncRemotePoses([{ robotId: 103, position: { x: 1, y: 2, z: 3 } }])).toBe(true);
      now.mockReturnValue(1120);
      expect(bridge.syncRemotePoses([])).toBe(true);
      now.mockReturnValue(1180);
      expect(bridge.syncRemotePoses([])).toBe(false);
      expect(bridge.syncRemotePoses([], true)).toBe(true);
      expect(sentEnvelopes.filter((e) => e.type === 'sim.remotePoses')).toHaveLength(4);
    } finally {
      now.mockRestore();
    }

    // Changing robot profile while in MCU mode restarts HIL with new robot
    useAppStore.getState().setSelectedProfileId('tunnel_sentry');
    await new Promise((r) => setTimeout(r, 20));
    const starts2 = sentEnvelopes.filter((e) => e.type === 'mcu.startHil');
    expect(starts2).toHaveLength(2);
    expect(starts2[1].payload).toMatchObject({ profileId: 'tunnel_sentry' });
    expect(bridge.syncRemotePoses([])).toBe(true);

    // A cross-team change including the model must start only the final seat.
    st.setPlayerSelection({ team: 'blue', robotId: 104, profileId: 'wheel_leg', controlSource: 'mcu' });
    await vi.waitFor(() => expect(useAppStore.getState().mcuRuntime.phase).toBe('running'));
    expect(sentEnvelopes.filter((e) => e.type === 'mcu.startHil').map((e) => e.payload.robotId))
      .toEqual([3, 3, 104]);

    // Switching back to 'direct' sends mcu.stopHil
    useAppStore.getState().setControlSource('direct');
    await new Promise((r) => setTimeout(r, 20));
    const stops = sentEnvelopes.filter((e) => e.type === 'mcu.stopHil');
    expect(stops).toHaveLength(1);
    expect(stops[0].payload).toMatchObject({ reason: 'switched-to-direct' });
    expect(bridge.isMcuHilActive()).toBe(false);

    // Re-enter MCU, then leave arena -> sends mcu.stopHil with 'left-arena'
    useAppStore.getState().setControlSource('mcu');
    await new Promise((r) => setTimeout(r, 20));
    useAppStore.getState().setScreen('menu');
    await new Promise((r) => setTimeout(r, 20));
    const stops2 = sentEnvelopes.filter((e) => e.type === 'mcu.stopHil');
    expect(stops2).toHaveLength(2);
    expect(stops2[1].payload).toMatchObject({ reason: 'left-arena' });

    bridge.dispose();
    client.disconnect();
  });

  it.each(['success', 'rollback', 'lease loss', 'seat switch', 'stop failed', 'body only'])('coordinates MCU package replacement on %s', async outcome => {
    const { WsCtor, getSocket, sentEnvelopes } = createFakeLocalEngineWs();
    const client = new LocalEngineClient({ clientId: 'hil-packages', WebSocketImpl: WsCtor });
    const spawn = { position: { x: 1, y: 2, z: 0.12 }, yawRad: 0.5 };
    const live = { position: { x: 7, y: 8, z: 0.14 }, yawRad: 1.5 };
    const bridge = new LocalEngineBridge({ localEngine: client, resolveSpawnPose: () => spawn, resolveLivePose: () => live });
    bridge.bind();
    const commands = () => sentEnvelopes.filter(e => /mcu\.(start|stop)Hil/.test(e.type)).map(e => e.type);
    try {
      await client.connectToPort(18740);
      useAppStore.setState({
        screen: 'arena', selectedProfileId: 'wheel_leg', selectedTeam: 'red', selectedRobotId: 3, controlSource: 'mcu',
      });
      await vi.waitFor(() => expect(useAppStore.getState().mcuRuntime.phase).toBe('running'));
      await bridge.updateMcuPackage('tunnel_sentry', async () => {});
      expect(commands()).toEqual(['mcu.startHil']);
      if (outcome === 'stop failed') {
        vi.spyOn(client, 'mcuStopHil').mockRejectedValueOnce(new Error('stop failed'));
        const publish = vi.fn();
        await expect(bridge.updateMcuPackage('wheel_leg', publish)).rejects.toThrow('stop failed');
        expect(publish).not.toHaveBeenCalled();
        expect(bridge.isMcuHilActive()).toBe(true);
        expect(commands()).toEqual(['mcu.startHil']);
        return;
      }
      const change = bridge.updateMcuPackage('wheel_leg', async () => {
        expect(commands()).toEqual(['mcu.startHil', 'mcu.stopHil']);
        expect(bridge.isMcuHilActive()).toBe(false);
        bridge.reconcileMcuHilLifecycle();
        expect(commands()).toHaveLength(2);
        if (outcome === 'lease loss') {
          getSocket()!.emitServer('control.leaseChanged', {
            ...client.getControlLease(), isSelfActiveController: false, leaseEpoch: 2,
          });
          throw new Error('lease loss');
        }
        if (outcome === 'seat switch') useAppStore.getState().setSelectedRobotId(4);
        if (outcome === 'body only') {
          const state = useAppStore.getState();
          const robot = state.robotCatalog.find(item => item.profileId === state.selectedProfileId)!;
          state.registerCustomRobot({ ...robot, local: undefined });
        }
        if (outcome === 'rollback') throw new Error('rollback');
      });
      if (outcome === 'success' || outcome === 'seat switch' || outcome === 'body only') await change;
      else await expect(change).rejects.toThrow(outcome);
      if (outcome === 'body only') {
        expect(useAppStore.getState()).toMatchObject({
          controlSource: 'direct', mcuRuntime: { phase: 'idle' }, mcuBoards: [], perfStats: { localRobotTimeScale: 1 },
        });
      }
      if (outcome === 'lease loss' || outcome === 'body only') {
        expect(bridge.isMcuHilActive()).toBe(false);
        expect(commands()).toEqual(['mcu.startHil', 'mcu.stopHil']);
      } else {
        await vi.waitFor(() => expect(useAppStore.getState().mcuRuntime.phase).toBe('running'));
        expect(commands()).toEqual(['mcu.startHil', 'mcu.stopHil', 'mcu.startHil']);
        const starts = sentEnvelopes.filter(e => e.type === 'mcu.startHil');
        const expected = outcome === 'seat switch' ? spawn : live;
        expect(starts[0].payload).toMatchObject({ spawnPosition: spawn.position, spawnYawRad: spawn.yawRad });
        expect(starts[1].payload).toMatchObject({ spawnPosition: expected.position, spawnYawRad: expected.yawRad });
      }
    } finally {
      bridge.dispose();
      client.disconnect();
    }
  });

  it('retains the pending seat across a late stop and stops it when leaving the arena', async () => {
    const { WsCtor, getSocket, sentEnvelopes } = createFakeLocalEngineWs();
    const client = new LocalEngineClient({ clientId: 'hil-swap', WebSocketImpl: WsCtor });
    const bridge = new LocalEngineBridge({ localEngine: client });
    bridge.bind();
    try {
      await client.connectToPort(18740);
      useAppStore.setState({ screen: 'arena', selectedTeam: 'red', selectedRobotId: 3, controlSource: 'mcu' });
      await vi.waitFor(() => expect(useAppStore.getState().mcuRuntime.phase).toBe('running'));
      useAppStore.getState().setControlSource('direct');
      useAppStore.getState().setControlSource('mcu');
      useAppStore.getState().setSelectedRobotId(4);
      await vi.waitFor(() => expect(useAppStore.getState().mcuRuntime.phase).toBe('running'));
      getSocket()!.emitServer('mcu.hilStatus', {
        running: false, phase: 'idle', robotId: 3, arenaId: 'rmuc2027_7v7', profileId: 'wheel_leg', boards: [],
      });
      expect(bridge.isMcuHilActive()).toBe(true);
      expect(useAppStore.getState().mcuRuntime.phase).toBe('running');
      useAppStore.getState().setScreen('menu');
      expect(sentEnvelopes.filter((e) => e.type === 'mcu.stopHil').map((e) => e.payload.reason))
        .toEqual(['switched-to-direct', 'left-arena']);
      expect(bridge.isMcuHilActive()).toBe(false);
    } finally {
      bridge.dispose();
      client.disconnect();
    }
  });

  it('forwards supplyVoltage and wheelFriction via mcu.startHil and keeps HIL live while changing rendering devices', async () => {
    const { WsCtor, sentEnvelopes } = createFakeLocalEngineWs();
    const client = new LocalEngineClient({ clientId: 'cfg-cli', WebSocketImpl: WsCtor });
    const bridge = new LocalEngineBridge({ localEngine: client });
    bridge.bind();

    const st = useAppStore.getState();
    st.setScreen('arena');
    st.setArenaId('rmuc2027_7v7');
    st.setSelectedTeam('red');
    st.setSelectedRobotId(3);
    st.setSelectedProfileId('wheel_leg');

    // Configure supply voltage prior to connecting -> included on initial mcu.startHil
    bridge.setMcuSupplyVoltage(24.0);
    expect(bridge.getMcuSupplyVoltage()).toBe(24.0);

    await client.connectToPort(18740);
    await new Promise((r) => setTimeout(r, 20));

    useAppStore.getState().setControlSource('mcu');
    await new Promise((r) => setTimeout(r, 20));

    const startsAfterBoot = sentEnvelopes.filter((e) => e.type === 'mcu.startHil');
    expect(startsAfterBoot).toHaveLength(1);
    expect(startsAfterBoot[0].payload).toMatchObject({
      supplyVoltage: 24.0,
      publishHz: 60,
    });

    // Updating electrical, power, and ballistic params while HIL is active pushes live `mcu.updateConfig`
    // in place with ZERO QEMU/MuJoCo cold reboot (`mcu.startHil` count remains 1)!
    bridge.setMcuElectricalConfig(
      {
        supplyVoltageV: 21.6,
        batteryResistanceMilliOhm: 65,
        wheelFriction: 1.45,
        chassisUnlimitedPower: true,
        superCapEnabled: false,
        muzzleSpeedRangeMps: 1.2,
        ballisticDispersionDistM: 8,
      },
      { debounceMs: 0 },
    );
    await new Promise((r) => setTimeout(r, 20));

    const startsAfterTune = sentEnvelopes.filter((e) => e.type === 'mcu.startHil');
    expect(startsAfterTune).toHaveLength(1);
    const liveConfigUpdates = sentEnvelopes.filter((e) => e.type === 'mcu.updateConfig');
    expect(liveConfigUpdates).toHaveLength(1);
    expect(liveConfigUpdates[0].id).toBeUndefined();
    expect(liveConfigUpdates[0].payload).toMatchObject({
      supplyVoltage: 21.6,
      batteryResistanceMilliOhm: 65,
      wheelFriction: 1.45,
      chassisUnlimitedPower: true,
      superCapEnabled: false,
      muzzleSpeedRangeMps: 1.2,
      ballisticDispersionDistM: 8,
    });

    // The viewport owns the v2 ticket and physical size. Changing its GPU must
    // neither relaunch the simulation nor stop/start a renderer from the MCU path.
    useAppStore.getState().patchCapabilities({
      canUseNativeRender: true,
      availableRenderBackends: ['three-webgpu', 'three-webgl2', 'render-shm'],
    });
    const configure = vi.spyOn(client, 'configureRender');
    await bridge.switchRenderBackend('render-shm');
    expect(useAppStore.getState().renderStarting).toBe(true);
    expect(useAppStore.getState().activeRenderBackendId).toBe('render-shm');
    st.patchRenderQuality({ selectedAdapterId: 'metal:987654321' });
    expect(useAppStore.getState().renderContextRevision).toBe(1);
    expect(configure).not.toHaveBeenCalled();
    expect(bridge.isMcuHilActive()).toBe(true);
    expect(sentEnvelopes.filter((e) => e.type === 'mcu.startHil')).toHaveLength(1);
    expect(sentEnvelopes.filter((e) => e.type === 'mcu.stopHil')).toHaveLength(0);
    await bridge.switchRenderBackend('three-webgl2');
    expect(useAppStore.getState().renderStarting).toBe(false);
    expect(useAppStore.getState().activeRenderBackendId).toBe('three-webgl2');
    bridge.dispose();
    client.disconnect();
  });

  it('rebuilds native sessions only for a changed hardware ID or automatic selection, isolated from desktop power hints', async () => {
    const { WsCtor } = createFakeLocalEngineWs();
    const client = new LocalEngineClient({ clientId: 'gpu-cli', WebSocketImpl: WsCtor });
    const shell = new PlatformShellAdapter(() => ({ isElectron: true }));
    const bridge = new LocalEngineBridge({ localEngine: client, shell });
    bridge.bind();
    try {
      const state = useAppStore.getState;
      await client.connectToPort(18740);
      state().patchCapabilities({
        isElectronShell: true, canUseNativeRender: true,
        availableRenderBackends: ['three-webgpu', 'three-webgl2', 'render-shm'],
      });
      const configure = vi.spyOn(client, 'configureRender');
      state().patchRenderQuality({ selectedAdapterId: 'dxgi:80' });
      expect(state().renderContextRevision).toBe(0);
      await bridge.switchRenderBackend('render-shm');
      expect(state().activeRenderBackendId).toBe('render-shm');
      state().setRenderStarting(false);
      state().patchRenderQuality({ selectedAdapterId: 'dxgi:101' });
      expect(state().renderContextRevision).toBe(1);
      state().setRenderQuality({ ...state().renderQuality, selectedAdapterId: 'dxgi:101' });
      expect(state().renderContextRevision).toBe(1);
      state().patchRenderQuality({ selectedAdapterId: null });
      expect(state().renderContextRevision).toBe(2);
      expect(configure).not.toHaveBeenCalled();
      state().setAvailableGpus([{ id: 'dxgi:80', name: 'Intel', vendor: 'Intel', kind: 'integrated' }]);
      state().clearLocalEngineConnection();
      expect(state().availableGpus).toEqual([]);
    } finally {
      bridge.dispose();
      client.disconnect();
    }
  });
});

describe('ArenaViewportController MCU HIL Consumption, Slowdown Banner & MID-360 Push', () => {
  beforeEach(() => {
    useAppStore.getState().resetStore();
  });

  it('applies authoritative mcu.hilPose/shots, isolates local direct-drive, keeps pointer capture in MCU-only matches, feeds perfStats RTF, and pushes MID-360 frames', async () => {
    const { WsCtor, sentEnvelopes, getSocket } = createFakeLocalEngineWs();
    const client = new LocalEngineClient({ clientId: 'vp-cli', WebSocketImpl: WsCtor });
    const runtime = new SimMasterRuntime({
      localEngine: client,
      enableWasmWorker: false,
      registerGlobalDiag: false,
    });
    runtime.engineBridge.bind();

    const st = useAppStore.getState();
    st.setScreen('arena');
    st.setArenaId('lab_flat');
    st.setSelectedTeam('red');
    st.setSelectedRobotId(3);
    st.setSelectedProfileId('wheel_leg');
    st.patchLobbyRules({ allowDirectControl: false });

    await runtime.session.startArena('lab_flat', 'default_studio', 'wheel_leg', 3, 1);
    await client.connectToPort(18740);
    await new Promise((r) => setTimeout(r, 20));

    useAppStore.getState().setControlSource('mcu');
    useAppStore.getState().patchSensorsStatus({ enabled: true });

    const renderedFrames: RenderFrameState[] = [];
    const fakeBackend: IRenderBackend = {
      id: 'three-webgl2',
      init: async () => {},
      loadArena: async () => {},
      ensureRobotModel: async () => {},
      setQuality: () => {},
      resize: () => {},
      render: (frame) => {
        renderedFrames.push(frame);
      },
      getIndustrialCameraSource: () => null,
      getStats: () => ({
        backendId: 'three-webgl2',
        backendBadge: 'WebGL2',
        gpuName: 'MockGPU',
        fps: 60,
        frameTimeMs: 16.6,
        drawCalls: 10,
        triangles: 1000,
        activeArenaId: 'lab_flat',
      }),
      dispose: () => {},
    };

    const adapter = new InputAdapter({
      initialCameraMode: 1,
      isLoggedInPlayer: true,
      robotActiveOnline: true,
      allowDirectDrive: false, // MCU-only match rule!
    });

    const fakeCanvas = {
      width: 1280,
      height: 720,
      getBoundingClientRect: () => ({ width: 1280, height: 720 }),
    } as unknown as HTMLCanvasElement;

    const ctrl = new ArenaViewportController(
      {},
      { runtime, backendFactory: () => fakeBackend, now: () => 1000 },
    );
    ctrl.mount(fakeCanvas, 'three-webgl2', adapter);
    await new Promise((r) => setTimeout(r, 30));

    // Even though lobbyRules.allowDirectControl === false, MCU mode keeps mouse/pointer capture functional!
    expect(adapter.canDriveRobot()).toBe(true);

    // Emit authoritative mcu.hilPose with slow RTF (0.72x) and 1 projectile shot
    const hilPose: McuHilPosePayload = {
      running: true,
      robotId: 3,
      profileId: 'wheel_leg',
      arenaId: 'lab_flat',
      simTimeSec: 5.0,
      mcuTimeUs: 5_000_000,
      localRobotTimeScale: 0.72,
      position: { x: 2.75, y: -1.25, z: 0.24 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: { x: 0.8, y: 0.1, z: 0 },
      angularVelocity: { x: 0, y: 0, z: 0.3 },
      gimbalYawRad: 0.65,
      gimbalPitchRad: -0.12,
      joints: { yaw_joint: 0.65, pitch_joint: 0.12, wheel_l: 3.14 },
      isGrounded: true,
      physicsStepMs: 1.4,
      cpuLoadPct: 48,
      memoryMb: 210,
      circuitBreakerTrips: 0,
      boards: [],
      shots: [{ speedMps: Math.hypot(24, 1), origin: { x: 2.9, y: -1.25, z: 0.45 }, velocity: { x: 24, y: 0, z: 1 } }],
    };
    getSocket()!.emitServer('mcu.hilPose', { ...hilPose, backend: 'qemu', robotId: 4 });
    expect(client.getLatestMcuHilPose()).toBeNull();
    getSocket()!.emitServer('mcu.hilPose', { ...hilPose, backend: 'qemu' });

    // Shot was immediately spawned into BallisticsEngine
    expect(runtime.session.getBallisticsEngine().activeProjectiles.length).toBeGreaterThanOrEqual(1);

    // Step frame with WASD held: local WASM direct-drive is isolated, HIL pose is rendered authoritatively
    adapter.injectKeyDown('KeyW');
    adapter.injectKeyDown('KeyF');
    ctrl.stepFrameTick(1200);

    const lastFrame = renderedFrames[renderedFrames.length - 1];
    expect(lastFrame).toBeDefined();
    const localRendered = lastFrame.robots.find((r) => r.robotId === 3);
    expect(localRendered?.position).toEqual({ x: 2.75, y: -1.25, z: 0.24 });
    expect(localRendered?.gimbalYawRad).toBeCloseTo(0.65, 5);
    expect(localRendered?.joints.wheel_l).toBeCloseTo(3.14, 5);

    // MCU RTF 0.72x fed into perfStats and triggers slowdown banner (< 0.95)
    const perfSlow = useAppStore.getState().perfStats;
    expect(perfSlow.engineBackend).toBe('local-native-mujoco');
    expect(perfSlow.localRobotTimeScale).toBeCloseTo(0.72, 5);
    expect(perfSlow.isLocalSlowdownActive).toBe(true);

    // Recover RTF to 0.99x -> clears slowdown banner
    getSocket()!.emitServer('mcu.hilPose', { ...hilPose, localRobotTimeScale: 0.99, shots: null });
    ctrl.stepFrameTick(1260);
    expect(useAppStore.getState().perfStats.isLocalSlowdownActive).toBe(false);
    expect(useAppStore.getState().perfStats.localRobotTimeScale).toBeCloseTo(0.99, 5);

    // Direct sim.input was NEVER sent in MCU mode; instead mcu.vt13 carried KeyW | KeyF!
    expect(sentEnvelopes.filter((e) => e.type === 'sim.input')).toHaveLength(0);
    const vt13Msgs = sentEnvelopes.filter((e) => e.type === 'mcu.vt13');
    expect(vt13Msgs.length).toBeGreaterThanOrEqual(1);
    expect((vt13Msgs[0].payload.keys as number) & (0x0001 | 0x0200)).toBe(0x0001 | 0x0200);

    // Camera and MID-360 have independent switches. Enabling only the camera
    // must not generate a 96-ray scan or queue IMU uploads on the engine WS.
    expect(sentEnvelopes.filter((e) => e.type === 'sensors.mid360Frame')).toHaveLength(0);
    useAppStore.getState().patchSensorsStatus({ enabled: false, mid360UdpEnabled: true });
    ctrl.stepFrameTick(1400);
    ctrl.stepFrameTick(1420);
    useAppStore.getState().patchSensorsStatus({ mid360UdpEnabled: false });
    ctrl.stepFrameTick(1600);
    const mid360Msgs = sentEnvelopes.filter((e) => e.type === 'sensors.mid360Frame');
    expect(mid360Msgs).toHaveLength(0);

    ctrl.dispose();
    runtime.engineBridge.dispose();
    runtime.session.dispose();
    client.disconnect();
  });

  it('aligns continuous mcu.vt13 motion to official 14 ms rate with mouse accumulation, flushes discrete edges immediately, and drops backpressured periodic syncs', async () => {
    const { WsCtor, sentEnvelopes, getSocket } = createFakeLocalEngineWs();
    const client = new LocalEngineClient({ clientId: 'vt13-rate-cli', WebSocketImpl: WsCtor });
    const runtime = new SimMasterRuntime({ localEngine: client });
    runtime.engineBridge.bind();

    const st = useAppStore.getState();
    st.setScreen('arena');
    st.setArenaId('lab_flat');
    st.setSelectedTeam('red');
    st.setSelectedRobotId(3);
    st.setSelectedProfileId('wheel_leg');

    await client.connectToPort(18740);
    await new Promise((r) => setTimeout(r, 20));
    useAppStore.getState().setControlSource('mcu');
    await new Promise((r) => setTimeout(r, 20));

    const fakeBackend: IRenderBackend = {
      id: 'three-webgl2',
      init: async () => {},
      loadArena: async () => {},
      ensureRobotModel: async () => {},
      setQuality: () => {},
      resize: () => {},
      render: () => {},
      getIndustrialCameraSource: () => null,
      getStats: () => ({
        backendId: 'three-webgl2',
        backendBadge: 'WebGL2',
        gpuName: 'MockGPU',
        fps: 240,
        frameTimeMs: 4.1,
        drawCalls: 1,
        triangles: 10,
        activeArenaId: 'lab_flat',
      }),
      dispose: () => {},
    };
    const adapter = new InputAdapter({
      initialCameraMode: 1,
      isLoggedInPlayer: true,
      robotActiveOnline: true,
      allowDirectDrive: true,
    });
    const fakeCanvas = {
      width: 1280,
      height: 720,
      getBoundingClientRect: () => ({ width: 1280, height: 720 }),
    } as unknown as HTMLCanvasElement;

    const ctrl = new ArenaViewportController(
      {},
      { runtime, backendFactory: () => fakeBackend, now: () => 1000 },
    );
    ctrl.mount(fakeCanvas, 'three-webgl2', adapter);
    await new Promise((r) => setTimeout(r, 20));
    sentEnvelopes.length = 0;

    // Initial discrete state flushes at t=1000.
    ctrl.stepFrameTick(1000);
    expect(sentEnvelopes.filter((e) => e.type === 'mcu.vt13')).toHaveLength(1);

    // Rapid 250 Hz (4 ms) mouse updates within 14 ms window accumulate without flooding WS.
    adapter.injectMouseDelta(5, -2);
    ctrl.stepFrameTick(1004);
    adapter.injectMouseDelta(5, -2);
    ctrl.stepFrameTick(1008);
    adapter.injectMouseDelta(5, -2);
    ctrl.stepFrameTick(1012);
    expect(sentEnvelopes.filter((e) => e.type === 'mcu.vt13')).toHaveLength(1);

    // At >= 14 ms elapsed, all 3 accumulated mouse deltas flush in one frame.
    ctrl.stepFrameTick(1015);
    const vt13After14 = sentEnvelopes.filter((e) => e.type === 'mcu.vt13');
    expect(vt13After14).toHaveLength(2);
    expect(vt13After14[1].payload.mouseX as number).toBeGreaterThanOrEqual(15);
    expect(Math.abs(vt13After14[1].payload.mouseY as number)).toBeGreaterThanOrEqual(6);

    // Discrete key edge flushes immediately (< 14 ms) along with any pending mouse delta.
    adapter.injectMouseDelta(4, 0);
    adapter.injectKeyDown('KeyW');
    ctrl.stepFrameTick(1019);
    const vt13AfterKey = sentEnvelopes.filter((e) => e.type === 'mcu.vt13');
    expect(vt13AfterKey).toHaveLength(3);
    expect((vt13AfterKey[2].payload.keys as number) & 0x0001).toBe(0x0001);
    expect(vt13AfterKey[2].payload.mouseX as number).toBeGreaterThan(0);

    // Backpressure: >64 KiB buffered drops periodic prop/remote syncs while preserving VT13.
    getSocket()!.bufferedAmount = 128 * 1024;
    expect(client.sendPropSync({ redBaseOpening: 0.4 })).toBe(false);
    expect(client.sendRemotePoses({ robots: [] })).toBe(false);
    expect(client.sendVt13(mapVt13ControlStateToPayload(DEFAULT_VT13_STATE))).toBe(true);
    getSocket()!.bufferedAmount = 0;

    ctrl.dispose();
    runtime.engineBridge.dispose();
    runtime.session.dispose();
    client.disconnect();
  });
});
