import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { offlineLogger } from '@/logging';
import { WebRtcMqttTransport } from '../StarRtcTransport';
import { turnCredentialResolver, TurnCredentialResolver } from '../TurnCredentialResolver';
import { VERSION_TOPIC } from '../ProtoCodec';
import type { RoomTransportEvents } from '../IRoomTransport';

const bus = vi.hoisted(() => ({
  publish: vi.fn(), close: vi.fn(), retry: vi.fn(), topics: [] as string[],
  receive: (_name: string, _bytes: Uint8Array) => {},
  ready: (_value: boolean, _silent?: number) => {},
}));

vi.mock('@/logging', () => ({ offlineLogger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock('../DumbMqttBus', async importOriginal => ({
  ...await importOriginal<typeof import('../DumbMqttBus')>(),
  DumbMqttBus: class {
    constructor(_urls: string[], topics: string[], receive: typeof bus.receive, ready: typeof bus.ready) {
      Object.assign(bus, { topics, receive, ready });
    }
    publish = bus.publish;
    retry = bus.retry;
    close = bus.close;
  },
}));

class Channel {
  readyState = 'connecting';
  bufferedAmount = 0;
  get maxRetransmits() { return this.options.maxRetransmits; }
  onmessage?: (event: { data: ArrayBufferLike }) => void;
  onopen?: () => void;
  onclose?: () => void;
  send = vi.fn();
  constructor(readonly options: RTCDataChannelInit) {}
  open() { this.readyState = 'open'; this.onopen?.(); }
  receive(...data: number[]) { this.onmessage?.({ data: Uint8Array.from(data).buffer }); }
  close() { this.readyState = 'closed'; this.onclose?.(); }
}

class PC {
  static all: PC[] = [];
  channels: Channel[] = [];
  connectionState = 'new';
  onconnectionstatechange?: () => void;
  onicecandidate?: (event: { candidate: null | { toJSON(): RTCIceCandidateInit } }) => void;
  remoteDescription?: RTCSessionDescriptionInit;
  localDescription?: RTCSessionDescriptionInit;
  stats = new Map<string, object>();
  addIceCandidate = vi.fn(async (_value: RTCIceCandidateInit) => {});
  constructor(readonly config: RTCConfiguration) { PC.all.push(this); }
  createDataChannel(_label: string, options: RTCDataChannelInit) {
    const channel = new Channel(options);
    this.channels.push(channel);
    return channel;
  }
  async setLocalDescription() {
    const type = this.remoteDescription ? 'answer' : 'offer';
    this.localDescription = { type, sdp: type + '-sdp' };
  }
  async setRemoteDescription(description: RTCSessionDescriptionInit) { this.remoteDescription = description; }
  async getStats() { return this.stats; }
  ice(candidate: string | null) { this.onicecandidate?.({ candidate: candidate ? { toJSON: () => ({ candidate }) } : null }); }
  open() { this.channels.forEach(dc => dc.open()); }
  close() { this.connectionState = 'closed'; this.onconnectionstatechange?.(); }
}

const topic = 'simmaster/v1/room/' + VERSION_TOPIC + '/123456';
const foreign = 'simmaster/v1/room/9.9.9/123456';
const host = { t: 'host', epoch: 1, from: 'h', sid: 'hs', ownerUid: 'h' };
const offer = { t: 'offer', epoch: 1, to: 'h', from: 'g', sid: 'gs', sdp: 'offer-sdp' };
const answer = { t: 'answer', epoch: 1, to: 'g', from: 'h', sid: 'hs', sdp: 'answer-sdp' };
const events = {
  onHost: vi.fn<RoomTransportEvents['onHost']>(() => true),
  onReady: vi.fn(), onVersion: vi.fn(), onOpen: vi.fn(), onClose: vi.fn(),
  onMessage: vi.fn<RoomTransportEvents['onMessage']>(),
};
let transport: WebRtcMqttTransport;
let recipient: string;
let counter = 0;
function start(selfId: string, sid: string) {
  recipient = sid;
  transport = new WebRtcMqttTransport({ selfId, sid, roomCode: '123456', urls: ['a', 'b'], events });
}
async function signal(data: object, id = recipient + '/' + (++counter)) {
  bus.receive(topic, new TextEncoder().encode(JSON.stringify({ ...data, id })));
  await vi.advanceTimersByTimeAsync(0);
}
const sent = (type: string) => bus.publish.mock.calls.map(([, text]) => JSON.parse(text)).filter(m => m.t === type);

const turn = { urls: ['turn:example.org:3478'], username: 'u', credential: 'secret' };
function delayTurn() {
  vi.stubGlobal('location', new URL('https://simmaster.app/'));
  const resolver = new TurnCredentialResolver();
  vi.spyOn(turnCredentialResolver, 'prefetch').mockImplementation(() => resolver.prefetch());
  vi.spyOn(turnCredentialResolver, 'iceServers').mockImplementation(() => resolver.iceServers());
  let finish!: (response: Response) => void;
  const request = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
  vi.stubGlobal('fetch', request);
  return { request, ready: async () => {
    finish(Response.json({ iceServers: [turn] }));
    await vi.advanceTimersByTimeAsync(0);
  } };
}

describe('pure star WebRTC signaling', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    PC.all = [];
    vi.stubGlobal('location', new URL('http://127.0.0.1/'));
    vi.stubGlobal('RTCPeerConnection', PC);
  });
  afterEach(() => {
    transport.close();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('rejects foreign paths without touching any payload bytes; a host responds at most every 500ms', () => {
    start('g', 'gs');
    const decode = vi.spyOn(TextDecoder.prototype, 'decode');
    const parse = vi.spyOn(JSON, 'parse');
    vi.advanceTimersByTime(200);
    bus.receive(foreign, Uint8Array.of(255, 0));
    expect(events.onVersion).toHaveBeenCalledWith('9.9.9');
    transport.announceHost(2, 'h');
    bus.publish.mockClear();
    bus.receive(foreign, Uint8Array.of(255));
    vi.advanceTimersByTime(499);
    bus.receive(foreign, Uint8Array.of(255));
    expect(bus.publish).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    bus.receive(foreign, Uint8Array.of(255));
    expect(bus.publish).toHaveBeenCalledTimes(2);
    expect(decode).not.toHaveBeenCalled();
    expect(parse).not.toHaveBeenCalled();
    expect(sent('host')[0]).toEqual({ t: 'host', from: 'g', sid: 'gs', epoch: 2, ownerUid: 'h', id: expect.any(String) });
  });

  it('publishes who on SUBACK, deduplicates by ID, and retries an identical SDP on the same PC until answered', async () => {
    start('g', 'gs');
    expect(bus.topics).toEqual(['simmaster/v1/room/+/123456']);
    bus.ready(true);
    expect(sent('who')).toEqual([{ id: expect.any(String), t: 'who', from: 'g', sid: 'gs' }]);
    expect(bus.publish.mock.calls[0][0]).toBe(topic);
    await signal(host, 'seen');
    await signal(host, 'seen');
    expect(events.onHost).toHaveBeenCalledTimes(1);
    const [pc] = PC.all;
    expect(pc.config.iceTransportPolicy).toBe('all');
    expect(pc.config.iceServers?.length).toBeGreaterThan(0);
    expect(pc.channels.map(c => c.options)).toEqual([0, 1, 2, 3].map(id => ({
      id, negotiated: true, ordered: id === 3, maxRetransmits: id < 2 ? 0 : undefined,
    })));
    pc.ice('lan');
    pc.ice('relay');
    pc.ice(null);
    vi.advanceTimersByTime(2999);
    expect(sent('offer')).toHaveLength(1);
    expect(sent('ice')).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(sent('ice')[3]).toMatchObject({ to: 'h', epoch: 1, candidates: [{ candidate: 'lan' }, { candidate: 'relay' }] });
    expect(sent('offer')).toEqual([0, 1].map(() => ({ ...offer, id: expect.stringMatching(/^hs\//) })));
    expect(sent('offer')[0].id).not.toBe(sent('offer')[1].id);
    await signal(answer, 'other-page/abc');
    expect(pc.remoteDescription).toBeUndefined();
    await signal(answer);
    expect(pc.remoteDescription).toEqual({ type: 'answer', sdp: answer.sdp });
    await signal(host);
    expect(PC.all).toHaveLength(1);
    pc.channels.slice(0, 3).forEach(c => c.open());
    expect(events.onOpen).not.toHaveBeenCalled();
    pc.channels[3].open();
    expect(events.onOpen).toHaveBeenCalledWith('h', 'hs');
    vi.advanceTimersByTime(5000);
    expect(sent('offer')).toHaveLength(2);
    bus.ready(false, 2000);
    expect(events.onReady).toHaveBeenLastCalledWith(false, 2000);
  });

  it('answers who immediately, resends a cached answer without tearing down the peer, and trickles plus batches ICE', async () => {
    start('h', 'hs');
    transport.announceHost(1, 'h');
    await signal({ t: 'who', from: 'g', sid: 'gs' });
    expect(sent('host')).toHaveLength(2);
    vi.advanceTimersByTime(3000);
    expect(sent('host')).toHaveLength(3);
    await signal({ ...offer, t: 'ice', candidates: [{ candidate: 'c0' }] });
    await signal(offer);
    await signal(offer);
    expect(PC.all).toHaveLength(1);
    expect(sent('answer')).toEqual([0, 1].map(() => ({ ...answer, id: expect.stringMatching(/^gs\//) })));
    const [pc] = PC.all;
    expect(pc.addIceCandidate).toHaveBeenCalledWith({ candidate: 'c0' });
    pc.ice('local1');
    pc.ice('local2');
    pc.ice(null);
    expect(sent('ice').map(m => m.candidates)).toEqual([
      [{ candidate: 'local1' }], [{ candidate: 'local2' }], [{ candidate: 'local1' }, { candidate: 'local2' }],
    ]);
    vi.advanceTimersByTime(3000);
    await signal(offer);
    expect(sent('answer')[2].sdp).toBe(answer.sdp);
    expect(sent('ice')[3]).toMatchObject({ to: 'g', epoch: 1, candidates: [{ candidate: 'local1' }, { candidate: 'local2' }] });
    await signal({ ...offer, t: 'ice', candidates: [{ candidate: 'c1' }] });
    expect(pc.addIceCandidate).toHaveBeenCalledWith({ candidate: 'c1' });
  });

  it('allows only a verified Ch3 JOIN to replace the active UID and can reject just the pending tab', async () => {
    start('h', 'hs');
    transport.announceHost(1, 'h');
    const pending = async (sid: string) => {
      await signal({ ...offer, sid });
      const pc = PC.all.at(-1)!;
      pc.open();
      pc.channels[0].receive(1);
      pc.channels[3].receive(2);
      pc.channels[3].receive(3);
      expect(events.onMessage).toHaveBeenLastCalledWith('g', sid, 3, Uint8Array.of(2), expect.any(Object));
      return events.onMessage.mock.calls.at(-1)![4]!;
    };
    const first = await pending('gs');
    expect(events.onMessage).toHaveBeenCalledTimes(1);
    expect(transport.send('g', 3, Uint8Array.of(9))).toBe(false);
    expect(first.accept()).toBe(true);
    const bad = await pending('invalid');
    bad.reject(Uint8Array.of(4));
    expect(PC.all[1].channels[3].send).toHaveBeenCalledWith(Uint8Array.of(4));
    expect(bad.accept()).toBe(false);
    expect(transport.getPeerLink('g').open).toBe(true);
    const next = await pending('new');
    transport.send('g', 3, Uint8Array.of(5));
    expect(PC.all[0].channels[3].send).toHaveBeenCalledWith(Uint8Array.of(5));
    expect(next.accept()).toBe(true);
    expect(PC.all[0].connectionState).toBe('closed');
    expect(events.onClose).not.toHaveBeenCalled();
    PC.all[2].channels[1].receive(7);
    expect(events.onMessage).toHaveBeenLastCalledWith('g', 'new', 1, Uint8Array.of(7));
    PC.all[2].close();
    expect(events.onClose).toHaveBeenCalledExactlyOnceWith('g', 'new', false);
  });

  it('routes host takeover by SID, suppresses old close callbacks and tears down stale negotiations', async () => {
    start('h', 'new-host-tab');
    await signal(host);
    await signal({ ...answer, to: 'h' });
    PC.all[0].open();
    expect(events.onOpen).toHaveBeenCalledWith('h', 'hs');
    transport.announceHost(2, 'h');
    expect(PC.all[0].connectionState).toBe('closed');
    expect(events.onClose).not.toHaveBeenCalled();
    await signal({ ...offer, epoch: 1 });
    await signal({ ...offer, epoch: 2 });
    expect(PC.all).toHaveLength(2);
    vi.advanceTimersByTime(10000);
    expect(PC.all[1].connectionState).toBe('closed');
    await signal({ ...host, epoch: 3, from: 'g', sid: 'gs' });
    expect(sent('offer').at(-1)).toMatchObject({ to: 'g', epoch: 3 });
  });

  it('reads only the selected candidate pair, without converting a stats sample into peer traffic', async () => {
    start('g', 'gs');
    await signal(host);
    await signal(answer);
    const [pc] = PC.all;
    pc.stats.set('not-selected', { type: 'candidate-pair', currentRoundTripTime: 4, nominated: true });
    pc.open();
    await vi.advanceTimersByTimeAsync(1000);
    expect(transport.getPeerLink('h')).toEqual({ open: true, path: 'connecting', rttMs: -1 });
    pc.stats.set('transport', { type: 'transport', selectedCandidatePairId: 'selected' });
    pc.stats.set('selected', { currentRoundTripTime: 0.023, localCandidateId: 'local', remoteCandidateId: 'remote' });
    pc.stats.set('local', { candidateType: 'host', protocol: 'udp', address: '192.168.1.10' });
    for (const [candidateType, address, family, path] of [
      ['host', '192.168.1.11', 'v4', 'lan'],
      ['srflx', '2408:8207::1', 'v6', 'ipv6'],
      ['prflx', '2408:8207::2', 'v6', 'ipv6'],
      ['host', '2001:db8::2', 'v6', 'ipv6'],
      ['host', '203.0.113.2', 'v4', 'ipv4'],
      ['relay', '162.159.192.1', 'v4', 'relay'],
    ] as const) {
      pc.stats.set('remote', { candidateType, protocol: 'udp', address });
      await vi.advanceTimersByTimeAsync(1000);
      expect(transport.getPeerLink('h')).toEqual({ open: true, path, rttMs: 23 });
      expect(offlineLogger.info).toHaveBeenCalledWith('NET', 'PC path ' + path, {
        epoch: 1, rttMs: 23, local: 'host/udp/v4', remote: `${candidateType}/udp/${family}`,
        localCandidateType: 'host', remoteCandidateType: candidateType,
      });
    }
    await vi.advanceTimersByTimeAsync(2000);
    expect(offlineLogger.info).toHaveBeenCalledTimes(8); // Start, open and six changes, no repeated samples.
    expect(events.onMessage).not.toHaveBeenCalled();
    transport.disconnectPeer('h');
    expect(offlineLogger.info).toHaveBeenCalledWith('NET', 'PC closed', expect.objectContaining({ reason: 'removed' }));
    expect(transport.getPeerLink('h').open).toBe(false);
    transport.queryHost();
    await signal(host);
    expect(PC.all).toHaveLength(2);
    expect(events.onClose).not.toHaveBeenCalled();
  });

  it('drops queued unreliable samples and drains other streams on remote Ch3 close, even if a channel stalls', async () => {
    start('g', 'gs');
    await signal(host);
    await signal(answer);
    const [pc] = PC.all;
    const [pose, , combat, control] = pc.channels;
    pc.open();
    pose.bufferedAmount = combat.bufferedAmount = 32768;
    expect(transport.send('h', 0, Uint8Array.of(1))).toBe(false);
    expect(transport.send('h', 2, Uint8Array.of(1))).toBe(true);
    combat.send.mockImplementationOnce(() => { throw new DOMException('queue full', 'OperationError'); });
    expect(transport.send('h', 2, Uint8Array.of(2))).toBe(false);
    const lateClose = control.onclose;
    pose.close = () => {};
    control.close();
    lateClose?.();
    expect(events.onClose).toHaveBeenCalledExactlyOnceWith('h', 'hs', true);
    vi.advanceTimersByTime(3000);
    expect(pc.connectionState).toBe('closed');
  });

  it('ignores bad signals, advertises the latest host to a recovered stale owner, and never answers as a guest', async () => {
    start('g', 'gs');
    bus.receive('simmaster/v1/room/9.9.9/111111', Uint8Array.of(255));
    await signal({ ...host, epoch: -1 });
    await signal({ t: 'who', from: 'x', sid: 'x' });
    await signal({ ...offer, to: 'g', sid: 'x' });
    expect(events.onVersion).not.toHaveBeenCalled();
    expect(bus.publish).not.toHaveBeenCalled();
    events.onHost.mockReturnValueOnce(false);
    await signal(host);
    expect(PC.all).toHaveLength(0);
    transport.announceHost(2, 'h');
    transport.announceHost(2, 'h');
    await signal(host);
    expect(sent('host')).toHaveLength(3);
    expect(sent('host').at(-1).epoch).toBe(2);
  });

  it('bounds orphan ICE and keeps only the latest pending SDP without touching active sessions', async () => {
    start('h', 'hs');
    transport.announceHost(1, 'h');
    for (let i = 0; i <= 256; i++) {
      const ice = { ...offer, sid: 's' + i, t: 'ice', candidates: [{ candidate: 'c' + i }], id: 'hs/' + i };
      bus.receive(topic, new TextEncoder().encode(JSON.stringify(ice)));
    }
    await signal({ ...offer, sid: 's0' }, 'hs/fresh');
    expect(PC.all[0].addIceCandidate).not.toHaveBeenCalled();
    await signal({ ...offer, sid: 's256' }, 'hs/first');
    expect(PC.all[1].addIceCandidate).toHaveBeenCalledWith({ candidate: 'c256' });
    await signal({ ...offer, sid: 's256', sdp: 'new' }, 'hs/second');
    expect(PC.all[1].connectionState).toBe('closed');
    expect(PC.all[2].remoteDescription?.sdp).toBe('new');
    PC.all[2].addIceCandidate.mockRejectedValueOnce(new Error('stale generation'));
    await signal({ ...offer, sid: 's256', t: 'ice', candidates: [{ candidate: 'stale' }] }, 'hs/third');
    expect(PC.all[2].addIceCandidate).toHaveBeenCalledOnce();
  });

  it('cancels descriptions in flight on a role change and releases failed offers and answers', async () => {
    start('g', 'gs');
    const connecting = signal(host);
    await Promise.resolve(); // Allow TURN to finish, but hold the local SDP continuation.
    transport.announceHost(2, 'h');
    await connecting;
    expect(sent('offer')).toHaveLength(0);
    const pending = signal({ ...offer, sid: 'a', to: 'g', epoch: 2 });
    await Promise.resolve();
    transport.announceHost(3, 'h');
    await pending;
    expect(sent('answer')).toHaveLength(0);
    vi.spyOn(PC.prototype, 'setRemoteDescription').mockRejectedValueOnce(new Error('invalid offer'));
    await signal({ ...offer, sid: 'a', to: 'g', epoch: 3 });
    expect(PC.all[2].connectionState).toBe('closed');
    await signal({ ...host, epoch: 4 });
    vi.spyOn(PC.prototype, 'setRemoteDescription').mockRejectedValueOnce(new Error('invalid answer'));
    await signal({ ...answer, epoch: 4 });
    expect(PC.all[3].connectionState).toBe('closed');
  });

  it('shares a cold request with the lobby and builds the first guest PC with TURN, including an early candidate', async () => {
    start('g', 'gs');
    const { request, ready } = delayTurn();
    const prefetch = turnCredentialResolver.prefetch();
    await signal(host);
    await signal(host);
    await signal({ ...answer, t: 'ice', candidates: [{ candidate: 'early' }] });
    await vi.advanceTimersByTimeAsync(700);
    expect(PC.all).toHaveLength(0);
    await ready();
    await prefetch;
    expect(PC.all).toHaveLength(1);
    expect(PC.all[0].config.iceServers?.slice(1)).toEqual([turn]);
    await signal(answer);
    expect(PC.all[0].addIceCandidate).toHaveBeenCalledWith({ candidate: 'early' });
    transport.retryHost();
    await signal(host);
    expect(PC.all[1].config.iceServers?.slice(1)).toEqual([turn]);
    expect(request).toHaveBeenCalledOnce();
  });

  it('waits on the answering side too and keeps the latest offer per guest plus its queued ICE', async () => {
    start('h', 'hs');
    const { request, ready } = delayTurn();
    transport.announceHost(1, 'h');
    await signal(offer);
    await signal({ ...offer, sdp: 'new' });
    await signal({ ...offer, t: 'ice', candidates: [{ candidate: 'relay' }] });
    await signal({ ...offer, from: 'x', sid: 'xs' });
    expect(PC.all).toHaveLength(0);
    await ready();
    expect(request).toHaveBeenCalledOnce();
    expect(PC.all).toHaveLength(2);
    expect(PC.all[0].config.iceServers?.slice(1)).toEqual([turn]);
    expect(PC.all[0].remoteDescription?.sdp).toBe('new');
    expect(PC.all[0].addIceCandidate).toHaveBeenCalledWith({ candidate: 'relay' });
    expect(sent('answer').map(m => m.to)).toEqual(['g', 'x']);
  });

  it('starts STUN at the 2s deadline even with a stalled TURN request', async () => {
    start('g', 'gs');
    delayTurn();
    await signal(host);
    await vi.advanceTimersByTimeAsync(1999);
    expect(PC.all).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(PC.all[0].config.iceServers).toHaveLength(1);
    expect(sent('offer')).toHaveLength(1);
  });

  it('cancels prefetch continuations after a change of role, retry and close', async () => {
    start('g', 'gs');
    const { ready } = delayTurn();
    await signal(host);
    transport.announceHost(2, 'h');
    await signal({ ...offer, to: 'g', from: 'x', sid: 'xs', epoch: 2 });
    await signal({ ...host, epoch: 3 });
    transport.retryHost();
    await signal({ ...host, epoch: 3 });
    transport.close();
    await ready();
    expect(PC.all).toHaveLength(0);
    expect([...sent('answer'), ...sent('offer')]).toHaveLength(0);
  });

  it('discards a stalled PC and suppresses stale callbacks before reconnecting to the same host', async () => {
    start('g', 'gs');
    await signal(host);
    const [stalled] = PC.all;
    const late = stalled.channels[3].onclose;
    const lateMessage = stalled.channels[3].onmessage;
    const lateIce = stalled.onicecandidate;
    const prefetch = vi.spyOn(turnCredentialResolver, 'prefetch');
    transport.retryHost();
    expect(prefetch).toHaveBeenCalledOnce();
    expect(stalled.connectionState).toBe('closed');
    transport.queryHost();
    await signal(host);
    await signal(answer);
    PC.all[1].open();
    late?.();
    lateMessage?.({ data: new ArrayBuffer(1) });
    lateIce?.({ candidate: { toJSON: () => ({ candidate: 'stale' }) } });
    expect(sent('ice')).toHaveLength(0);
    expect(events.onOpen).toHaveBeenCalledExactlyOnceWith('h', 'hs');
    expect(events.onClose).not.toHaveBeenCalled();
    expect(events.onMessage).not.toHaveBeenCalled();
    transport.retrySignal();
    expect(bus.retry).toHaveBeenCalledOnce();
    expect(transport.getPeerLink('h').open).toBe(true);
  });

  it.each(['failed', 'disconnected'])('treats %s as a failure even when Ch3 closes, then reconnects', async state => {
    start('g', 'gs');
    await signal(host);
    await signal(answer);
    const [pc] = PC.all;
    pc.open();
    pc.connectionState = state;
    pc.onconnectionstatechange?.();
    pc.channels[3].close();
    expect(events.onClose).toHaveBeenCalledExactlyOnceWith('h', 'hs', false);
    expect(offlineLogger.warn).toHaveBeenCalledWith('NET', 'PC failed', expect.objectContaining({
      epoch: 1, conn: state, reason: state === 'failed' ? 'failed' : 'control-closed',
    }));
    expect(pc.connectionState).toBe('closed');
    await signal(host);
    await signal(answer);
    PC.all[1].open();
    expect(transport.getPeerLink('h').open).toBe(true);
  });

  it('ignores disappearing stats pairs and unavailable samples after shutdown', async () => {
    start('g', 'gs');
    await signal(host);
    await signal(answer);
    const [pc] = PC.all;
    pc.stats.set('transport', { type: 'transport', selectedCandidatePairId: 'missing' });
    pc.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.getPeerLink('h').path).toBe('connecting');
    pc.stats.set('missing', { localCandidateId: 'a', remoteCandidateId: 'b' });
    pc.stats.set('a', { candidateType: 'relay' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(transport.getPeerLink('h')).toEqual({ path: 'relay', open: true, rttMs: -1 });
    vi.spyOn(pc, 'getStats').mockRejectedValueOnce(new Error('closing'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(transport.getPeerLink('h').rttMs).toBe(-1);
  });

  it('probes a fresh PC when network recovers on a relay link and seamlessly swaps without dropping on failure', async () => {
    start('g', 'gs');
    await signal(host);
    await signal(answer);
    const [relayPc] = PC.all;
    relayPc.stats.set('transport', { type: 'transport', selectedCandidatePairId: 'sel' });
    relayPc.stats.set('sel', { currentRoundTripTime: 0.4, localCandidateId: 'l', remoteCandidateId: 'r' });
    relayPc.stats.set('l', { candidateType: 'relay' });
    relayPc.stats.set('r', { candidateType: 'relay' });
    relayPc.open();
    await vi.advanceTimersByTimeAsync(1000);
    expect(transport.getPeerLink('h').path).toBe('relay');

    // Network flap: MQTT drops then recovers -> background probe starts without closing relayPc.
    bus.ready(false, 0);
    bus.ready(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(PC.all).toHaveLength(2);
    expect(relayPc.connectionState).not.toBe('closed');

    // If the probe fails, the live relay link stays intact and onClose is NOT fired.
    const failedProbe = PC.all[1];
    failedProbe.connectionState = 'failed';
    failedProbe.onconnectionstatechange?.();
    expect(events.onClose).not.toHaveBeenCalled();
    expect(transport.getPeerLink('h').open).toBe(true);

    // Next recovery succeeds on LAN -> activates new PC, calls onOpen first, then drops old relay PC.
    bus.ready(false, 0);
    bus.ready(true);
    await vi.advanceTimersByTimeAsync(0);
    const lanPc = PC.all[2];
    lanPc.stats.set('transport', { type: 'transport', selectedCandidatePairId: 'sel' });
    lanPc.stats.set('sel', { currentRoundTripTime: 0.008, localCandidateId: 'l', remoteCandidateId: 'r' });
    lanPc.stats.set('l', { candidateType: 'host', address: '192.168.1.1' });
    lanPc.stats.set('r', { candidateType: 'host', address: 'peer.local' });
    await signal({ ...answer, sdp: 'lan-answer' });
    lanPc.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(events.onOpen).toHaveBeenCalledTimes(2);
    expect(relayPc.connectionState).toBe('closed');
    expect(transport.getPeerLink('h')).toEqual({ open: true, path: 'lan', rttMs: 8 });
  });

  it('records only recognized candidate types and excludes address, SDP and free text from successful ICE diagnostics', async () => {
    start('g', 'gs');
    await signal(host);
    await signal(answer);
    const [pc] = PC.all;
    pc.ice('candidate:1 1 udp 1 192.168.1.5 50000 typ host');
    await signal({ ...answer, t: 'ice', candidates: [{ candidate: 'candidate:2 1 udp 2 private.local 50001 typ private-label' }] });
    pc.stats.set('transport', { type: 'transport', selectedCandidatePairId: 'pair' });
    pc.stats.set('pair', { localCandidateId: 'l', remoteCandidateId: 'r' });
    pc.stats.set('l', { candidateType: 'host', protocol: 'udp', address: '192.168.1.5' });
    pc.stats.set('r', { candidateType: 'private-label', protocol: 'private-protocol', address: 'private.local' });
    pc.open();
    await vi.advanceTimersByTimeAsync(1000);
    expect(offlineLogger.info).toHaveBeenCalledWith('NET', 'PC open', expect.objectContaining({
      localCands: 'host:1(v4:1,v6:0)', remoteCands: 'unknown:1(v4:0,v6:0,mdns:1)',
    }));
    expect(offlineLogger.info).toHaveBeenCalledWith('NET', 'PC path ipv4', expect.objectContaining({
      localCandidateType: 'host', remoteCandidateType: 'unknown',
    }));
    expect(JSON.stringify(vi.mocked(offlineLogger.info).mock.calls)).not.toMatch(/private|192\.168|sdp|candidate:/i);
  });

  it('logs detailed timeout diagnostics with candidate counts and retries answerer ICE candidates over QoS-0 MQTT', async () => {
    start('h', 'hs');
    transport.announceHost(1, 'h');
    await signal(offer);
    const [pc] = PC.all;
    pc.ice('candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host');
    pc.ice('candidate:2 1 udp 1677729535 2408:8207::5 50001 typ srflx');
    pc.ice('candidate:3 1 udp 16777215 162.159.192.1 50002 typ relay');
    await signal({ ...offer, t: 'ice', candidates: [{ candidate: 'candidate:9 1 udp 16777215 162.159.192.2 60000 typ relay' }] });
    vi.advanceTimersByTime(3000);
    // Answerer resends gathered candidates every 3s while still connecting so QoS-0 drops do not starve TURN!
    expect(sent('ice').length).toBeGreaterThanOrEqual(4);
    vi.advanceTimersByTime(7000);
    expect(offlineLogger.warn).toHaveBeenCalledWith('NET', 'PC timeout', expect.objectContaining({
      epoch: 1, reason: 'timeout', hasAnswer: true,
      localCands: 'host:1,srflx:1,relay:1(v4:2,v6:1)',
      remoteCands: 'relay:1(v4:1,v6:0)',
    }));
  });
});
