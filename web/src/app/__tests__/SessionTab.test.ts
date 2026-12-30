import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RoomMemberView } from '@/contracts';
import type { MultiplayerSnapshot } from '@/net/UnifiedMultiplayerManager';
import { MemoryStorage } from '@/net/__tests__/roomBus';
import { bindRoomUnloadGuard, claimSessionTab, ownsResumeSession, SESSION_STORAGE_KEY } from '../SessionTab';

function tab(type: string, lock = true) {
  const sessionStorage = new MemoryStorage();
  sessionStorage.setItem(SESSION_STORAGE_KEY, 'private-room');
  const location = { reload: vi.fn() };
  const window = Object.assign(new EventTarget(), { sessionStorage, location, setInterval, clearInterval });
  vi.stubGlobal('window', window);
  vi.stubGlobal('performance', { getEntriesByType: () => [{ type }] });
  vi.stubGlobal('navigator', { locks: { request: async (_: string, _mode: unknown, use: (held: object | null) => unknown) =>
    use(lock ? {} : null) } });
  return { window, saved: () => sessionStorage.getItem(SESSION_STORAGE_KEY) };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Tab-bound room lifetime', () => {
  it.each(['navigate', 'back_forward', 'prerender', 'unknown'])('discards a cloned session on %s', async type => {
    const { window, saved } = tab(type);
    await claimSessionTab();
    expect(ownsResumeSession()).toBe(true);
    expect(saved()).toBeNull();
    window.dispatchEvent(new Event('pagehide'));
    expect(ownsResumeSession()).toBe(false);
  });

  it('only keeps a primary reload, then purges stale state on BFCache entry', async () => {
    const { window, saved } = tab('reload');
    await claimSessionTab();
    expect(saved()).toBe('private-room');
    window.dispatchEvent(new Event('pagehide'));
    expect(ownsResumeSession()).toBe(false);
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    expect(saved()).toBeNull();
    expect(window.location.reload).toHaveBeenCalledOnce();
    const other = tab('reload', false);
    await claimSessionTab();
    expect(other.saved()).toBeNull();
    expect(ownsResumeSession()).toBe(false);
  });

  it('does not steal an active fallback lease when Web Locks are unavailable', async () => {
    const { saved } = tab('reload');
    vi.stubGlobal('navigator', {});
    const local = new MemoryStorage();
    local.setItem('simmaster.resume.writer', 'other:' + (Date.now() + 60_000));
    vi.stubGlobal('localStorage', local);
    await claimSessionTab();
    expect(saved()).toBeNull();
    expect(ownsResumeSession()).toBe(false);
  });

  it('warns verified drivers and administrators, never spectators, and removes listeners on exit', () => {
    const { window } = tab('navigate');
    const lifetime = new AbortController();
    const member = { peerId: 'self', role: 1, robotId: 0, isVerifiedIdentity: true } as RoomMemberView;
    const state = { roomId: 'room', members: [member] } as MultiplayerSnapshot;
    let update!: (snapshot: MultiplayerSnapshot) => void;
    const unsubscribe = vi.fn();
    bindRoomUnloadGuard({
      getSnapshot: () => state, getSelfPeerId: () => 'self',
      subscribe: listener => { update = listener; return unsubscribe; },
    }, lifetime.signal);
    const warned = (patch: Partial<RoomMemberView>) => {
      Object.assign(member, patch);
      update(state);
      const event = new Event('beforeunload', { cancelable: true });
      Object.defineProperty(event, 'returnValue', { writable: true, value: '' });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(warned({})).toBe(false);
    expect(warned({ role: 0, robotId: 3 })).toBe(true);
    expect(warned({ role: 1, robotId: 0 })).toBe(false);
    expect(warned({ isAdmin: true })).toBe(true);
    expect(warned({ isVerifiedIdentity: false })).toBe(false);
    expect(warned({ isVerifiedIdentity: true, isAdmin: false, isOwner: true })).toBe(true);
    lifetime.abort();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
  });
});
