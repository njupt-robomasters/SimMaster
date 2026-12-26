import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WEB_CAPABILITIES,
  LOCAL_ENGINE_PROTOCOL_VERSION,
  type EngineWelcomePayload,
} from '@/contracts';
import {
  LocalEngineClient,
  MCU_LONG_REQUEST_TIMEOUT_MS,
  SMIC_CODEC,
  SMLD_FLAGS,
  buildDesktopLaunchUri,
  decodeSmicHeader,
  decodeSmldHeader,
  encodeSmicFrame,
  encodeSmldFrame,
  type EngineWebSocketLike,
  type InboundNetRelayEvent,
  type McuHilPosePayload,
  type McuHilStatusPayload,
} from '../LocalEngineClient';
import { bytesToBase64 } from '@/identity/cryptoPrimitives';
import {
  LanWsClient,
  buildLanWsUrl,
  decodeLanChannelFrame,
  encodeLanChannelFrame,
} from '../LanWsClient';
import { APP_VERSION, encodeEnvelope } from '../ProtoCodec';

describe('LocalEngineClient & SMIC framing', () => {
  it('encodes and decodes 32-byte little-endian SMIC binary frames accurately', () => {
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9]);
    const frame = encodeSmicFrame(SMIC_CODEC.Mjpeg, 1280, 720, 1234567890123n, 42, jpegBytes);
    const header = decodeSmicHeader(frame);

    expect(header).not.toBeNull();
    expect(header?.codec).toBe(1);
    expect(header?.width).toBe(1280);
    expect(header?.height).toBe(720);
    expect(header?.timestampNs).toBe(1234567890123n);
    expect(header?.seq).toBe(42);
    expect(header?.payloadLength).toBe(jpegBytes.byteLength);
  });

  it('auto-probes 127.0.0.1:18740..18744, completes handshake, takeover, SMIC, LAN toggle, SimRender, logs, and relay', async () => {
    const sentMessages: Array<string | Uint8Array> = [];

    class FakeEngineWs implements EngineWebSocketLike {
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;

      constructor(url: string) {
        // Only port 18742 responds to verify auto-probing across 18740..18744.
        if (!url.includes(':18742/')) {
          queueMicrotask(() => {
            this.readyState = 3;
            this.onerror?.({});
          });
          return;
        }
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
        });
      }

      send(data: string | Uint8Array | ArrayBuffer): void {
        if (typeof data !== 'string') {
          sentMessages.push(data instanceof Uint8Array ? data : new Uint8Array(data));
          return;
        }
        sentMessages.push(data);
        const req = JSON.parse(data) as { id?: string; type: string; payload: Record<string, unknown> };

        if (req.type === 'engine.hello') {
          expect(req.payload.protocolVersion).toBe(LOCAL_ENGINE_PROTOCOL_VERSION);
          expect(req.payload.appVersion).toBe(APP_VERSION);
          const welcome: EngineWelcomePayload = {
            protocolVersion: LOCAL_ENGINE_PROTOCOL_VERSION,
            engineVersion: APP_VERSION,
            enginePid: 9912,
            osPlatform: 'windows',
            capabilities: {
              ...DEFAULT_WEB_CAPABILITIES,
              localEngineConnected: true,
              canRunRenodeMcu: true,
              canBridgeWslSensors: true,
              canOfflineLanMdns: true,
              canHostLanWebServer: true,
              canUseNativeSimRender: true,
            },
            lease: {
              activeControllerClientId: 'other-client',
              activeControllerKind: 'electron',
              activeControllerLabel: 'SimMaster Desktop',
              isSelfActiveController: false,
              connectedClientsCount: 2,
              leaseEpoch: 1,
            },
            gpus: [],
            lanWebServer: { enabled: false, port: 18090, urls: [], connectedClients: 0 },
            simRender: {
              available: true,
              running: false,
              shmName: 'SimRenderShm',
              width: 1920,
              height: 1080,
              backendName: 'SimRender · D3D12',
              activeGpu: 'RTX 4070',
            },
            sensors: {
              enabled: false,
              usbipPort: 3240,
              usbipListening: false,
              cameraMode: 'uvc-mjpeg',
              cameraWidth: 1280,
              cameraHeight: 720,
              cameraFps: 60,
              cameraSource: 'threejs-stream',
              cameraBandwidthMbps: 0,
              cdcSerialAttached: false,
              mid360UdpEnabled: false,
              mid360TargetHost: '127.0.0.1',
              mid360TargetPort: 56301,
              mid360PointsPerSec: 0,
              selectedWslDistro: 'Ubuntu-22.04',
              availableWslDistros: ['Ubuntu-22.04'],
              lastError: null,
            },
            mcuBoards: [],
          };
          queueMicrotask(() => {
            this.onmessage?.({ data: JSON.stringify({ id: req.id, type: 'engine.welcome', payload: welcome }) });
          });
        } else if (req.type === 'control.takeover') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                id: req.id,
                type: 'control.leaseChanged',
                payload: {
                  activeControllerClientId: req.payload.clientId,
                  activeControllerKind: 'browser',
                  activeControllerLabel: 'Browser · Chrome',
                  isSelfActiveController: true,
                  connectedClientsCount: 2,
                  leaseEpoch: 2,
                },
              }),
            });
          });
        } else if (req.type === 'lan.webServerToggle') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                id: req.id,
                type: 'lan.webserver.status',
                payload: {
                  enabled: true,
                  port: 18090,
                  urls: ['http://192.168.1.50:18090'],
                  connectedClients: 0,
                },
              }),
            });
          });
        } else if (req.type === 'render.simRenderConfigure') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                id: req.id,
                type: 'simrender.status',
                payload: {
                  available: true,
                  running: true,
                  shmName: 'SimRenderShm',
                  width: 1920,
                  height: 1080,
                  backendName: 'SimRender · D3D12',
                  activeGpu: 'RTX 4070',
                },
              }),
            });
          });
        } else if (req.type === 'logs.bundleRequest') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                id: req.id,
                type: 'logs.bundle',
                payload: {
                  engineLogText: '[INFO] engine ok',
                  renodeLogText: '[INFO] renode ok',
                  simRenderLogText: '[INFO] simrender ok',
                  generatedAtIso: '2026-12-25T18:00:00Z',
                },
              }),
            });
          });
        }
      }

      close(): void {
        this.readyState = 3;
      }
    }

    const client = new LocalEngineClient({
      clientId: 'browser-tab-1',
      WebSocketImpl: FakeEngineWs,
      probeTimeoutMs: 500,
    });

    const welcome = await client.probeAndConnect();
    expect(welcome).not.toBeNull();
    expect(client.getSnapshot().connectedPort).toBe(18742);
    expect(client.getCapabilities().canRunRenodeMcu).toBe(true);
    expect(client.getControlLease().isSelfActiveController).toBe(false);

    const lease = await client.requestTakeover('user_clicked_takeover');
    expect(lease.isSelfActiveController).toBe(true);
    expect(lease.leaseEpoch).toBe(2);

    const lanStatus = await client.toggleLanWebServer(true, 18090);
    expect(lanStatus.enabled).toBe(true);
    expect(lanStatus.urls).toContain('http://192.168.1.50:18090');

    const srStatus = await client.configureSimRender({ enabled: true, width: 1920, height: 1080 });
    expect(srStatus.running).toBe(true);

    const logs = await client.requestLogsBundle();
    expect(logs.engineLogText).toContain('engine ok');

    const smic = encodeSmicFrame(SMIC_CODEC.Mjpeg, 640, 480, 1000n, 1, new Uint8Array([1, 2, 3]));
    expect(client.sendSmicFrame(smic)).toBe(true);
    expect(client.relayWebRtcFrame('peer-9', 2, new Uint8Array([9, 8, 7]))).toBe(true);

    const uri = buildDesktopLaunchUri('http://192.168.1.50:18080/lobby');
    expect(uri).toBe('simmaster://launch?returnUrl=http%3A%2F%2F192.168.1.50%3A18080%2Flobby');

    client.disconnect();
    expect(client.isConnected()).toBe(false);
  });

  it('keeps pure web startup silent probe clean (0 attempts on remote host, 1 attempt on localhost:18740, full scan on Electron or manual-full)', async () => {
    const attemptedUrls: string[] = [];

    class AlwaysRefusedWs implements EngineWebSocketLike {
      readyState = 3;
      binaryType = 'arraybuffer';
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;

      constructor(url: string) {
        attemptedUrls.push(url);
        queueMicrotask(() => {
          this.onerror?.({});
        });
      }
      send(): void {}
      close(): void {}
    }

    // 1) Pure browser on public remote origin -> 0 WebSocket connection attempts!
    const remoteBrowser = new LocalEngineClient({
      clientKind: 'browser',
      WebSocketImpl: AlwaysRefusedWs,
      probeTimeoutMs: 250,
    });
    expect(
      await remoteBrowser.probeAndConnect({ mode: 'auto-silent', pageHostname: 'simmaster.pages.dev' }),
    ).toBeNull();
    expect(attemptedUrls).toHaveLength(0);

    // 2) Pure browser on localhost -> tries ONLY default port 18740 ONCE (even if called twice!)
    const localBrowser = new LocalEngineClient({
      clientKind: 'browser',
      WebSocketImpl: AlwaysRefusedWs,
      probeTimeoutMs: 250,
    });
    expect(
      await localBrowser.probeAndConnect({ mode: 'auto-silent', pageHostname: 'localhost' }),
    ).toBeNull();
    expect(
      await localBrowser.probeAndConnect({ mode: 'auto-silent', pageHostname: 'localhost' }),
    ).toBeNull();
    expect(attemptedUrls).toEqual(['ws://127.0.0.1:18740/ws']);

    // 3) Manual user click ('manual-full') scans all 5 ports 18740..18744
    attemptedUrls.length = 0;
    expect(
      await localBrowser.probeAndConnect({ mode: 'manual-full', pageHostname: 'simmaster.pages.dev' }),
    ).toBeNull();
    expect(attemptedUrls).toEqual([
      'ws://127.0.0.1:18740/ws',
      'ws://127.0.0.1:18741/ws',
      'ws://127.0.0.1:18742/ws',
      'ws://127.0.0.1:18743/ws',
      'ws://127.0.0.1:18744/ws',
    ]);

    // 4) Electron desktop shell auto-silent scans all 5 ports
    attemptedUrls.length = 0;
    const electronClient = new LocalEngineClient({
      clientKind: 'electron',
      WebSocketImpl: AlwaysRefusedWs,
      probeTimeoutMs: 250,
    });
    expect(await electronClient.probeAndConnect({ mode: 'auto-silent' })).toBeNull();
    expect(attemptedUrls).toHaveLength(5);
  });

  it('handles canonical backend WS events (engine.statePush, net.relayFrame, control.leaseChanged, mcu.hilStatus, mcu.hilPose) and ignores legacy aliases', async () => {
    let activeSocket: FakePushWs | null = null;

    class FakePushWs implements EngineWebSocketLike {
      readyState = 0;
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
        const req = JSON.parse(data) as { id?: string; type: string };
        if (req.type === 'engine.hello') {
          queueMicrotask(() => {
            this.emitServer(
              'engine.welcome',
              {
                protocolVersion: LOCAL_ENGINE_PROTOCOL_VERSION,
                engineVersion: APP_VERSION,
                enginePid: 1234,
                osPlatform: 'windows',
                capabilities: { ...DEFAULT_WEB_CAPABILITIES, localEngineConnected: true },
                lease: {
                  activeControllerClientId: 'cli-push',
                  activeControllerKind: 'browser',
                  activeControllerLabel: 'Browser',
                  isSelfActiveController: true,
                  connectedClientsCount: 1,
                  leaseEpoch: 1,
                },
                gpus: [],
                lanWebServer: { enabled: false, port: 18088, urls: [], connectedClients: 0 },
                simRender: {
                  available: false,
                  running: false,
                  shmName: '',
                  width: 0,
                  height: 0,
                  backendName: 'SimRender',
                  activeGpu: '',
                },
                sensors: {
                  enabled: false,
                  usbipPort: 3240,
                  usbipListening: false,
                  cameraMode: 'uvc-mjpeg',
                  cameraWidth: 1280,
                  cameraHeight: 720,
                  cameraFps: 60,
                  cameraSource: 'threejs-stream',
                  cameraBandwidthMbps: 0,
                  cdcSerialAttached: false,
                  mid360UdpEnabled: false,
                  mid360TargetHost: '127.0.0.1',
                  mid360TargetPort: 56301,
                  mid360PointsPerSec: 0,
                  selectedWslDistro: 'Ubuntu',
                  availableWslDistros: ['Ubuntu'],
                  lastError: null,
                },
                mcuBoards: [],
              } satisfies EngineWelcomePayload,
              req.id,
            );
          });
        }
      }

      close(): void {
        this.readyState = 3;
      }
    }

    const client = new LocalEngineClient({
      clientId: 'cli-push',
      WebSocketImpl: FakePushWs,
    });

    const statePushes: Array<{ lanPort?: number; boardCount?: number }> = [];
    const relayEvents: InboundNetRelayEvent[] = [];
    const hilStatuses: McuHilStatusPayload[] = [];
    const hilPoses: McuHilPosePayload[] = [];

    client.onStatePush((push) => {
      statePushes.push({
        lanPort: push.lanWebServer?.port,
        boardCount: push.mcuBoards?.length,
      });
    });
    client.onNetRelay((ev) => relayEvents.push(ev));
    client.onMcuHilStatus((st) => hilStatuses.push(st));
    client.onMcuHilPose((pose) => hilPoses.push(pose));

    await client.connectToPort(18740);
    expect(activeSocket).not.toBeNull();

    // 1. Canonical "engine.statePush" works; removed legacy alias "engine.state" is ignored
    activeSocket!.emitServer('engine.statePush', {
      lanWebServer: { enabled: true, port: 18088, urls: ['http://192.168.1.2:18088'], connectedClients: 1 },
    });
    activeSocket!.emitServer('engine.statePush', {
      mcuBoards: [
        {
          boardId: 'chassis',
          boardName: 'Chassis C',
          role: 'f407',
          firmwarePath: 'chassis.elf',
          running: true,
          simSpeedRatio: 0.98,
          mips: 45,
          gdbPort: 3333,
          gdbConnected: false,
          canTxRateHz: 500,
          canRxRateHz: 500,
          uartTxBytes: 0,
          uartRxBytes: 0,
          faultText: null,
        },
      ],
    });
    activeSocket!.emitServer('engine.state', { mcuBoards: [] });
    expect(statePushes).toHaveLength(2);
    expect(client.getSnapshot().lanWebServer?.enabled).toBe(true);
    expect(client.getSnapshot().mcuBoards).toHaveLength(1);

    // 2. Canonical "net.relayFrame" works; removed legacy alias "net.relay" is ignored
    activeSocket!.emitServer('net.relayFrame', {
      peerId: 'peer-a',
      channel: 1,
      dataBase64: bytesToBase64(new Uint8Array([1, 2, 3])),
    });
    activeSocket!.emitServer('net.relay', {
      peerId: 'peer-b',
      channel: 2,
      dataBase64: bytesToBase64(new Uint8Array([4, 5])),
    });
    expect(relayEvents).toHaveLength(1);
    expect(relayEvents[0].peerId).toBe('peer-a');
    expect(Array.from(relayEvents[0].data)).toEqual([1, 2, 3]);

    // 3. "control.leaseChanged"
    activeSocket!.emitServer('control.leaseChanged', {
      activeControllerClientId: 'desktop-other',
      activeControllerKind: 'electron',
      activeControllerLabel: 'SimMaster Desktop',
      isSelfActiveController: false,
      connectedClientsCount: 2,
      leaseEpoch: 5,
    });
    expect(client.getControlLease().leaseEpoch).toBe(5);
    expect(client.getControlLease().isSelfActiveController).toBe(false);

    // 4. "mcu.hilStatus"
    const statusPayload: McuHilStatusPayload = {
      running: true,
      arenaId: 'rmuc2027_7v7',
      profileId: 'wheel_leg',
      robotId: 3,
      localRobotTimeScale: 0.94,
      publishHz: 60,
      renodeAvailable: true,
      propJointCount: 4,
      activeRemoteCount: 1,
      boards: [
        {
          boardId: 'gimbal',
          boardName: 'Gimbal C',
          role: 'f407',
          firmwarePath: 'gimbal.elf',
          running: true,
          simSpeedRatio: 0.94,
          mips: 45,
          gdbPort: 0,
          gdbConnected: false,
          canTxRateHz: 1000,
          canRxRateHz: 1000,
          uartTxBytes: 120,
          uartRxBytes: 140,
          faultText: null,
        },
      ],
      error: null,
    };
    activeSocket!.emitServer('mcu.hilStatus', statusPayload);
    expect(hilStatuses).toHaveLength(1);
    expect(hilStatuses[0].running).toBe(true);
    expect(client.getSnapshot().mcuHilStatus?.profileId).toBe('wheel_leg');
    expect(client.getSnapshot().mcuBoards[0]?.boardId).toBe('gimbal');

    // 5. "mcu.hilPose"
    const posePayload: McuHilPosePayload = {
      running: true,
      robotId: 3,
      profileId: 'wheel_leg',
      arenaId: 'rmuc2027_7v7',
      simTimeSec: 12.5,
      mcuTimeUs: 12500000,
      localRobotTimeScale: 0.94,
      position: { x: 1.2, y: -0.5, z: 0.25 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: { x: 0.5, y: 0, z: 0 },
      angularVelocity: { x: 0, y: 0, z: 0.1 },
      gimbalYawRad: 0.4,
      gimbalPitchRad: -0.05,
      joints: { wheel_l: 1.5, wheel_r: 1.5 },
      isGrounded: true,
      physicsStepMs: 0.6,
      cpuLoadPct: 32,
      memoryMb: 180,
      circuitBreakerTrips: 0,
      boards: statusPayload.boards,
      motors: null,
      shots: null,
    };
    activeSocket!.emitServer('mcu.hilPose', posePayload);
    expect(hilPoses).toHaveLength(1);
    expect(hilPoses[0].simTimeSec).toBe(12.5);
    expect(client.getLatestMcuHilPose()?.position.x).toBeCloseTo(1.2, 5);

    client.disconnect();
    expect(client.getLatestMcuHilPose()).toBeNull();
    expect(client.getSnapshot().mcuHilStatus).toBeNull();
    expect(client.getSnapshot().lanWebServer).toBeNull();
    expect(client.getSnapshot().mcuBoards).toEqual([]);
  });

  it('rejects correlated requests on control.rejected without corrupting snapshot and applies correlated sensors/mcu replies to caller state', async () => {
    class FakeFollowerAndSyncWs implements EngineWebSocketLike {
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;

      constructor() {
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
        });
      }

      send(data: string | Uint8Array | ArrayBuffer): void {
        if (typeof data !== 'string') return;
        const req = JSON.parse(data) as { id?: string; type: string };
        if (req.type === 'engine.hello') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                id: req.id,
                type: 'engine.welcome',
                payload: {
                  protocolVersion: LOCAL_ENGINE_PROTOCOL_VERSION,
                  engineVersion: APP_VERSION,
                  enginePid: 777,
                  osPlatform: 'windows',
                  capabilities: { ...DEFAULT_WEB_CAPABILITIES, localEngineConnected: true },
                  lease: {
                    activeControllerClientId: 'other-tab',
                    activeControllerKind: 'browser',
                    activeControllerLabel: 'Other',
                    isSelfActiveController: false,
                    connectedClientsCount: 2,
                    leaseEpoch: 1,
                  },
                  gpus: [],
                  lanWebServer: { enabled: false, port: 0, urls: [], connectedClients: 0 },
                  simRender: {
                    available: false,
                    running: false,
                    shmName: '',
                    width: 0,
                    height: 0,
                    backendName: 'SimRender',
                    activeGpu: '',
                  },
                  sensors: {
                    enabled: false,
                    usbipPort: 0,
                    usbipListening: false,
                    cameraMode: 'uvc-mjpeg',
                    cameraWidth: 1280,
                    cameraHeight: 720,
                    cameraFps: 60,
                    cameraSource: 'threejs-stream',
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
                  mcuBoards: [],
                } satisfies EngineWelcomePayload,
              }),
            });
          });
        } else if (req.type === 'lan.webServerToggle') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                id: req.id,
                type: 'control.rejected',
                payload: {
                  requestType: 'lan.webServerToggle',
                  reason: 'Client is in read-only follower mode.',
                  activeControllerClientId: 'other-tab',
                  leaseEpoch: 1,
                },
              }),
            });
          });
        } else if (req.type === 'sensors.configure') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                id: req.id,
                type: 'sensors.status',
                payload: {
                  enabled: true,
                  usbipPort: 3241,
                  usbipListening: true,
                  cameraMode: 'uvc-mjpeg',
                  cameraWidth: 640,
                  cameraHeight: 480,
                  cameraFps: 60,
                  cameraSource: 'threejs-stream',
                  cameraBandwidthMbps: 0,
                  cdcSerialAttached: false,
                  mid360UdpEnabled: false,
                  mid360TargetHost: '127.0.0.1',
                  mid360TargetPort: 56301,
                  mid360PointsPerSec: 0,
                  selectedWslDistro: 'Ubuntu',
                  availableWslDistros: ['Ubuntu'],
                  lastError: null,
                },
              }),
            });
          });
        }
      }

      close(): void {
        this.readyState = 3;
      }
    }

    const client = new LocalEngineClient({
      clientId: 'follower-1',
      WebSocketImpl: FakeFollowerAndSyncWs,
    });
    const pushedSensors: boolean[] = [];
    client.onStatePush((push) => {
      if (push.sensors) pushedSensors.push(push.sensors.enabled);
    });

    await client.connectToPort(18740);
    await expect(client.toggleLanWebServer(true)).rejects.toThrow(/read-only follower/i);
    // Snapshot lanWebServer must remain intact (NOT overwritten by control.rejected payload)
    expect(client.getSnapshot().lanWebServer?.enabled).toBe(false);

    // Correlated sensors.status reply updates both snapshot and statePushListeners on caller!
    await client.sendRequest('sensors.configure', { enabled: true });
    expect(client.getSnapshot().sensors?.enabled).toBe(true);
    expect(client.getSnapshot().sensors?.usbipPort).toBe(3241);
    expect(pushedSensors).toEqual([true]);

    client.disconnect();
  });

  it('encodes/decodes SMLD frames, enforces 20s timeout for mcu.startHil/mcu.loadFirmware, and exposes typed LAN/WSL/MCU/MID360 helpers', async () => {
    const smld = encodeSmldFrame(
      0,
      987654321n,
      7,
      [
        { x: 1.5, y: -2.0, z: 0.25, reflectivity: 180, tag: 3 },
        { x: 3.0, y: 0.5, z: -0.1, reflectivity: 95, tag: 0 },
      ],
      true,
    );
    const hdr = decodeSmldHeader(smld);
    expect(hdr).not.toBeNull();
    expect(hdr?.flags).toBe(SMLD_FLAGS.XyzReflectivityTag);
    expect(hdr?.sensorIndex).toBe(0);
    expect(hdr?.pointCount).toBe(2);
    expect(hdr?.timestampNs).toBe(987654321n);
    expect(hdr?.seq).toBe(7);
    expect(hdr?.payloadLength).toBe(32);

    const sentJson: Array<Record<string, unknown>> = [];
    const sentBin: Uint8Array[] = [];
    const seenTimeoutMs: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = ((cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      if (typeof ms === 'number') seenTimeoutMs.push(ms);
      return realSetTimeout(cb, ms, ...args);
    }) as typeof setTimeout;
    globalThis.setTimeout = setTimeoutSpy;

    class FakeHelpersWs implements EngineWebSocketLike {
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;

      constructor() {
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
        });
      }

      send(data: string | Uint8Array | ArrayBuffer): void {
        if (typeof data !== 'string') {
          sentBin.push(data instanceof Uint8Array ? data : new Uint8Array(data));
          return;
        }
        const env = JSON.parse(data) as { id?: string; type: string; payload: Record<string, unknown> };
        sentJson.push(env);
        if (env.type === 'engine.hello') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                id: env.id,
                type: 'engine.welcome',
                payload: {
                  protocolVersion: LOCAL_ENGINE_PROTOCOL_VERSION,
                  engineVersion: APP_VERSION,
                  enginePid: 100,
                  osPlatform: 'windows',
                  capabilities: { ...DEFAULT_WEB_CAPABILITIES, localEngineConnected: true, canRunRenodeMcu: true, canBridgeWslSensors: true },
                  lease: {
                    activeControllerClientId: 'helper-cli',
                    activeControllerKind: 'browser',
                    activeControllerLabel: 'Browser',
                    isSelfActiveController: true,
                    connectedClientsCount: 1,
                    leaseEpoch: 1,
                  },
                  gpus: [],
                  lanWebServer: { enabled: false, port: 18088, urls: [], connectedClients: 0 },
                  simRender: { available: false, running: false, shmName: '', width: 0, height: 0, backendName: 'SimRender', activeGpu: '' },
                  sensors: {
                    enabled: false,
                    usbipPort: 0,
                    usbipListening: false,
                    cameraMode: 'uvc-mjpeg',
                    cameraWidth: 1280,
                    cameraHeight: 720,
                    cameraFps: 60,
                    cameraSource: 'threejs-stream',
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
                  mcuBoards: [],
                } satisfies EngineWelcomePayload,
              }),
            });
          });
        } else if (env.type === 'sensors.wslList') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                id: env.id,
                type: 'sensors.wslList',
                payload: { distros: ['Ubuntu-22.04', 'Ubuntu-24.04'], selectedDistro: 'Ubuntu-22.04' },
              }),
            });
          });
        } else if (env.type === 'mcu.startHil') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                id: env.id,
                type: 'mcu.hilStatus',
                payload: {
                  running: true,
                  arenaId: 'lab_flat',
                  profileId: 'wheel_leg',
                  robotId: 3,
                  localRobotTimeScale: 1.0,
                  publishHz: 60,
                  renodeAvailable: true,
                  propJointCount: 0,
                  activeRemoteCount: 0,
                  boards: [],
                },
              }),
            });
          });
        } else if (env.type === 'mcu.loadFirmware' || env.type === 'mcu.resetBoard') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                id: env.id,
                type: 'mcu.telemetry',
                payload: { boards: [] },
              }),
            });
          });
        }
      }

      close(): void {
        this.readyState = 3;
      }
    }

    try {
      const client = new LocalEngineClient({
        clientId: 'helper-cli',
        WebSocketImpl: FakeHelpersWs,
        requestTimeoutMs: 5000,
      });
      await client.connectToPort(18740);

      seenTimeoutMs.length = 0;
      await client.mcuStartHil({ arenaId: 'lab_flat', profileId: 'wheel_leg', robotId: 3 });
      await client.mcuLoadFirmware({ profileId: 'wheel_leg', boardId: 'up', firmwarePath: 'C:\\fw\\up.elf' });
      expect(seenTimeoutMs).toEqual([MCU_LONG_REQUEST_TIMEOUT_MS, MCU_LONG_REQUEST_TIMEOUT_MS]);
      expect(MCU_LONG_REQUEST_TIMEOUT_MS).toBe(20_000);

      await client.mcuRestoreDefaultFirmware('up');
      await client.mcuClearStorage('up');
      const wsl = await client.sensorsWslList();
      expect(wsl.distros).toEqual(['Ubuntu-22.04', 'Ubuntu-24.04']);
      expect(client.getSnapshot().sensors?.availableWslDistros).toEqual(['Ubuntu-22.04', 'Ubuntu-24.04']);

      expect(client.lanHostRoom({ roomId: 'r1', roomName: 'LAN Test', arenaId: 'lab_flat', port: 18088 })).toBe(true);
      expect(client.lanStopHost()).toBe(true);
      expect(client.sendMid360Frame(smld)).toBe(true);
      expect(sentBin).toHaveLength(1);
      expect(
        client.sendMid360Frame({
          sensorIndex: 0,
          timestampNs: 123456n,
          seq: 9,
          points: [{ x: 1, y: 2, z: 0.5, reflectivity: 120, tag: 0 }],
          imu: { angularVelocity: { x: 0, y: 0, z: 0.1 }, specificForce: { x: 0, y: 0, z: 9.81 } },
        }),
      ).toBe(true);

      const resetPayloads = sentJson.filter((m) => m.type === 'mcu.resetBoard').map((m) => m.payload);
      expect(resetPayloads).toEqual([
        { boardId: 'up', action: 'Restore' },
        { boardId: 'up', action: 'Clear' },
      ]);
      const mid360Env = sentJson.find((m) => m.type === 'sensors.mid360Frame');
      expect(mid360Env).toBeDefined();
      expect(mid360Env?.id).toBeUndefined();
      expect(typeof (mid360Env?.payload as Record<string, unknown>).smldBase64).toBe('string');

      client.disconnect();
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  it('coalesces concurrent connectToPort & probeAndConnect calls into a single WS handshake without colliding clientId', async () => {
    let openedSockets = 0;
    const helloIds: string[] = [];

    class SingleFlightFakeWs implements EngineWebSocketLike {
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;

      constructor(_url: string) {
        openedSockets += 1;
        setTimeout(() => {
          this.readyState = 1;
          this.onopen?.({});
        }, 10);
      }

      send(data: string | Uint8Array | ArrayBuffer): void {
        if (typeof data !== 'string') return;
        const req = JSON.parse(data) as { id?: string; type: string; payload: { clientId?: string } };
        if (req.type === 'engine.hello') {
          helloIds.push(req.payload.clientId ?? '');
          setTimeout(() => {
            this.onmessage?.({
              data: JSON.stringify({
                id: req.id,
                type: 'engine.welcome',
                payload: {
                  protocolVersion: LOCAL_ENGINE_PROTOCOL_VERSION,
                  engineVersion: APP_VERSION,
                  enginePid: 5555,
                  osPlatform: 'windows',
                  capabilities: {
                    ...DEFAULT_WEB_CAPABILITIES,
                    localEngineConnected: true,
                    isElectronShell: true,
                    canUseNativeSimRender: true,
                  },
                  lease: {
                    activeControllerClientId: req.payload.clientId ?? 'cli-sf',
                    activeControllerKind: 'electron',
                    activeControllerLabel: 'SimMaster Desktop',
                    isSelfActiveController: true,
                    connectedClientsCount: 1,
                    leaseEpoch: 1,
                  },
                  gpus: [],
                  lanWebServer: { enabled: false, port: 18088, urls: [], connectedClients: 0 },
                  simRender: {
                    available: true,
                    running: false,
                    shmName: '',
                    width: 0,
                    height: 0,
                    backendName: 'SimRender · D3D12',
                    activeGpu: 'RTX 3060',
                  },
                  sensors: {
                    enabled: false,
                    usbipPort: 3240,
                    usbipListening: false,
                    cameraMode: 'uvc-mjpeg',
                    cameraWidth: 1280,
                    cameraHeight: 720,
                    cameraFps: 60,
                    cameraSource: 'threejs-stream',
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
                  mcuBoards: [],
                } satisfies EngineWelcomePayload,
              }),
            });
          }, 10);
        }
      }

      close(): void {
        this.readyState = 3;
      }
    }

    const client = new LocalEngineClient({
      clientId: 'cli_desktop_singleflight',
      clientKind: 'electron',
      WebSocketImpl: SingleFlightFakeWs,
      probeTimeoutMs: 500,
    });

    // Fire 3 overlapping boot callers (simulating probeElectronEngineWithBackoff + onEngineEndpoint + probeAndConnect)
    const [w1, w2, w3] = await Promise.all([
      client.connectToPort(18740),
      client.connectToPort(18740),
      client.probeAndConnect({ mode: 'auto-silent' }),
    ]);

    expect(openedSockets).toBe(1);
    expect(helloIds).toEqual(['cli_desktop_singleflight']);
    expect(w1.enginePid).toBe(5555);
    expect(w2.enginePid).toBe(5555);
    expect(w3?.enginePid).toBe(5555);
    expect(client.isConnected()).toBe(true);
    expect(client.getCapabilities().canUseNativeSimRender).toBe(true);

    // Calling connectToPort on the already-connected port is an idempotent no-op (never disconnects!)
    const w4 = await client.connectToPort(18740);
    expect(openedSockets).toBe(1);
    expect(w4.enginePid).toBe(5555);
    expect(client.getCapabilities().canUseNativeSimRender).toBe(true);

    client.disconnect();
  });
});

