import { describe, expect, it } from 'vitest';
import {
  classifyCandidatePair,
  generateRoomCode,
  inspectPeerConnectionPath,
} from '../WebRtcRoomTransport';
import {
  DEFAULT_RELAY_ENDPOINTS,
  RelayPool,
  probeRelay,
  type WebSocketLike,
} from '../RelayPool';

describe('WebRTC Connection Path Diagnosis (classifyCandidatePair & inspectPeerConnectionPath)', () => {
  it('classifies RFC1918 IPv4 and .local mDNS host/prflx pairs as lan-direct with exact RTT ms', () => {
    const rfc1918 = classifyCandidatePair(
      { state: 'succeeded', nominated: true, currentRoundTripTime: 0.0024 },
      { candidateType: 'host', address: '192.168.1.15', protocol: 'udp' },
      { candidateType: 'host', address: '192.168.1.42', protocol: 'udp' }
    );
    expect(rfc1918.path).toBe('lan-direct');
    expect(rfc1918.rttMs).toBe(2.4);

    const mdns = classifyCandidatePair(
      { state: 'succeeded', nominated: true, currentRoundTripTime: 0.0018 },
      { candidateType: 'host', address: '42b9d1a0-5e7c.local', protocol: 'udp' },
      { candidateType: 'prflx', address: '10.0.12.8', protocol: 'udp' }
    );
    expect(mdns.path).toBe('lan-direct');
    expect(mdns.rttMs).toBe(1.8);

    const linkLocalV6 = classifyCandidatePair(
      { state: 'succeeded', nominated: true, currentRoundTripTime: 0.001 },
      { candidateType: 'host', address: 'fe80::1a2b:3c4d:5e6f:7890', protocol: 'udp' },
      { candidateType: 'host', address: 'fe80::9988:7766:5544:3322', protocol: 'udp' }
    );
    expect(linkLocalV6.path).toBe('lan-direct');
  });

  it('classifies global IPv6 host/srflx pairs as ipv6-direct', () => {
    const diag = classifyCandidatePair(
      { state: 'succeeded', nominated: true, currentRoundTripTime: 0.0185 },
      { candidateType: 'host', address: '240e:390:abcd:1::10', protocol: 'udp' },
      { candidateType: 'host', address: '2408:8207:1234::22', protocol: 'udp' }
    );
    expect(diag.path).toBe('ipv6-direct');
    expect(diag.rttMs).toBe(18.5);
  });

  it('classifies srflx/prflx public IPv4 pairs as ipv4-stun', () => {
    const diag = classifyCandidatePair(
      { state: 'succeeded', nominated: true, currentRoundTripTime: 0.032 },
      { candidateType: 'srflx', address: '203.0.113.10', protocol: 'udp' },
      { candidateType: 'prflx', address: '198.51.100.77', protocol: 'udp' }
    );
    expect(diag.path).toBe('ipv4-stun');
    expect(diag.rttMs).toBe(32);
  });

  it('classifies relay candidates on either side as turn-relay', () => {
    const localRelay = classifyCandidatePair(
      { state: 'succeeded', nominated: true, currentRoundTripTime: 0.068 },
      { candidateType: 'relay', address: '198.51.100.200', protocol: 'udp', relayProtocol: 'udp' },
      { candidateType: 'srflx', address: '203.0.113.55', protocol: 'udp' }
    );
    expect(localRelay.path).toBe('turn-relay');
    expect(localRelay.rttMs).toBe(68);

    const remoteRelay = classifyCandidatePair(
      { state: 'succeeded', nominated: true, currentRoundTripTime: 0.075 },
      { candidateType: 'host', address: '240e:390:abcd::1', protocol: 'udp' },
      { candidateType: 'relay', address: '198.51.100.201', protocol: 'udp' }
    );
    expect(remoteRelay.path).toBe('turn-relay');
  });

  it('inspects a live RTCPeerConnection.getStats() report via selectedCandidatePairId', async () => {
    const statsMap = new Map<string, Record<string, unknown>>([
      ['t1', { id: 't1', type: 'transport', selectedCandidatePairId: 'cp-active' }],
      [
        'cp-active',
        {
          id: 'cp-active',
          type: 'candidate-pair',
          state: 'succeeded',
          nominated: true,
          localCandidateId: 'lc-1',
          remoteCandidateId: 'rc-1',
          currentRoundTripTime: 0.0142,
        },
      ],
      ['lc-1', { id: 'lc-1', type: 'local-candidate', candidateType: 'srflx', ip: '203.0.113.9', protocol: 'udp' }],
      ['rc-1', { id: 'rc-1', type: 'remote-candidate', candidateType: 'srflx', ip: '198.51.100.12', protocol: 'udp' }],
    ]);

    const fakePc = {
      getStats: async () => statsMap as unknown as RTCStatsReport,
    };

    const diag = await inspectPeerConnectionPath(fakePc);
    expect(diag.path).toBe('ipv4-stun');
    expect(diag.rttMs).toBe(14.2);
    expect(diag.localAddress).toBe('203.0.113.9');
    expect(diag.remoteAddress).toBe('198.51.100.12');
  });

  it('generates valid 6-digit numeric room codes', () => {
    for (let i = 0; i < 20; i++) {
      expect(generateRoomCode()).toMatch(/^[1-9]\d{5}$/);
    }
  });
});

describe('RelayPool & probeRelay', () => {
  it('probes WebSocket handshake latency and marks online/offline accurately', async () => {
    let fakeTime = 1000;
    class OnlineFakeWs implements WebSocketLike {
      readyState = 0;
      onopen: ((ev: unknown) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      constructor(_url: string) {
        queueMicrotask(() => {
          fakeTime += 27;
          this.readyState = 1;
          this.onopen?.({});
        });
      }
      close(): void {
        this.readyState = 3;
      }
    }

    class OfflineFakeWs implements WebSocketLike {
      readyState = 0;
      onopen: ((ev: unknown) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      constructor(_url: string) {
        queueMicrotask(() => {
          this.readyState = 3;
          this.onerror?.(new Error('ECONNREFUSED'));
        });
      }
      close(): void {
        this.readyState = 3;
      }
    }

    const okRes = await probeRelay(DEFAULT_RELAY_ENDPOINTS[0], {
      WebSocketImpl: OnlineFakeWs,
      nowFn: () => fakeTime,
    });
    expect(okRes.status).toBe('online');
    expect(okRes.latencyMs).toBe(27);

    const failRes = await probeRelay(DEFAULT_RELAY_ENDPOINTS[3], {
      WebSocketImpl: OfflineFakeWs,
      nowFn: () => fakeTime,
    });
    expect(failRes.status).toBe('offline');
    expect(failRes.latencyMs).toBeNull();

    const pool = new RelayPool(DEFAULT_RELAY_ENDPOINTS, false);
    const added = pool.addCustomRelay('mqtt', 'wss://custom.broker.local:8084/mqtt');
    expect(pool.getEnabledUrls('mqtt')).toContain(added.url);
    pool.toggleRelay(added.id, false);
    expect(pool.getEnabledUrls('mqtt')).not.toContain(added.url);
  });
});
