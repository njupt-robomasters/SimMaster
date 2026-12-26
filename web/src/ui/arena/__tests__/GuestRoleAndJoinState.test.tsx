// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveCanManageRoom } from '@/app/ArenaViewportController';
import { formatMultiplayerErrorToast } from '@/app/runtime/RuntimeCommandRegistrar';
import { createDefaultMatchFormations, type HostMigrationSnapshot, type RoomDirectoryEntry, type RoomMemberView } from '@/contracts';
import type { MultiplayerSnapshot, UnifiedMultiplayerManager } from '@/net';
import { useAppStore } from '@/store';
import { deriveIsMultiplayerHost } from '@/ui/panels/SettingsOverlay';
import { HudRoomPanel, deriveHostMigrationStatus } from '../HudRoomPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const JOINING_ROOM: RoomDirectoryEntry = {
  roomId: 'room_999999',
  roomCode: '999999',
  roomName: 'Room 999999',
  hostName: 'Host',
  arenaId: 'rmul2027_3v3',
  venueId: 'default_studio',
  format: '3V3',
  memberCount: 1,
  maxMembers: 6,
  hasPassword: false,
  allowDirectControl: true,
  source: 'webrtc-public',
  lastSeenMs: 1_700_000_000_000,
};

const INITIAL_GUEST_MIGRATION: HostMigrationSnapshot = {
  originalHostPublicId: null,
  originalHostPeerId: null,
  actingHostPeerId: null,
  actingHostPublicId: null,
  authorityEpoch: 0,
  status: 'normal',
  unreachablePeerIds: [],
  lastEventMessage: null,
  lastTransitionAtMs: 1_700_000_000_000,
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
    status: 'joining',
    isHost: false,
    transportKind: 'webrtc',
    roomId: 'room_999999',
    roomCode: '999999',
    roomName: 'Room 999999',
    shareCode: 'SMROOM-999999',
    arenaId: 'rmul2027_3v3',
    venueId: 'default_studio',
    format: '3V3',
    maxMembers: 6,
    hasPassword: false,
    allowJoin: true,
    publicVisible: false,
    rules: useAppStore.getState().lobbyRules,
    seatEligibility: {
      canJoinCombatSeat: true,
      forcedRole: 0,
      lockReason: null,
      guidanceAction: 'none',
      guidanceMessage: null,
    },
    members: [],
    directory: [],
    activeIceConfig: null,
    localConnectionPath: 'connecting',
    lastError: null,
    hostMigration: INITIAL_GUEST_MIGRATION,
    robotParameters: null,
    metaRevision: 0,
    arenaEpoch: 0,
    startingFormations: createDefaultMatchFormations(),
    propStates: [],
    ...initial,
  };
  const listeners = new Set<(s: MultiplayerSnapshot) => void>();
  const retryJoinConnection = vi.fn(() => {
    snap = { ...snap, status: 'joining', lastError: null };
    for (const l of listeners) l(snap);
    return true;
  });

  const manager = {
    getSnapshot: () => snap,
    getSelfPeerId: () => 'peer-guest-self',
    getOverlayTopologySnapshot: () => null,
    subscribe: (l: (s: MultiplayerSnapshot) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    retryJoinConnection,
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
    useAppStore.getState().setHostMigration(INITIAL_GUEST_MIGRATION);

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

    // 4. Join watchdog times out with HOST_NOT_FOUND -> badge switches to 未连接 (NEVER 房主!), shows diagnostic + retry button
    act(() => {
      fakeMp.emit({ status: 'error', lastError: 'JOIN_TIMEOUT_HOST_NOT_FOUND' });
    });
    expect(host.querySelector('[data-capsule-role-badge]')?.textContent?.trim()).toBe('未连接');
    const errBanner = popover.querySelector('[data-guest-connection-banner]')!;
    expect(errBanner.getAttribute('data-guest-connection-state')).toBe('error');
    expect(errBanner.textContent).toContain('未找到该房间或房主已离线');

    const retryBtn = popover.querySelector('[data-retry-join-btn]')!;
    expect(retryBtn).not.toBeNull();
    act(() => {
      retryBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(fakeMp.retryJoinConnection).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-capsule-role-badge]')?.textContent?.trim()).toBe('连接中…');

    // 5. Host connects and sends authoritative 2-member roster -> badge becomes 成员, banner disappears, Host shows 房主!
    const authoritativeMembers: RoomMemberView[] = [
      {
        peerId: 'peer-host-alpha',
        publicPlayerId: '1000-0000-0001',
        displayName: 'HostAlpha',
        role: 1,
        robotId: 0,
        profileId: 'wheel_leg',
        isReady: true,
        isOwner: true,
        isOriginalOwner: true,
        isActingHost: true,
        isAdmin: true,
        isOnline: true,
        isVerifiedIdentity: true,
        connectionPath: 'ipv4-stun',
        rttMs: 22,
        hasLocalEngine: false,
      },
      {
        peerId: 'peer-guest-self',
        publicPlayerId: '1000-0000-0099',
        displayName: 'GuestBravo',
        role: 1,
        robotId: 0,
        profileId: 'wheel_leg',
        isReady: false,
        isOwner: false,
        isOriginalOwner: false,
        isActingHost: false,
        isAdmin: false,
        isOnline: true,
        isVerifiedIdentity: true,
        connectionPath: 'ipv4-stun',
        rttMs: 22,
        hasLocalEngine: false,
      },
    ];
    act(() => {
      useAppStore.getState().setRoomMembers(authoritativeMembers);
      useAppStore.getState().setHostMigration({
        ...INITIAL_GUEST_MIGRATION,
        originalHostPublicId: '1000-0000-0001',
        actingHostPeerId: 'peer-host-alpha',
        actingHostPublicId: '1000-0000-0001',
        authorityEpoch: 1,
      });
      fakeMp.emit({ status: 'connected', lastError: null, members: authoritativeMembers });
    });
    expect(host.querySelector('[data-capsule-role-badge]')?.textContent?.trim()).toBe('成员');
    expect(popover.querySelector('[data-guest-connection-banner]')).toBeNull();
  });

  it('guards deriveHostMigrationStatus, deriveIsMultiplayerHost, deriveCanManageRoom, and formatMultiplayerErrorToast across all join-timeout states', () => {
    const guestPlaceholder: RoomMemberView = {
      peerId: 'peer-guest-self',
      publicPlayerId: '1000-0000-0099',
      displayName: 'GuestBravo',
      role: 1,
      robotId: 0,
      profileId: 'wheel_leg',
      isReady: false,
      isOwner: false,
      isOriginalOwner: false,
      isActingHost: false,
      isAdmin: false,
      isOnline: true,
      isVerifiedIdentity: true,
      connectionPath: 'connecting',
      rttMs: -1,
      hasLocalEngine: false,
    };

    // Never falsely reports migrated or acting host for an unconnected guest placeholder
    const mig = deriveHostMigrationStatus([guestPlaceholder], JOINING_ROOM, INITIAL_GUEST_MIGRATION);
    expect(mig.isMigrated).toBe(false);
    expect(mig.actingHostName).toBeNull();

    // SettingsOverlay & ArenaViewportController never grant host/manage permissions to joining guest
    expect(
      deriveIsMultiplayerHost({
        currentRoom: JOINING_ROOM,
        roomMembers: [],
        hostMigration: INITIAL_GUEST_MIGRATION,
        localPublicPlayerId: '1000-0000-0099',
      }),
    ).toBe(false);
    expect(
      deriveCanManageRoom({
        currentRoom: JOINING_ROOM,
        roomMembers: [],
        hostMigration: INITIAL_GUEST_MIGRATION,
        localPublicPlayerId: '1000-0000-0099',
      }),
    ).toBe(false);

    // Distinct actionable Chinese toasts for all 3 join-timeout diagnostic codes
    expect(formatMultiplayerErrorToast('JOIN_TIMEOUT_NO_SIGNALING').message).toContain('信令服务器');
    expect(formatMultiplayerErrorToast('JOIN_TIMEOUT_HOST_NOT_FOUND').message).toContain('未找到该房间或房主已离线');
    expect(formatMultiplayerErrorToast('JOIN_TIMEOUT_ICE_FAILED').message).toContain('TURN');
  });
});
