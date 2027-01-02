// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveCanManageRoom } from '@/app/ArenaViewportController';
import { formatMultiplayerErrorToast } from '@/app/runtime/RuntimeCommandRegistrar';
import { DEFAULT_WEB_CAPABILITIES, type RoomDirectoryEntry, type RoomMemberView } from '@/contracts';
import type { MultiplayerSnapshot, UnifiedMultiplayerManager } from '@/net';
import { initialRoom } from '@/net/multiplayer/roomShareAndDirectory';
import { APP_VERSION } from '@/net/ProtoCodec';
import { useAppStore } from '@/store';
import { deriveIsMultiplayerHost } from '@/ui/panels/SettingsOverlay';
import { HudRoomPanel } from '../HudRoomPanel';

beforeEach(() => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  return () => language.mockRestore();
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const JOINING_ROOM: RoomDirectoryEntry = {
  protocolVersion: APP_VERSION,
  roomCode: '999999',
  roomName: 'Room 999999',
  format: '3V3',
  memberCount: 1,
  hasPassword: false,
};

let mountHost: HTMLDivElement | null = null;
let root: Root | null = null;

function mountElement(node: React.ReactElement): HTMLDivElement {
  mountHost = document.createElement('div');
  document.body.appendChild(mountHost);
  root = createRoot(mountHost);
  act(() => { root!.render(node); });
  return mountHost;
}

function makeFakeMultiplayer(initial: Partial<MultiplayerSnapshot>) {
  let snap: MultiplayerSnapshot = {
    ...initialRoom(DEFAULT_WEB_CAPABILITIES),
    status: 'joining',
    roomCode: JOINING_ROOM.roomCode,
    roomName: JOINING_ROOM.roomName,
    format: JOINING_ROOM.format,
    arenaId: 'rmul2027_3v3',
    ...initial,
  };
  const listeners = new Set<(s: MultiplayerSnapshot) => void>();
  const retryRoomConnection = vi.fn(() => {
    snap = { ...snap, status: 'joining', lastError: null };
    for (const l of listeners) l(snap);
    return true;
  });

  const manager = {
    getSnapshot: () => snap,
    getSelfPeerId: () => '1000-0000-0099',
    subscribe: (l: (s: MultiplayerSnapshot) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    retryRoomConnection,
    emit: (patch: Partial<MultiplayerSnapshot>) => {
      snap = { ...snap, ...patch };
      for (const l of listeners) l(snap);
    },
  };
  return manager;
}

beforeEach(() => {
  useAppStore.getState().resetStore();
  document.body.innerHTML = '';
});

afterEach(() => {
  if (root) {
    act(() => { root!.unmount(); });
    root = null;
  }
  mountHost?.remove();
  mountHost = null;
});

describe('WT-55: Guest Joining Role Truth (NEVER Falsely Displays 房主)', () => {
  it('shows 连接中… (NEVER 房主), disables host/fairness actions, displays diagnostic + retry on error, and converges to 成员 when Host joins', () => {
    useAppStore.getState().setIdentity({
      version: 1,
      algorithm: 'Ed25519',
      publicPlayerId: '1000-0000-0099',
      displayName: 'GuestBravo',
      publicKeyB64: 'pub',
      privateKeyB64: 'priv',
      identityCode: 'pem',
      createdAtIso: '2026-12-26T00:00:00.000Z',
    });
    useAppStore.getState().setCurrentRoom(JOINING_ROOM);
    useAppStore.getState().setRoomMembers([]);

    const fakeMp = makeFakeMultiplayer({ status: 'joining', isHost: false, lastError: null });

    const host = mountElement(
      <HudRoomPanel inline defaultExpanded defaultTab="members" multiplayer={fakeMp as unknown as UnifiedMultiplayerManager} />,
    );

    // 1. Capsule role badge MUST say 连接中…, NEVER 房主 or 代理房主!
    const badge = host.querySelector('[data-capsule-role-badge]')!;
    expect(badge.textContent?.trim()).toBe('连接中…');
    expect(badge.textContent).not.toContain('房主');

    // 2. Popover MUST NOT show a ★ 房主 owner badge on the guest placeholder, and MUST show connecting banner!
    const popover = document.body.querySelector('[data-room-popover]')!;
    expect(popover.querySelector('[data-member-owner-badge]')).toBeNull();
    expect(popover.querySelector('[data-member-batch-toolbar]')).toBeNull();
    const banner = popover.querySelector('[data-guest-connection-banner]')!;
    expect(banner).not.toBeNull();
    expect(banner.getAttribute('data-guest-connection-state')).toBe('joining');
    expect(banner.textContent).toContain('正在通过信令连接房主');

    // 3. Switching to 房间设置 -> strictly read-only for joining guest!
    act(() => {
      popover.querySelector('[data-room-tab="settings"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(popover.querySelector('[data-fairness-readonly-banner]')).not.toBeNull();
    const switches = Array.from(popover.querySelectorAll('button[role="switch"]')) as HTMLButtonElement[];
    expect(switches.length).toBeGreaterThan(0);
    expect(switches.every((sw) => sw.disabled)).toBe(true);

    // 4. Join times out -> badge switches to 未连接 (NEVER 房主!), shows diagnostic + retry button
    act(() => {
      fakeMp.emit({ status: 'error', lastError: '暂时无法连接房主' });
    });
    expect(host.querySelector('[data-capsule-role-badge]')?.textContent?.trim()).toBe('未连接');
    const errBanner = popover.querySelector('[data-guest-connection-banner]')!;
    expect(errBanner.getAttribute('data-guest-connection-state')).toBe('error');
    expect(errBanner.textContent).toContain('暂时无法连接房主');

    const retryBtn = popover.querySelector('[data-retry-join-btn]')!;
    expect(retryBtn).not.toBeNull();
    act(() => {
      retryBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(fakeMp.retryRoomConnection).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-capsule-role-badge]')?.textContent?.trim()).toBe('连接中…');

    // 5. Host connects and sends authoritative 2-member roster -> badge becomes 成员, banner disappears, Host shows 房主!
    const authoritativeMembers: RoomMemberView[] = [
      {
        uid: '1000-0000-0001',
        joinSeq: 1,
        displayName: 'HostAlpha',
        role: 1,
        robotId: 0,
        profileId: 'wheel_leg',
        isReady: true,
        isAdmin: true,
        isOnline: true,
        isVerifiedIdentity: true,
        connectionPath: 'ipv4',
        rttMs: 22,
        hasLocalEngine: false,
      },
      {
        uid: '1000-0000-0099',
        joinSeq: 2,
        displayName: 'GuestBravo',
        role: 1,
        robotId: 0,
        profileId: 'wheel_leg',
        isReady: false,
        isAdmin: false,
        isOnline: true,
        isVerifiedIdentity: true,
        connectionPath: 'ipv4',
        rttMs: 22,
        hasLocalEngine: false,
      },
    ];
    act(() => {
      useAppStore.getState().setRoomMembers(authoritativeMembers);
      const hostUid = authoritativeMembers[0].uid;
      useAppStore.setState({ hostUid, ownerUid: hostUid });
      fakeMp.emit({ status: 'connected', lastError: null, members: authoritativeMembers, hostUid, ownerUid: hostUid });
    });
    expect(host.querySelector('[data-capsule-role-badge]')?.textContent?.trim()).toBe('成员');
    expect(popover.querySelector('[data-guest-connection-banner]')).toBeNull();
  });

  it('does not grant room permissions while the guest is waiting for WELCOME', () => {
    const pending = { currentRoom: JOINING_ROOM, hostUid: null, localPublicPlayerId: '1000-0000-0099' };
    expect(deriveIsMultiplayerHost(pending)).toBe(false);
    expect(deriveCanManageRoom({ ...pending, roomMembers: [] })).toBe(false);
  });

  it.each([
    '房间密码错误',
    '房间版本 (v9.9.9) 与当前客户端 (' + APP_VERSION + ') 不一致，无法加入',
  ])('preserves the specific join warning %s', message => {
    expect(formatMultiplayerErrorToast(message)).toEqual({ kind: 'warning', message });
  });
});
