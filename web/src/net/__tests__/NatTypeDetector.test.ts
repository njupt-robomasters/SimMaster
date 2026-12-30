import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isNatType } from '@/contracts/NatTypes';
import { NatTypeDetector } from '../NatTypeDetector';
import { DEFAULT_STUN_URLS } from '../TurnCredentialResolver';

const A = 'stun:a.example:3478';
const B = 'stun:b.example:3478';
const servers = [{ urls: [A, B] }];
const local = '192.168.1.9';
const external = '203.0.113.9';

function reflexive(url: string, port = 32001, relatedPort = 12345, relatedAddress = local) {
  return { type: 'srflx', url, address: external, port, relatedAddress, relatedPort, protocol: 'udp' };
}

class FakePeer {
  static peers: FakePeer[];
  static respond: (peer: FakePeer) => void;
  onicecandidate: ((event: Partial<RTCPeerConnectionIceEvent>) => void) | null = null;
  onicecandidateerror: ((event: Partial<RTCPeerConnectionIceErrorEvent>) => void) | null = null;
  onicegatheringstatechange: (() => void) | null = null;
  close = vi.fn();
  stats = new Map<string, unknown>();
  urls: string[];

  constructor(readonly config: RTCConfiguration) {
    this.urls = config.iceServers!.flatMap((server) => server.urls);
    FakePeer.peers.push(this);
  }

  createDataChannel() {}
  async createOffer() { return { type: 'offer' }; }
  async setLocalDescription() { FakePeer.respond(this); }
  async getStats() { return this.stats; }
  emit(candidate: object) { this.onicecandidate?.({ candidate: candidate as RTCIceCandidate }); }
  complete() { this.onicecandidate?.({ candidate: null }); }
}

let detector: NatTypeDetector;
let browser: EventTarget;
let connection: EventTarget;

beforeEach(() => {
  vi.useFakeTimers();
  browser = new EventTarget();
  connection = new EventTarget();
  vi.stubGlobal('window', browser);
  vi.stubGlobal('navigator', { connection, onLine: true });
  vi.stubGlobal('RTCPeerConnection', FakePeer);
  FakePeer.peers = [];
  FakePeer.respond = (peer) => peer.complete();
  detector = new NatTypeDetector();
});

