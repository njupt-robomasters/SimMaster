import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RoomMemberView } from '@/contracts';
import type { MultiplayerSnapshot } from '@/net/UnifiedMultiplayerManager';
import { MemoryStorage } from '@/net/__tests__/roomBus';
import { bindRoomUnloadGuard, claimSessionTab, ownsResumeSession, SESSION_STORAGE_KEY } from '../SessionTab';

function tab(type: string) {
  const sessionStorage = new MemoryStorage();
  sessionStorage.setItem(SESSION_STORAGE_KEY, 'private-room');
  const location = { reload: vi.fn() };
  const window = Object.assign(new EventTarget(), { sessionStorage, location, setInterval, clearInterval });
  vi.stubGlobal('window', window);
  vi.stubGlobal('performance', { getEntriesByType: () => [{ type }] });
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

  it('keeps a reload, then purges stale state on BFCache entry', async () => {
    const { window, saved } = tab('reload');
    await claimSessionTab();
    expect(saved()).toBe('private-room');
    window.dispatchEvent(new Event('pagehide'));
    expect(ownsResumeSession()).toBe(false);
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    expect(saved()).toBeNull();
    expect(window.location.reload).toHaveBeenCalledOnce();
  });

  it('allows each tab to resume its own session without a shared lease', () => {
    const first = tab('reload');
    claimSessionTab();
    const second = tab('navigate');
    claimSessionTab();
    expect(first.saved()).toBe('private-room');
    expect(second.saved()).toBeNull();
    expect(ownsResumeSession()).toBe(true);
  });

  it('closes the transport on pagehide once, preserving the resume record', () => {
    const { window, saved } = tab('reload');
    claimSessionTab();
    const dispose = vi.fn(async () => {});
    const unsubscribe = vi.fn();
    bindRoomUnloadGuard({
      dispose, getSnapshot: () => ({ roomCode: null, members: [] }) as unknown as MultiplayerSnapshot,
      getSelfPeerId: () => '', subscribe: () => unsubscribe,
    }, new AbortController().signal, false);
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pagehide'));
    expect(dispose).toHaveBeenCalledOnce();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(saved()).toBe('private-room');
    expect(ownsResumeSession()).toBe(false);
  });

  it('warns verified drivers and administrators, never spectators, and removes listeners on exit', () => {
    const { window } = tab('navigate');
    const lifetime = new AbortController();
    const member = { uid: 'self', role: 1, robotId: 0, isVerifiedIdentity: true } as RoomMemberView;
    const state = { roomCode: '123456', members: [member] } as MultiplayerSnapshot;
    let update!: (snapshot: MultiplayerSnapshot) => void;
    const unsubscribe = vi.fn();
    bindRoomUnloadGuard({
      dispose: vi.fn(), getSnapshot: () => state, getSelfPeerId: () => 'self',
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
    state.hostUid = 'self';
    expect(warned({ isVerifiedIdentity: true, isAdmin: false })).toBe(true);
    lifetime.abort();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
  });
});
