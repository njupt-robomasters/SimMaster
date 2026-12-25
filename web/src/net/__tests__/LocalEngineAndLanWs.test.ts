import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WEB_CAPABILITIES,
  LOCAL_ENGINE_PROTOCOL_VERSION,
  type EngineWelcomePayload,
} from '@/contracts';
import {
  LocalEngineClient,
  SMIC_CODEC,
  buildDesktopLaunchUri,
  decodeSmicHeader,
  encodeSmicFrame,
  type EngineWebSocketLike,
} from '../LocalEngineClient';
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
                type: 'control.lease',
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
        } else if (req.type === 'lan.webserver.toggle') {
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
        } else if (req.type === 'simrender.configure') {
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
        } else if (req.type === 'logs.bundle') {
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
