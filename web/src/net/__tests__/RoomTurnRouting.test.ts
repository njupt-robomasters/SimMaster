import { describe, expect, it, vi } from 'vitest';
import type { DataChannelIndex } from '@/contracts';
import type { WebRtcRoomTransport } from '../WebRtcRoomTransport';
import type { OverlayRelayPlane } from '../mesh';
import { recoveryRoom } from './roomRecoveryFixture';

interface Outbound {
  sendRawChannelBytes(channel: DataChannelIndex, bytes: Uint8Array, target?: string): void;
  overlayRelay: OverlayRelayPlane;
  webrtcTransport: WebRtcRoomTransport;
}

describe('TURN direct link routing', () => {
  it.each([undefined, 'room-password'])('uses the overlay decision for unicast and broadcast exactly once (password %s)', async password => {
    const room = await recoveryRoom(undefined, ['a', 'b'], password);
    try {
      const out = room.host as unknown as Outbound;
      const sendDirect = vi.spyOn(out.webrtcTransport, 'send').mockImplementation(() => {});
      const sendIndirect = vi.spyOn(out.overlayRelay, 'sendIndirectUnicast').mockImplementation(
        (_channel, _bytes, target) => target === 'a',
      );
      const broadcast = vi.spyOn(out.overlayRelay, 'broadcastToIndirectPeers').mockReturnValue(0);
      vi.spyOn(out.webrtcTransport, 'getPeerDiagnosis').mockImplementation(id => ({
        path: id === 'a' ? 'ipv4-stun' : 'ipv6-direct', rttMs: 10, inspectedAtMs: Date.now(),
      }));
      const bytes = Uint8Array.of(4, 7, 8);
      out.sendRawChannelBytes(1, bytes, 'a');
      expect(sendIndirect).toHaveBeenCalledExactlyOnceWith(1, bytes, 'a');
      expect(sendDirect).not.toHaveBeenCalled();
      out.sendRawChannelBytes(0, bytes, 'b');
      expect(sendDirect).toHaveBeenCalledExactlyOnceWith(0, bytes, 'b');
      sendDirect.mockClear();
      sendIndirect.mockClear();

      out.sendRawChannelBytes(2, bytes);
      // The overlay has the remote LSA as well as local diagnosis. It alone chooses the path.
      expect(sendIndirect).toHaveBeenCalledWith(2, bytes, 'a');
      expect(sendIndirect).toHaveBeenCalledWith(2, bytes, 'b');
      expect(sendIndirect).toHaveBeenCalledTimes(2);
      expect(sendDirect).toHaveBeenCalledExactlyOnceWith(2, bytes, 'b');
      expect(broadcast).toHaveBeenCalledTimes(password ? 0 : 1);

      // A stale/expensive route or a dropped relay returns false. Use the still-live TURN channel immediately.
      sendDirect.mockClear();
      sendIndirect.mockReturnValue(false);
      out.sendRawChannelBytes(1, bytes, 'a');
      expect(sendDirect).toHaveBeenCalledExactlyOnceWith(1, bytes, 'a');
      sendDirect.mockClear();
      sendIndirect.mockClear();
      sendIndirect.mockReturnValue(true);
      room.host.getHostMigrationController().broadcastHostHeartbeat('a', 3);
      expect(sendDirect).toHaveBeenCalledExactlyOnceWith(3, expect.any(Uint8Array), 'a');
      expect(sendIndirect).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      await room.dispose();
    }
  });

  it('requires a verified online player or admin to relay a directly reachable origin', async () => {
    const room = await recoveryRoom();
    try {
      const out = room.host as unknown as Outbound;
      const { callbacks } = out.overlayRelay as unknown as {
        callbacks: { isIngressRelayAllowed(ingress: string, origin: string): boolean };
      };
      expect(callbacks.isIngressRelayAllowed('b', 'a')).toBe(true);
      expect(callbacks.isIngressRelayAllowed('unverified', 'a')).toBe(false);
      expect(room.guests[1].selectSeat(0, 1).ok).toBe(true);
      await vi.waitFor(() => expect(callbacks.isIngressRelayAllowed('b', 'a')).toBe(false));
      expect(room.host.setMemberAdmin('b', true)).toBe(true);
      expect(callbacks.isIngressRelayAllowed('b', 'a')).toBe(true);
      expect(room.host.kickPeer('a')).toBe(true);
      expect(callbacks.isIngressRelayAllowed('b', 'a')).toBe(false);
    } finally {
      await room.dispose();
    }
  });
});