describe('LanWsClient', () => {
  it('builds pure non-HTTPS ws:// LAN URLs and round-trips framed Proto3 envelopes & RTT pong', async () => {
    expect(buildLanWsUrl('192.168.1.50', 18090)).toBe('ws://192.168.1.50:18090/ws');
    expect(buildLanWsUrl('fe80::1', 18090)).toBe('ws://[fe80::1]:18090/ws');

    const rawFrame = encodeLanChannelFrame(2, new Uint8Array([10, 20, 30]));
    const decoded = decodeLanChannelFrame(rawFrame);
    expect(decoded?.channel).toBe(2);
    expect(Array.from(decoded?.payload ?? [])).toEqual([10, 20, 30]);

    const receivedEnvelopes: string[] = [];
    let measuredRtt = -1;

    class FakeLanWs implements EngineWebSocketLike {
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;

      constructor(_url: string) {
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
        });
      }

      send(data: string | Uint8Array | ArrayBuffer): void {
        if (data instanceof Uint8Array) {
          const parsed = decodeLanChannelFrame(data);
          if (parsed && parsed.channel === 1) {
            // Reply with a RoomPong envelope on channel 1
            const pongWire = encodeEnvelope({
              roomPong: { timestampMs: Date.now(), pingSeq: 1 },
            });
            queueMicrotask(() => {
              this.onmessage?.({ data: encodeLanChannelFrame(1, pongWire) });
            });
          }
        }
      }

      close(): void {
        this.readyState = 3;
      }
    }

    const client = new LanWsClient(
      { WebSocketImpl: FakeLanWs, pingIntervalMs: 60_000 },
      {
        onEnvelope: (_ch, env) => {
          if (env.payload) receivedEnvelopes.push(env.payload);
        },
        onRttUpdate: (rtt) => {
          measuredRtt = rtt;
        },
      }
    );

    await client.connect('192.168.1.50', 18090);
    expect(client.isConnected()).toBe(true);
    expect(client.connectionPath).toBe('offline-lan');

    // Allow microtask RoomPong delivery
    await new Promise((r) => setTimeout(r, 20));
    expect(receivedEnvelopes).toContain('roomPong');
    expect(measuredRtt).toBeGreaterThanOrEqual(0.5);

    client.disconnect();
  });
});
