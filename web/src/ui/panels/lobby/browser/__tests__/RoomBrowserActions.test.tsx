// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PlayerIdentityRecord, RoomDirectoryEntry } from '@/contracts';
import { APP_VERSION } from '@/net/ProtoCodec';
import { useAppStore, type PendingIdentityAction } from '@/store';
import { click, createUiTestRoot } from '@/ui/__tests__/uiTestRoot';
import { LobbyRoomBrowserView } from '../../LobbyRoomBrowserView';

const { mount, unmount } = createUiTestRoot();
const identity: PlayerIdentityRecord = {
  version: 1, algorithm: 'Ed25519', publicPlayerId: '1234-5678-9012', displayName: 'Pilot',
  publicKeyB64: '', privateKeyB64: '', identityCode: '', createdAtIso: '',
};
const room: RoomDirectoryEntry = {
  roomCode: '123456', roomName: 'Test', protocolVersion: APP_VERSION,
  memberCount: 2, format: 'rmuc2027_7v7', hasPassword: false,
};

function edit(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useAppStore.getState().resetStore();
  useAppStore.setState({ rooms: [room], identity: null });
});

afterEach(async () => {
  await unmount();
  useAppStore.getState().resetStore();
  vi.unstubAllGlobals();
});

it.each(['directory', 'code'])('resumes only one deferred join when %s starts first', async (first) => {
  let finish!: () => void;
  const connection = new Promise<void>((resolve) => { finish = resolve; });
  const joinRoom = vi.fn(() => connection);
  const joinRoomByCode = vi.fn(() => connection);
  useAppStore.getState().registerCommands({ joinRoom, joinRoomByCode });
  const pending: PendingIdentityAction[] = [];
  const host = await mount(
    <LobbyRoomBrowserView
      copiedKey={null}
      onCopyText={vi.fn()}
      onRequestRoomPassword={vi.fn()}
      onRequireIdentity={(action) => pending.push(action)}
    />,
  );
  const row = host.querySelector<HTMLButtonElement>('[data-lobby-join-room="123456"]')!;
  const direct = host.querySelector<HTMLButtonElement>('[data-lobby-join-code-btn]')!;
  const code = host.querySelector<HTMLInputElement>('[data-lobby-room-code-input]')!;
  edit(code, 'https://example.test/?roomCode=654321');
  edit(host.querySelector<HTMLInputElement>('[data-lobby-room-password-input]')!, 'pwd');

  await click(row);
  await click(direct);
  expect(pending).toHaveLength(2);
  if (first === 'code') pending.reverse();
  await act(async () => {
    void pending[0](identity);
    void pending[1](identity);
  });
  expect(joinRoom).toHaveBeenCalledTimes(first === 'directory' ? 1 : 0);
  expect(joinRoomByCode).toHaveBeenCalledTimes(first === 'code' ? 1 : 0);
  expect(row.disabled).toBe(true);
  expect(direct.disabled).toBe(true);
  await act(async () => {
    code.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  expect(pending).toHaveLength(2);

  await act(async () => finish());
  expect(row.disabled).toBe(false);
  expect(direct.disabled).toBe(false);
  await click(first === 'code' ? row : direct);
  await act(async () => { await pending[2](identity); });
  expect(joinRoom).toHaveBeenCalledWith(room);
  expect(joinRoomByCode).toHaveBeenCalledWith('654321', 'pwd');
});

it('keeps a typed nickname when the engine connects and adopts a confirmed identity', async () => {
  const host = await mount(
    <LobbyRoomBrowserView copiedKey={null} onCopyText={vi.fn()} onRequestRoomPassword={vi.fn()} />,
  );
  const nickname = host.querySelector<HTMLInputElement>('[data-lobby-nickname-input]')!;
  edit(nickname, 'Draft');
  act(() => {
    useAppStore.setState((state) => ({
      desktopSystemUsername: 'System',
      capabilities: { ...state.capabilities, localEngineConnected: true },
    }));
  });
  expect(nickname.value).toBe('Draft');
  act(() => useAppStore.getState().setIdentity(identity));
  expect(nickname.value).toBe(identity.displayName);
});
