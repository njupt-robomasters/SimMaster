// ============================================================================
// Mock Trickle-ICE RTCPeerConnection + Negotiated DataChannel Fabric
// ============================================================================

class MockNegotiatedDataChannel {
  label: string;
  id: number;
  ordered: boolean;
  maxRetransmits?: number;
  binaryType = 'arraybuffer';
  readyState: RTCDataChannelState = 'connecting';
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  remote: MockNegotiatedDataChannel | null = null;

  constructor(label: string, init?: RTCDataChannelInit) {
    this.label = label;
    this.id = init?.id ?? -1;
    this.ordered = init?.ordered ?? true;
    this.maxRetransmits = init?.maxRetransmits;
  }

  send(data: Uint8Array | ArrayBuffer): void {
    if (this.readyState !== 'open' || !this.remote || this.remote.readyState !== 'open') {
      throw new Error('DataChannel not open');
    }
    const copy = data instanceof Uint8Array ? data.slice() : new Uint8Array(data).slice();
    const target = this.remote;
    queueMicrotask(() => {
      if (target.readyState === 'open') {
        target.onmessage?.({ data: copy.buffer } as MessageEvent);
      }
    });
  }

  markOpenStateOnly(): void {
    if (this.readyState !== 'connecting') return;
    this.readyState = 'open';
  }

  fireOnOpen(): void {
    if (this.readyState !== 'open') return;
    this.onopen?.({ type: 'open' } as Event);
  }

  close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.onclose?.({ type: 'close' } as Event);
  }
}

export class MockTrickleRtcFabric {
  requireReflexivePair = false;
  requireRelay = false;
  private readonly pcs = new Map<string, FakeTricklePc>();
  private nextPcId = 1;
  public failIce = false;
  public blockCandidateAddBeforeRemoteDescAssert = true;
  public totalIceCandidatesAdded = 0;
  public totalRollbacks = 0;
  public totalIceRestarts = 0;
  public readonly createdPcs: FakeTricklePc[] = [];

  createCtor(): typeof RTCPeerConnection {
    const fabric = this;
    return class BoundFakeTricklePc extends FakeTricklePc {
      constructor(cfg?: RTCConfiguration) {
        super(fabric, cfg);
      }
    } as unknown as typeof RTCPeerConnection;
  }

  registerPc(pc: FakeTricklePc): string {
    const id = `pc_${this.nextPcId++}`;
    this.pcs.set(id, pc);
    this.createdPcs.push(pc);
    return id;
  }

  getPc(id: string): FakeTricklePc | undefined {
    return this.pcs.get(id);
  }
}

export class FakeTricklePc {
  onicecandidateerror: ((ev: RTCPeerConnectionIceErrorEvent) => void) | null = null;
  readonly pcId: string;
  readonly config?: RTCConfiguration;
  signalingState: RTCSignalingState = 'stable';
  iceGatheringState: RTCIceGatheringState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  connectionState: RTCPeerConnectionState = 'new';
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null;
  oniceconnectionstatechange: ((ev: Event) => void) | null = null;
  onconnectionstatechange: ((ev: Event) => void) | null = null;

  readonly channels = new Map<number, MockNegotiatedDataChannel>();
  readonly addedRemoteCandidates: RTCIceCandidateInit[] = [];
  private readonly listeners = new Map<string, Set<(ev: Event) => void>>();
  private remotePcId: string | null = null;
  private paired = false;

  constructor(private readonly fabric: MockTrickleRtcFabric, config?: RTCConfiguration) {
    this.config = config;
    this.pcId = fabric.registerPc(this);
  }

  setConfiguration(config: RTCConfiguration): void {
    Object.assign(this.config!, config);
  }

  addEventListener(type: string, fn: (ev: Event) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: Event) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  private emit(type: string): void {
    const ev = { type } as Event;
    if (type === 'iceconnectionstatechange') this.oniceconnectionstatechange?.(ev);
    if (type === 'connectionstatechange') this.onconnectionstatechange?.(ev);
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  createDataChannel(label: string, init?: RTCDataChannelInit): RTCDataChannel {
    const ch = new MockNegotiatedDataChannel(label, init);
    if (typeof init?.id === 'number') {
      this.channels.set(init.id, ch);
    }
    return ch as unknown as RTCDataChannel;
  }

  async createOffer(opts?: RTCOfferOptions): Promise<RTCSessionDescriptionInit> {
    if (opts?.iceRestart) this.fabric.totalIceRestarts += 1;
    return { type: 'offer', sdp: `v=0\r\no=- ${this.pcId} 1 IN IP4 127.0.0.1\r\na=pcid:${this.pcId}\r\n` };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: `v=0\r\no=- ${this.pcId} 1 IN IP4 127.0.0.1\r\na=pcid:${this.pcId}\r\n` };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    if (desc.type === 'rollback') {
      this.fabric.totalRollbacks += 1;
      this.localDescription = null;
      this.signalingState = 'stable';
      return;
    }
    this.localDescription = { ...desc };
    if (desc.type === 'offer') this.signalingState = 'have-local-offer';
    else if (desc.type === 'answer') this.signalingState = 'stable';

    // Simulate real-time Trickle ICE: gathering stays 'gathering' while candidates trickle out asynchronously
    this.iceGatheringState = 'gathering';
    queueMicrotask(() => {
      if (this.connectionState === 'closed') return;
      if (this.fabric.requireReflexivePair || this.fabric.requireRelay) {
        this.emitCandidate('host');
        return;
      }
      const candStr = `candidate:1 1 udp 2122260223 203.0.113.10 54321 typ srflx pc=${this.pcId}`;
      this.onicecandidate?.({
        candidate: {
          candidate: candStr,
          sdpMid: '0',
          sdpMLineIndex: 0,
          toJSON: () => ({ candidate: candStr, sdpMid: '0', sdpMLineIndex: 0 }),
        },
      } as unknown as RTCPeerConnectionIceEvent);
      this.iceGatheringState = 'complete';
      this.onicecandidate?.({ candidate: null } as unknown as RTCPeerConnectionIceEvent);
    });
    this.tryCompletePair();
  }