afterEach(() => {
  detector.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('STUN mapping evidence', () => {
  it('accepts only the contract NAT values', () => {
    const values = ['cone', 'symmetric', 'unknown'];
    expect([...values, '', 'NAT1', 'NAT2', 'NAT3', 'NAT4', 'NAT1-3', 'nat1', 'constructor', 3, null].filter(isNatType)).toEqual(values);
  });

  it.each([
    [reflexive(B), 'cone', true],
    [reflexive(B, 32002), 'symmetric', false],
    [{ ...reflexive(B), address: '203.0.113.10' }, 'symmetric', false],
    [reflexive(B, 32002, 54321), 'unknown', null],
    [reflexive(B, 32002, 12345, '192.168.2.9'), 'unknown', null],
    [reflexive(B, 32002, 0, '0.0.0.0'), 'unknown', null],
    [reflexive('', 32002), 'symmetric', false],
    [reflexive(A, 32002), 'symmetric', false],
    [{ ...reflexive(B, 32002), protocol: 'tcp' }, 'unknown', null],
  ] as const)('classifies one UDP socket across two destinations %j', async (second, natType, consistent) => {
    FakePeer.respond = (pc) => {
      if (pc.urls.length === 2) {
        pc.emit(reflexive(A));
        pc.emit(second);
      }
      pc.complete();
    };
    const report = await detector.detect(servers);
    expect(report.natType).toBe(natType);
    expect(report.mappingConsistent).toBe(consistent);
  });

  it('uses isolated reachability for a deduplicated common mapping without comparing isolated ports', async () => {
    FakePeer.respond = (pc) => {
      if (pc.urls.length === 1) {
        const first = pc.urls[0] === A;
        setTimeout(() => {
          pc.emit(reflexive('', first ? 10001 : 10002));
          pc.complete();
        }, first ? 24 : 35);
      } else {
        pc.emit(reflexive(''));
        pc.complete();
      }
    };
    const task = detector.detect(servers);
    await vi.advanceTimersByTimeAsync(50);
    const report = await task;
    expect(report).toMatchObject({ natType: 'cone', mappingConsistent: true, relayAvailable: null });
    expect(report.stunResults).toEqual([
      { url: A, reachable: true, elapsedMs: 24, address: external, port: 10001, error: null },
      { url: B, reachable: true, elapsedMs: 35, address: external, port: 10002, error: null },
    ]);
  });

  it.each([
    ['200', 32100, 'symmetric'],
    ['201', 32100, 'unknown'],
    ['200', 32001, 'cone'],
  ])('groups hidden SDP sockets by foundation %s and port %s', async (foundation, port, natType) => {
    FakePeer.respond = (pc) => {
      if (pc.urls.length > 1) {
        pc.emit({ url: A, candidate: 'candidate:200 1 UDP 100 203.0.113.9 32001 typ srflx raddr 0.0.0.0 rport 0' });
        pc.emit({ ...reflexive(B, Number(port), 0, '0.0.0.0'), foundation });
      }
      pc.complete();
    };
    expect((await detector.detect(servers)).natType).toBe(natType);
  });

  it('keeps real related sockets separate even with a shared foundation, including dual NICs', async () => {
    FakePeer.respond = (pc) => {
      if (pc.urls.length > 1) {
        pc.emit({ ...reflexive(A), foundation: 'same' });
        pc.emit({ ...reflexive(B, 43001, 12345, '10.0.0.2'), foundation: 'same' });
        pc.emit({ ...reflexive(B), foundation: 'other' });
      }
      pc.complete();
    };
    expect((await detector.detect(servers)).natType).toBe('cone');
  });

  it('handles Chromium mDNS and duplicate suppression, counting only isolated IPv4 successes', async () => {
    let second = false;
    FakePeer.respond = (pc) => {
      const address = pc.urls[0] === B && !second ? '240e:390::10' : external;
      pc.emit({ ...reflexive('', 32001, 0, '0.0.0.0'), address, foundation: 'aa' });
      pc.complete();
    };
    expect((await detector.detect(servers)).natType).toBe('unknown');
    second = true;
    expect((await detector.detect(servers, true)).natType).toBe('cone');
    for (const alias of [A.toUpperCase(), 'stun:a.example.', 'stun:a.example:03478']) {
      expect((await detector.detect([{ urls: [A, alias] }])).natType).toBe('unknown');
    }
  });

  it('uses completed ICE events even when optional local stats miss the deadline', async () => {
    FakePeer.respond = (pc) => {
      if (pc.urls.length > 1) {
        pc.getStats = async () => new Promise((resolve) => setTimeout(() => resolve(pc.stats), 30));
        setTimeout(() => {
          pc.emit(reflexive(A));
          pc.emit(reflexive(B));
          pc.complete();
        }, 4490);
      } else pc.complete();
    };
    const task = detector.detect(servers);
    await vi.advanceTimersByTimeAsync(4500);
    expect((await task).natType).toBe('cone');
    await vi.advanceTimersByTimeAsync(30);
    for (const peer of FakePeer.peers) expect(peer.close).toHaveBeenCalledOnce();
  });

  it('rejects isolated-only success but accepts two attributed replies even if gathering stalls', async () => {
    let hang = false;
    FakePeer.respond = (pc) => {
      if (pc.urls.length === 1) pc.emit(reflexive(''));
      else if (hang) {
        pc.emit(reflexive(A));
        pc.emit(reflexive(B));
        return;
      }
      pc.complete();
    };
    expect((await detector.detect(servers)).natType).toBe('unknown');
    hang = true;
    const task = detector.detect(servers, true);
    await vi.advanceTimersByTimeAsync(50);
    expect((await task).natType).toBe('cone');
  });

  it('suppresses only 701 host lookup errors for the URL which already returned IPv4', async () => {
    const dns = { errorCode: 701, errorText: 'STUN host lookup received error.' };
    FakePeer.respond = (pc) => {
      if (pc.urls.includes(A)) pc.emit(reflexive(A));
      for (const url of pc.urls) pc.onicecandidateerror?.({ url, ...dns });
      if (pc.urls.length > 1) pc.onicecandidateerror?.({ url: A, errorCode: 701, errorText: 'Binding timed out' });
      pc.complete();
    };
    expect((await detector.detect(servers)).iceCandidateErrors).toEqual([
      { url: B, ...dns }, { url: A, errorCode: 701, errorText: 'Binding timed out' },
    ]);
  });

  it('combines an SDP socket with local-candidate stats URLs, ignoring any remote candidates', async () => {
    FakePeer.respond = (pc) => {
      if (pc.urls.length > 1) {
        pc.emit({ candidate: 'candidate:1 1 UDP 100 203.0.113.9 32001 typ srflx raddr 192.168.1.9 rport 12345' });
        pc.stats.set('a', { type: 'local-candidate', candidateType: 'srflx', url: A, address: external, port: 32001 });
        pc.stats.set('b', { type: 'local-candidate', candidateType: 'srflx', url: B, address: external, port: 32001 });
        pc.stats.set('c', { ...reflexive(A, 32100), type: 'remote-candidate', candidateType: 'srflx' });
      }
      pc.complete();
    };
    const report = await detector.detect(servers);
    expect(report.natType).toBe('cone');
    expect(report.stunResults.map((row) => row.port)).toEqual([32001, 32001]);
  });

  it('classifies a public IPv4 host, but excludes shared, reserved, test, private and mDNS addresses', async () => {
    const hosts = ['100.64.1.1', '198.18.0.1', local, '127.0.0.1', external, '169.254.1.1', 'device.local', '224.0.0.1'];
    FakePeer.respond = (pc) => {
      for (const address of hosts) pc.emit({ type: 'host', address, port: 12345 });
      pc.complete();
    };
    expect((await detector.detect(servers)).natType).toBe('unknown');
    hosts.push('8.8.4.4');
    expect((await detector.detect(servers, true)).natType).toBe('cone');
  });

  it('separates non-relay IPv6 addresses and successful relay allocation without exposing credentials', async () => {
    FakePeer.respond = (pc) => {
      if (pc.config.iceTransportPolicy === 'relay') {
        pc.emit({ type: 'relay', address: '240e:390::10', port: 34323 });
      } else {
        for (const address of ['fe80::1', 'fd00::1', '2001:db8::1', '::1']) pc.emit({ type: 'host', address, port: 333 });
      }
      pc.complete();
    };
    const report = await detector.detect([...servers, { urls: 'turn:c.example', username: 'user', credential: 'test-value' }]);
    expect(report).toMatchObject({ relayAvailable: true, hasPublicIPv6: false, natType: 'unknown' });
    expect(JSON.stringify(report)).not.toContain('test-value');
    FakePeer.respond = (pc) => {
      pc.emit({ type: 'host', address: '240e:390::10', port: 333 });
      pc.complete();
    };
    const next = await detector.detect([{ urls: [A, 'turns:d.example'] }]);
    expect(next).toMatchObject({ relayAvailable: false, hasPublicIPv6: true, natType: 'unknown' });
  });
});

describe('live STUN diagnostics', () => {
  it('streams per-server replies in configuration order without sending partial counts to the room', async () => {
    const room = vi.fn();
    const live = vi.fn();
    detector.subscribe(room);
    detector.subscribeLive(live);
    FakePeer.respond = (pc) => {
      if (pc.urls.length > 1) {
        setTimeout(() => { pc.emit(reflexive('')); pc.complete(); }, 90);
      } else {
        const first = pc.urls[0] === B;
        setTimeout(() => pc.emit(reflexive('', first ? 41000 : 42000)), first ? 26 : 60);
      }
    };
    const task = detector.detect(servers);
    await vi.advanceTimersByTimeAsync(26);
    const early = detector.getSnapshot('live');
    expect(early).toMatchObject({
      probing: true, natType: 'unknown',
      stunResults: [
        { url: A, reachable: false, error: null, address: null },
        { url: B, reachable: true, elapsedMs: 26, address: external, port: 41000 },
      ],
    });
    expect(live).toHaveBeenCalledWith(early);
    expect(room).not.toHaveBeenCalled();
    expect(detector.getSnapshot()).toBeNull();
    expect(detector.detect(servers)).toBe(task);
    await vi.advanceTimersByTimeAsync(34);
    expect(detector.getSnapshot('live')?.stunResults[0]).toMatchObject({
      url: A, reachable: true, elapsedMs: 60, address: external, port: 42000,
    });
    expect(early?.stunResults[0].reachable).toBe(false);
    await vi.advanceTimersByTimeAsync(180);
    const report = await task;
    expect(report).toMatchObject({ probing: false, natType: 'cone', mappingConsistent: true });
    expect(room).toHaveBeenCalledExactlyOnceWith(report);
    expect(detector.getSnapshot('live')).toBe(report);
    expect(await detector.detect(servers)).toBe(report);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears an in-flight UI snapshot on network loss without publishing a partial room result', async () => {
    const room = vi.fn();
    const live = vi.fn();
    detector.subscribe(room);
    detector.subscribeLive(live);
    FakePeer.respond = (pc) => { if (pc.urls[0] === A) pc.emit(reflexive(A)); };
    const task = detector.detect(servers);
    await vi.advanceTimersByTimeAsync(0);
    expect(detector.getSnapshot('live')?.probing).toBe(true);
    browser.dispatchEvent(new Event('offline'));
    await task;
    expect(detector.getSnapshot('live')).toBeNull();
    expect(live).toHaveBeenLastCalledWith(null);
    expect(room).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops after two different fast sources, retaining the fourth for full diagnostics', async () => {
    const [a, b] = DEFAULT_STUN_URLS;
    FakePeer.respond = pc => {
      if (pc.urls.length !== 2) return;
      setTimeout(() => pc.emit(reflexive(a)), 10);
      setTimeout(() => pc.emit(reflexive(b)), 34);
    };
    const task = detector.detect([]);
    await vi.advanceTimersByTimeAsync(35);
    expect(await task).toMatchObject({ natType: 'cone', mappingConsistent: true });
    expect(FakePeer.peers.flatMap(pc => pc.urls)).toEqual([a, b, a, b]);
    expect(vi.getTimerCount()).toBe(0);
    for (const pc of FakePeer.peers) expect(pc.close).toHaveBeenCalledOnce();
  });

  it('hedges at 250ms, never comparing local sockets across separate gatherings', async () => {
    const [a, , c, d] = DEFAULT_STUN_URLS;
    FakePeer.respond = pc => {
      if (pc.urls.length === 2) pc.emit(reflexive(a, 10_000));
      if (pc.urls.length === 3) {
        pc.emit(reflexive(a, 20_000));
        pc.emit(reflexive(c, 20_000));
      }
    };
    const task = detector.detect([]);
    await vi.advanceTimersByTimeAsync(249);
    expect(FakePeer.peers.some(pc => pc.urls.includes(c))).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakePeer.peers.some(pc => pc.urls.includes(c))).toBe(true);
    expect(FakePeer.peers.some(pc => pc.urls.includes(d))).toBe(false);
    expect(await task).toMatchObject({ natType: 'cone', mappingConsistent: true });
  });

  it('expires one reply after 15 seconds and records why it was insufficient', async () => {
    FakePeer.respond = pc => {
      if (pc.urls[0] === A) pc.emit(reflexive(A));
      pc.complete();
    };
    const first = await detector.detect(servers);
    expect(first).toMatchObject({ natType: 'unknown', missingEvidence: 'single-server' });
    expect(await detector.detect(servers)).toBe(first);
    await vi.advanceTimersByTimeAsync(15_001);
    expect(await detector.detect(servers)).not.toBe(first);
  });

  it('settles on the second shared mapping immediately and closes even hung isolated probes', async () => {
    FakePeer.respond = (pc) => {
      if (pc.urls.length > 1) {
        setTimeout(() => pc.emit(reflexive(A)), 10);
        setTimeout(() => pc.emit(reflexive(B, 32002)), 35);
      }
    };
    const task = detector.detect(servers);
    await vi.advanceTimersByTimeAsync(10);
    expect(detector.getSnapshot('live')?.stunResults[0].address).toBe(external);
    await vi.advanceTimersByTimeAsync(25);
    expect(detector.getSnapshot()).toMatchObject({
      natType: 'symmetric', mappingConsistent: false,
      stunResults: [{ url: A, port: 32001, elapsedMs: 10 }, { url: B, port: 32002, elapsedMs: 35 }],
    });
    expect(await task).toBe(detector.getSnapshot());
    expect(vi.getTimerCount()).toBe(0);
    for (const pc of FakePeer.peers) expect(pc.close).toHaveBeenCalledOnce();
  });

  it('starts STUN before remote relay credentials arrive', async () => {
    let finish!: (servers: RTCIceServer[]) => void;
    const pending = new Promise<RTCIceServer[]>(resolve => { finish = resolve; });
    FakePeer.respond = pc => {
      if (pc.urls.length !== 2) return;
      pc.emit(reflexive(A));
      pc.emit(reflexive(B));
    };
    const result = await detector.detect(servers, false, { endpoint: '/api/turn', servers: pending });
    expect(result).toMatchObject({ natType: 'cone', relayPending: true });
    finish([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(detector.getSnapshot()).toMatchObject({ natType: 'cone', relayAvailable: null, relayPending: false });
  });

  it('keeps TURN allocation independent when a symmetric result ends STUN early', async () => {
    FakePeer.respond = (pc) => {
      if (pc.config.iceTransportPolicy === 'relay') {
        setTimeout(() => pc.emit({ type: 'relay', address: external, port: 5349 }), 100);
      } else if (pc.urls.length > 1) {
        pc.emit(reflexive(A));
        pc.emit(reflexive(B, 32002));
      }
    };
    const task = detector.detect([...servers, { urls: 'turn:c.example' }]);
    await vi.advanceTimersByTimeAsync(10);
    expect(detector.getSnapshot('live')?.natType).toBe('symmetric');
    expect(await task).toMatchObject({ natType: 'symmetric', relayPending: true });
    await vi.advanceTimersByTimeAsync(90);
    expect(detector.getSnapshot()).toMatchObject({ natType: 'symmetric', relayAvailable: true, relayPending: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('briefly collects IPv6 on a single STUN endpoint and finishes without guessing a mapping', async () => {
    FakePeer.respond = (pc) => {
      pc.emit(reflexive(''));
      setTimeout(() => pc.emit({ ...reflexive(''), address: '240e:390::10' }), 25);
    };
    const task = detector.detect([{ urls: A }]);
    await vi.advanceTimersByTimeAsync(30);
    expect(detector.getSnapshot('live')).toMatchObject({ probing: true, hasPublicIPv6: true });
    await vi.advanceTimersByTimeAsync(200);
    expect(detector.getSnapshot()).toMatchObject({
      natType: 'unknown', hasPublicIPv6: true, stunResults: [{ url: A, address: external, port: 32001 }],
    });
    expect(await task).toBe(detector.getSnapshot());
    expect(FakePeer.peers).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not classify different interfaces as a single mapping just because both servers responded', async () => {
    FakePeer.respond = (pc) => {
      if (pc.urls.length > 1) {
        pc.emit(reflexive(A));
        pc.emit(reflexive(B, 32111, 12345, '10.0.1.9'));
      } else pc.emit(reflexive(''));
      pc.complete();
    };
    expect(await detector.detect(servers)).toMatchObject({ natType: 'unknown', mappingConsistent: null });
  });
});

describe('shared ICE probe lifetime', () => {
  it('deduplicates in-flight requests and caches by config until re-test, expiry or network change', async () => {
    const observe = vi.fn();
    const off = detector.subscribe(observe);
    const first = detector.detect(servers);
    expect(detector.detect([{ urls: A }, { urls: B }])).toBe(first);
    expect(detector.getSnapshot()).toBeNull();
    const report = await first;
    expect(await detector.detect(servers)).toBe(report);
    expect(observe).toHaveBeenCalledOnce();
    const different = await detector.detect([{ urls: B }]);
    expect(different.stunResults).toHaveLength(1);
    expect(await detector.detect(servers)).toBe(report);
    const forced = await detector.detect(servers, true);
    expect(forced).not.toBe(report);
    await vi.advanceTimersByTimeAsync(300_001);
    const fresh = await detector.detect(servers);
    expect(fresh).not.toBe(forced);
    browser.dispatchEvent(new Event('offline'));
    expect(detector.getSnapshot()).toBeNull();
    browser.dispatchEvent(new Event('online'));
    const online = await detector.detect(servers);
    expect(online).not.toBe(fresh);
    off();
    observe.mockClear();
    connection.dispatchEvent(new Event('change'));
    await vi.advanceTimersByTimeAsync(0);
    expect(detector.getSnapshot()).not.toBe(online);
    expect(observe).not.toHaveBeenCalled();
    detector.dispose();
    const count = FakePeer.peers.length;
    browser.dispatchEvent(new Event('online'));
    connection.dispatchEvent(new Event('change'));
    expect(FakePeer.peers).toHaveLength(count);
  });

  it('terminates hung ICE, surfaces server errors and tears down every connection and timer', async () => {
    FakePeer.respond = (pc) => {
      if (pc.urls.includes(A)) pc.onicecandidateerror?.({ url: A, errorCode: 701, errorText: 'DNS error' });
    };
    const task = detector.detect([{ urls: [A, B, 'stun:'] }]);
    await vi.advanceTimersByTimeAsync(5000);
    const report = await task;
    expect(report.stunResults.map((r) => r.error)).toEqual(['701 DNS error', 'timeout', 'invalid-url']);
    expect(report.iceCandidateErrors).toEqual([{ url: A, errorCode: 701, errorText: 'DNS error' }]);
    expect(vi.getTimerCount()).toBe(0);
    for (const pc of FakePeer.peers) {
      expect(pc.close).toHaveBeenCalledOnce();
      expect(pc.onicecandidate).toBeNull();
      expect(pc.onicecandidateerror).toBeNull();
      expect(pc.onicegatheringstatechange).toBeNull();
    }
  });

  it('does not publish a superseded result even when its old ICE callbacks run late', async () => {
    const listener = vi.fn();
    detector.subscribe(listener);
    FakePeer.respond = () => {};
    const old = detector.detect(servers);
    await vi.advanceTimersByTimeAsync(0);
    const stale = FakePeer.peers[0];
    FakePeer.respond = (pc) => pc.complete();
    const current = await detector.detect([{ urls: B }]);
    stale.complete();
    await old;
    expect(listener).toHaveBeenCalledOnce();
    expect(detector.getSnapshot()).toBe(current);
    expect(stale.close).toHaveBeenCalledOnce();
  });

  it('uses default STUN entries and reports unsupported WebRTC without throwing', async () => {
    vi.stubGlobal('RTCPeerConnection', undefined);
    const result = await detector.detect([]);
    expect(result.natType).toBe('unknown');
    expect(result.stunResults.map((entry) => entry.url)).toEqual(DEFAULT_STUN_URLS);
    expect(result.stunResults.every((entry) => entry.error === 'unsupported')).toBe(true);
  });
});
