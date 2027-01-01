import { describe, expect, it, vi } from 'vitest';
import { NatTypeDetector } from '../NatTypeDetector';
import { classifyNat, DEFAULT_STUN_SERVERS } from '../StunProbe';
import { candidatePath } from '../rtcDiagnostics';
import { getRttColor } from '@/ui/arena/room/roomMemberLinks';

const [a, b] = DEFAULT_STUN_SERVERS.map(s => s.url);
const first = { address: '203.0.113.1', port: 1111, url: a, relatedAddress: '0.0.0.0', relatedPort: 0 };
const second = { ...first, url: b, port: 2222 };
const split = { ...second, address: '198.51.100.1' };

describe('ICE diagnostics', () => {
  it('compares ports per exit, handles masked raddr and collapsed mappings', () => {
    expect(classifyNat([first, second], new Map())).toBe('symmetric');
    expect(classifyNat([first, split], new Map())).toBe('unknown');
    expect(classifyNat([first], new Map([[b, { mappings: [second], timedOut: false }]]))).toBe('cone');
  });
  it('retests on a network change and stops listening on disposal', async () => {
    const connection = new EventTarget();
    vi.stubGlobal('navigator', { connection });
    const probe = vi.fn(async () => ({ mappings: [first, second], timedOut: false }));
    const detector = new NatTypeDetector(DEFAULT_STUN_SERVERS.slice(0, 2), probe);
    try {
      detector.ensure();
      await vi.waitFor(() => expect(detector.snapshot().natType).toBe('symmetric'));
      probe.mockResolvedValue({ mappings: [first], timedOut: false });
      connection.dispatchEvent(new Event('change'));
      await vi.waitFor(() => expect(detector.snapshot().natType).toBe('cone'));
      detector.stop();
      connection.dispatchEvent(new Event('change'));
      expect(probe).toHaveBeenCalledTimes(6);
    } finally { detector.stop(); vi.unstubAllGlobals(); }
  });
  it('distinguishes local and public host candidates and shades relay RTTs', () => {
    const host = (address: string) => ({ address, candidateType: 'host' });
    expect(candidatePath(host('fe80::abcd'), host('fd12::cc'))).toBe('lan');
    expect(candidatePath(host('2001:db8::5'), host('2001:db8::6'))).toBe('ipv6');
    expect([79, 80, 200, 500, 600].map(getRttColor)).toEqual(['#36D97C', '#38BDF8', '#F4A261', '#F4A261', '#FF6B77']);
  });
});
