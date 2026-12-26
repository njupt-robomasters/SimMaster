import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Room as TrysteroRoom } from 'trystero';
import {
  WebRtcRoomTransport,
  createQuietRtcPeerConnectionClass,
  isBenignRtcCloseError,
} from '../WebRtcRoomTransport';

function makeChromiumSctpCloseErrorEvent() {
  return {
    type: 'error',
    error: {
      errorDetail: 'sctp-failure',
      sctpCauseCode: 12,
      message: 'User-Initiated Abort, reason=Close called',
    },
  } as unknown as Event;
}

class FakeRtcDataChannel {
  label: string;
  binaryType = 'blob';
  readyState: RTCDataChannelState = 'open';
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: Event) => void) | null = null;
  private _onerror: ((ev: Event) => void) | null = null;

  constructor(label: string) {
    this.label = label;
  }

  get onerror(): ((ev: Event) => void) | null {
    return this._onerror;
  }

  set onerror(fn: ((ev: Event) => void) | null) {
    this._onerror = fn;
  }

  triggerError(ev: Event): void {
    this._onerror?.(ev);
  }

  close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.triggerError(makeChromiumSctpCloseErrorEvent());
    this.onclose?.({ type: 'close' } as Event);
  }
}

class FakeRtcPeerConnection {
  connectionState: RTCPeerConnectionState = 'connected';
  private _ondatachannel: ((ev: RTCDataChannelEvent) => void) | null = null;
  readonly createdChannels: FakeRtcDataChannel[] = [];

  constructor(_config?: RTCConfiguration) {}

  get ondatachannel(): ((ev: RTCDataChannelEvent) => void) | null {
    return this._ondatachannel;
  }

  set ondatachannel(fn: ((ev: RTCDataChannelEvent) => void) | null) {
    this._ondatachannel = fn;
  }

  createDataChannel(label: string, _init?: RTCDataChannelInit): RTCDataChannel {
    const dc = new FakeRtcDataChannel(label);
    this.createdChannels.push(dc);
    return dc as unknown as RTCDataChannel;
  }

  simulateIncomingDataChannel(label = 'data'): FakeRtcDataChannel {
    const dc = new FakeRtcDataChannel(label);
    this.createdChannels.push(dc);
    this._ondatachannel?.({ channel: dc } as unknown as RTCDataChannelEvent);
    return dc;
  }

  async getStats(): Promise<RTCStatsReport> {
    return new Map() as unknown as RTCStatsReport;
  }

  close(): void {
    this.connectionState = 'closed';
    for (const dc of this.createdChannels) {
      dc.triggerError(makeChromiumSctpCloseErrorEvent());
    }
  }
}