  emitCandidate(type: 'host' | 'srflx' | 'relay'): void {
    const address = type === 'host' ? '192.168.0.3' : '203.0.113.' + this.pcId.slice(-1);
    const candidate = 'candidate:1 1 udp 1694498815 ' + address + ' 51001 typ ' + type;
    this.onicecandidate?.({ candidate: { candidate, sdpMid: '0', sdpMLineIndex: 0 } } as RTCPeerConnectionIceEvent);
  }

  finishGathering(): void {
    this.iceGatheringState = 'complete';
    this.onicecandidate?.({ candidate: null } as RTCPeerConnectionIceEvent);
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = { ...desc };
    const match = desc.sdp?.match(/a=pcid:(pc_\d+)/);
    if (match) this.remotePcId = match[1];
    if (desc.type === 'offer') this.signalingState = 'have-remote-offer';
    else if (desc.type === 'answer') this.signalingState = 'stable';
    this.tryCompletePair();
  }

  async addIceCandidate(cand: RTCIceCandidateInit): Promise<void> {
    if (this.fabric.blockCandidateAddBeforeRemoteDescAssert && !this.remoteDescription) {
      throw new Error('InvalidStateError: remoteDescription is null');
    }
    this.addedRemoteCandidates.push(cand);
    this.fabric.totalIceCandidatesAdded += 1;
    this.tryCompletePair();
  }

  restartIce(): void {
    this.fabric.totalIceRestarts += 1;
  }

  simulateIceFailed(): void {
    this.iceConnectionState = 'failed';
    this.connectionState = 'failed';
    this.emit('iceconnectionstatechange');
    this.emit('connectionstatechange');
  }

  async getStats(): Promise<RTCStatsReport> {
    const map = new Map<string, Record<string, unknown>>([
      ['t1', { id: 't1', type: 'transport', selectedCandidatePairId: 'cp1' }],
      [
        'cp1',
        {
          id: 'cp1',
          type: 'candidate-pair',
          state: 'succeeded',
          nominated: true,
          localCandidateId: 'lc1',
          remoteCandidateId: 'rc1',
          currentRoundTripTime: 0.028,
        },
      ],
      ['lc1', { id: 'lc1', type: 'local-candidate', candidateType: this.config?.iceTransportPolicy === 'relay' ? 'relay' : 'srflx', ip: '203.0.113.10', protocol: 'udp' }],
      ['rc1', { id: 'rc1', type: 'remote-candidate', candidateType: this.config?.iceTransportPolicy === 'relay' ? 'relay' : 'srflx', ip: '198.51.100.22', protocol: 'udp' }],
    ]);
    return map as unknown as RTCStatsReport;
  }

  close(): void {
    if (this.connectionState === 'closed') return;
    this.connectionState = 'closed';
    this.iceConnectionState = 'closed';
    for (const ch of this.channels.values()) ch.close();
    this.emit('iceconnectionstatechange');
    this.emit('connectionstatechange');
  }

  private tryCompletePair(): void {
    if (this.paired || !this.localDescription || !this.remoteDescription || !this.remotePcId) return;
    const remote = this.fabric.getPc(this.remotePcId);
    if (!remote || !remote.localDescription || !remote.remoteDescription) return;
    if (this.addedRemoteCandidates.length === 0 || remote.addedRemoteCandidates.length === 0) return;
    if (this.fabric.requireReflexivePair || this.fabric.requireRelay) {
      const kind = this.fabric.requireRelay ? 'typ relay' : 'typ srflx';
      if (![this, remote].every((peer) => peer.addedRemoteCandidates.some((c) => c.candidate?.includes(kind)))) return;
    }

    if (this.fabric.failIce) {
      queueMicrotask(() => {
        if (this.connectionState !== 'closed') this.simulateIceFailed();
        if (remote.connectionState !== 'closed') remote.simulateIceFailed();
      });
      return;
    }

    this.paired = true;
    remote.paired = true;

    for (const [id, ch] of this.channels.entries()) {
      const remoteCh = remote.channels.get(id);
      if (remoteCh) {
        ch.remote = remoteCh;
        remoteCh.remote = ch;
      }
    }

    queueMicrotask(() => {
      if (this.connectionState === 'closed' || remote.connectionState === 'closed') return;
      this.iceConnectionState = 'connected';
      this.connectionState = 'connected';
      remote.iceConnectionState = 'connected';
      remote.connectionState = 'connected';
      this.emit('iceconnectionstatechange');
      this.emit('connectionstatechange');
      remote.emit('iceconnectionstatechange');
      remote.emit('connectionstatechange');
      for (const ch of this.channels.values()) ch.markOpenStateOnly();
      for (const ch of remote.channels.values()) ch.markOpenStateOnly();
      for (const ch of this.channels.values()) ch.fireOnOpen();
      for (const ch of remote.channels.values()) ch.fireOnOpen();
    });
  }
}
