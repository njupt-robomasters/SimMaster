import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect } from 'vitest';
import type { RoomDirectoryEntry, RoomMemberView } from '@/contracts';
import { APP_VERSION } from '@/net/ProtoCodec';
import { useAppStore } from '@/store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export const SAMPLE_ROOM: RoomDirectoryEntry = {
  protocolVersion: APP_VERSION, roomCode: '654321', roomName: '华南测试房',
  format: '7V7', memberCount: 3, hasPassword: false,
};

export function makeMembers(): RoomMemberView[] {
  return [
    {
      uid: '1000-0000-0001', joinSeq: 1, displayName: 'HostRed3',
      role: 0, robotId: 3, profileId: 'wheel_leg', isReady: true,
      isAdmin: false, isOnline: true, isVerifiedIdentity: true,
      connectionPath: 'local-host', rttMs: 0, hasLocalEngine: true,
    },
    {
      uid: '1000-0000-0002', joinSeq: 2, displayName: 'BridgeRed4',
      role: 0, robotId: 4, profileId: 'wheel_leg', isReady: true,
      isAdmin: false, isOnline: true, isVerifiedIdentity: true,
      connectionPath: 'lan', rttMs: 12, hasLocalEngine: true,
    },
    {
      uid: '1000-0000-0003', joinSeq: 3, displayName: 'RemoteBlue7',
      role: 0, robotId: 107, profileId: 'tunnel_sentry', isReady: true,
      isAdmin: false, isOnline: true, isVerifiedIdentity: true,
      connectionPath: 'direct', rttMs: 35, hasLocalEngine: false,
    },
  ];
}

export function enterRoom(roomMembers = makeMembers(), currentRoom = SAMPLE_ROOM) {
  const hostUid = roomMembers[0].uid;
  useAppStore.setState({ currentRoom, roomMembers, hostUid, ownerUid: hostUid });
}

export function setParticipant(publicPlayerId: string, displayName: string) {
  useAppStore.getState().setIdentity({
    version: 1, algorithm: 'Ed25519', publicPlayerId, displayName,
    publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
  });
}

let mountHost: HTMLDivElement | null = null;
let root: Root | null = null;

export function mountElement(node: React.ReactElement): HTMLDivElement {
  mountHost = document.createElement('div');
  mountHost.className = 'z-20';
  document.body.appendChild(mountHost);
  root = createRoot(mountHost);
  rerender(node);
  return mountHost;
}

export function rerender(node: React.ReactElement) {
  act(() => { root!.render(node); });
}

export function clickEl(el: Element | null): void {
  expect(el).not.toBeNull();
  act(() => { el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
}

export function changeSelect(el: HTMLSelectElement | null, value: string): void {
  expect(el).not.toBeNull();
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    setter?.call(el, value);
    el!.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
  });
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