describe('WebRTC Intentional Disconnect Cleanliness (Zero console.error)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('classifies Chromium SCTP User-Initiated Abort close events cleanly without masking real errors', () => {
    expect(isBenignRtcCloseError(makeChromiumSctpCloseErrorEvent())).toBe(true);
    expect(
      isBenignRtcCloseError({
        error: { errorDetail: 'sctp-failure', message: 'User-Initiated Abort, reason=Close called' },
      }),
    ).toBe(true);
    expect(
      isBenignRtcCloseError({
        error: { errorDetail: 'dtls-failure', message: 'DTLS handshake failed' },
      }),
    ).toBe(false);
    expect(isBenignRtcCloseError(null)).toBe(false);
  });

  it('silences negotiated ch0..ch3 and Trystero MQTT+Nostr data channels during intentional close() with ZERO console.error', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const QuietPc = createQuietRtcPeerConnectionClass(
      FakeRtcPeerConnection as unknown as typeof RTCPeerConnection,
    );

    const createdPcs: FakeRtcPeerConnection[] = [];
    const trysteroDataChannels: FakeRtcDataChannel[] = [];
    let leaveCalls = 0;

    const strategyLoader = async (kind: 'mqtt' | 'nostr') => ({
      kind,
      selfId: 'self-guest',
      joinRoom: () => {
        const pc = new QuietPc() as unknown as FakeRtcPeerConnection;
        createdPcs.push(pc);

        // Simulate Trystero's internal `'data'` channel where room.js binds `error: err => console.error(err)`
        // (initiator uses `createDataChannel`, non-initiator binds `pc.ondatachannel` before remote channel opens)
        let internalDc: FakeRtcDataChannel;
        if (kind === 'mqtt') {
          internalDc = pc.createDataChannel('data') as unknown as FakeRtcDataChannel;
          internalDc.onerror = (ev: Event) => {
            console.error(ev);
          };
        } else {
          pc.ondatachannel = (ev: RTCDataChannelEvent) => {
            ev.channel.onerror = (errEv: Event) => {
              console.error(errEv);
            };
          };
          internalDc = pc.simulateIncomingDataChannel('data');
        }
        trysteroDataChannels.push(internalDc);

        let onPeerJoinCb: ((id: string) => void) | undefined;
        let onPeerLeaveCb: ((id: string) => void) | undefined;

        const room = {
          makeAction: (() => [async () => [], () => {}, () => {}]) as TrysteroRoom['makeAction'],
          getPeers: () => ({ 'peer-host': pc as unknown as RTCPeerConnection }),
          onPeerJoin: (cb: (id: string) => void) => {
            onPeerJoinCb = cb;
            queueMicrotask(() => onPeerJoinCb?.('peer-host'));
          },
          onPeerLeave: (cb: (id: string) => void) => {
            onPeerLeaveCb = cb;
          },
          leave: async () => {
            leaveCalls++;
            // Simulate remote host immediately closing its PC while guest is in leave()'s 99ms window
            for (const dc of trysteroDataChannels) {
              dc.triggerError(makeChromiumSctpCloseErrorEvent());
            }
            pc.close();
            onPeerLeaveCb?.('peer-host');
          },
        } as unknown as TrysteroRoom;
        return room;
      },
    });

    const onPeerJoin = vi.fn();
    const transport = new WebRtcRoomTransport(
      {
        roomCode: '654321',
        iceServers: [],
        strategies: ['mqtt', 'nostr'],
        strategyLoader,
      },
      { onPeerJoin },
    );

    await transport.connect();
    await Promise.resolve();
    await Promise.resolve();

    expect(onPeerJoin).toHaveBeenCalledWith('peer-host');
    // MQTT peer gets 1 Trystero 'data' channel + 4 negotiated channels (ch0-pose..ch3-control)
    const negotiatedChannels = createdPcs[0].createdChannels.filter((c) => c.label.startsWith('ch'));
    expect(negotiatedChannels.map((c) => c.label)).toEqual([
      'ch0-pose',
      'ch1-state',
      'ch2-combat',
      'ch3-control',
    ]);
    for (const ch of negotiatedChannels) {
      expect(typeof ch.onerror).toBe('function');
    }

    // Intentional leave / host kick teardown -> must emit ZERO console.error across both strategies
    await transport.close();

    expect(leaveCalls).toBe(2);
    expect(errorSpy).not.toHaveBeenCalled();
    for (const ch of negotiatedChannels) {
      expect(ch.readyState).toBe('closed');
      expect(ch.onmessage).toBeNull();
    }
  });

  it('still forwards unexpected non-close RTC errors on active peers when not tearing down', () => {
    const QuietPc = createQuietRtcPeerConnectionClass(
      FakeRtcPeerConnection as unknown as typeof RTCPeerConnection,
    );
    const pc = new QuietPc() as unknown as FakeRtcPeerConnection;
    const dc = pc.createDataChannel('data') as unknown as FakeRtcDataChannel;
    const observedErrors: Event[] = [];
    dc.onerror = (ev: Event) => {
      observedErrors.push(ev);
    };

    // Benign remote SCTP abort is suppressed even while local PC is still open (Host kicked Guest)
    dc.triggerError(makeChromiumSctpCloseErrorEvent());
    expect(observedErrors).toHaveLength(0);

    // Genuine DTLS/transport error still propagates
    const realErr = {
      type: 'error',
      error: { errorDetail: 'dtls-failure', message: 'DTLS failure' },
    } as unknown as Event;
    dc.triggerError(realErr);
    expect(observedErrors).toEqual([realErr]);
  });
});
