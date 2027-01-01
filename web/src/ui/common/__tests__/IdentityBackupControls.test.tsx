// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BACKUP_MARKER, identityService, PEM_PRIVATE_KEY_FOOTER, PEM_PRIVATE_KEY_HEADER,
  type LocalIdentityRecord,
} from '@/identity';
import { useAppStore } from '@/store';
import { click, createUiTestRoot } from '@/ui/__tests__/uiTestRoot';
import { IdentityModal } from '@/ui/panels/IdentityModal';
import { SystemIdentityTab } from '@/ui/settings/SystemIdentityTab';

const identity: LocalIdentityRecord = {
  version: 1,
  algorithm: 'Ed25519',
  cryptoKind: 'Ed25519',
  displayName: 'Test Pilot',
  publicPlayerId: '1234-5678-9012',
  publicKeyB64: 'test-public',
  privateKeyB64: 'test-private',
  identityCode: 'test-only backup contents',
  createdAtIso: '2026-12-25T00:00:00.000Z',
};

const { mount, unmount } = createUiTestRoot();

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useAppStore.getState().resetStore();
  useAppStore.getState().setIdentity(identity);
});

afterEach(async () => {
  await unmount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useAppStore.getState().resetStore();
});

describe.each(['modal', 'settings'])('identity backup in %s', (surface) => {
  const modal = surface === 'modal';
  const deleteSelector = modal ? '[data-delete-identity-btn]' : '[data-system-identity-delete-btn]';
  const confirmSelector = modal ? '[data-confirm-delete-identity-btn]' : '[data-system-identity-confirm-delete-btn]';
  const renderIdentity = (onCopyText = async (_text: string) => true) => mount(
    modal ? <IdentityModal isOpen /> : <SystemIdentityTab onCopyText={onCopyText} />,
  );

  it('uses the local service for creation and restore when the command bus is empty', async () => {
    useAppStore.getState().setIdentity(null);
    useAppStore.getState().setLanguage('zh-CN');
    const create = vi.spyOn(identityService, 'createIdentity').mockResolvedValue(identity);
    const restored = { ...identity, displayName: 'Restored' };
    const restore = vi.spyOn(identityService, 'importIdentityPem').mockResolvedValue(restored);
    const view = await renderIdentity();
    await click(view.querySelector(modal ? '[data-identity-create-btn]' : '[data-system-identity-create-btn]'));
    expect(create).toHaveBeenCalledWith(expect.stringMatching(/^操作手-[1-9]\d{3}$/));
    expect(useAppStore.getState().identity).toBe(identity);

    if (modal) await click(view.querySelectorAll('[role=tab]')[2]);
    const backup = [
      BACKUP_MARKER, `# DisplayName: ${restored.displayName}`, `# UID: ${restored.publicPlayerId}`,
      PEM_PRIVATE_KEY_HEADER, 'dGVzdA==', PEM_PRIVATE_KEY_FOOTER,
    ].join('\n');
    const fileInput = view.querySelector('input[type=file]')!;
    Object.defineProperty(fileInput, 'files', { value: [{ name: 'restore.pem', text: async () => backup }] });
    await act(async () => { fileInput.dispatchEvent(new Event('change', { bubbles: true })); });
    await click(view.querySelector(modal ? '[data-identity-import-btn]' : '[data-system-identity-import-btn]'));
    expect(restore).toHaveBeenCalledWith(backup, modal ? restored.displayName : undefined);
    expect(useAppStore.getState().identity).toBe(restored);
    expect(view.textContent).not.toContain('restore.pem');
  });

  it('copies the full backup without revealing it', async () => {
    const copy = vi.fn(async (_text: string) => true);
    const view = await renderIdentity(copy);
    vi.stubGlobal('navigator', { clipboard: { writeText: copy } });
    vi.useFakeTimers();
    expect(view.querySelector('pre')).toBeNull();
    expect(view.textContent).not.toContain(identity.identityCode);
    expect(view.textContent).not.toContain(identity.publicPlayerId);
    const button = view.querySelector(modal ? '[data-copy-pem-btn]' : '[data-system-identity-copy-pem-btn]')!;
    await click(button);
    expect(copy).toHaveBeenCalledTimes(1);
    expect(copy.mock.calls[0][0]).toBe(identity.identityCode);
    expect(view.textContent).not.toContain(identity.identityCode);
  });

  it('downloads a UID-named backup and releases its object URL', async () => {
    const view = await renderIdentity();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const create = vi.fn<typeof URL.createObjectURL>(() => 'blob:test-backup');
    const revoke = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = create;
      static revokeObjectURL = revoke;
    });
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await click(view.querySelector(modal ? '[data-download-pem-btn]' : '[data-system-identity-download-pem-btn]'));
    expect(create).toHaveBeenCalledTimes(1);
    const file = create.mock.calls[0][0] as Blob;
    expect(file.type).toBe('application/x-pem-file;charset=utf-8');
    const contents = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsText(file);
    });
    expect(contents).toBe(identity.identityCode + '\n');
    expect(download).toHaveBeenCalledTimes(1);
    expect(download.mock.contexts[0]).toMatchObject({
      href: 'blob:test-backup',
      download: `simmaster-identity-${identity.publicPlayerId}.pem`,
    });
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(revoke).toHaveBeenCalledWith('blob:test-backup');
  });

  it('allows cancellation and waits for confirmed deletion before clearing the profile', async () => {
    let finish!: () => void;
    const clear = vi.spyOn(identityService, 'clearIdentityAsync')
      .mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const view = await renderIdentity();
    const request = () => click(view.querySelector(deleteSelector));
    const confirmation = () => view.querySelector(modal ? '[data-confirm-delete-identity]' : '[data-system-identity-confirm-delete]');
    await request();
    expect(confirmation()?.textContent).toContain(identity.displayName);
    expect(confirmation()?.textContent).not.toContain(identity.publicPlayerId);
    await click(confirmation()!.querySelector('button'));
    expect(confirmation()).toBeNull();
    expect(clear).not.toHaveBeenCalled();

    await request();
    const confirm = view.querySelector<HTMLButtonElement>(confirmSelector)!;
    await click(confirm);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(confirm.disabled).toBe(true);
    expect(useAppStore.getState().identity).toBe(identity);
    await act(async () => finish());
    expect(useAppStore.getState().identity).toBeNull();
    expect(confirmation()).toBeNull();
    expect(view.querySelector(modal ? '[data-identity-create-btn]' : '[data-system-identity-create-btn]')).not.toBeNull();
  });

  it('keeps the profile and enables retry when deletion fails', async () => {
    vi.spyOn(identityService, 'clearIdentityAsync').mockRejectedValue(new Error('本机身份删除失败'));
    const view = await renderIdentity();
    await click(view.querySelector(deleteSelector));
    await click(view.querySelector(confirmSelector));
    expect(view.textContent).toContain('本机身份删除失败');
    expect(useAppStore.getState().identity).toBe(identity);
    expect(view.querySelector<HTMLButtonElement>(confirmSelector)?.disabled).toBe(false);
  });
});

it('keeps a pending file across tab switches and clears the draft on reopening the modal', async () => {
  const view = await mount(<IdentityModal isOpen defaultTab="import" />);
  const fileInput = view.querySelector('input[type=file]')!;
  let finish!: (value: string) => void;
  const text = new Promise<string>((resolve) => { finish = resolve; });
  Object.defineProperty(fileInput, 'files', { value: [{ name: 'pilot.pem', text: () => text }] });
  await act(async () => { fileInput.dispatchEvent(new Event('change', { bubbles: true })); });
  const [profileTab, , importTab] = view.querySelectorAll('[role=tab]');
  await click(profileTab);
  expect(view.querySelector('[data-identity-import-text]')).toBeNull();
  await act(async () => finish(identity.identityCode));
  await click(importTab);
  const draft = () => view.querySelector<HTMLTextAreaElement>('[data-identity-import-text]')!.value;
  expect(draft()).toBe(identity.identityCode);
  expect(view.textContent).toContain('pilot.pem');
  await mount(<IdentityModal isOpen={false} defaultTab="import" />);
  await mount(<IdentityModal isOpen defaultTab="import" />);
  expect(draft()).toBe('');
  expect(view.textContent).not.toContain('pilot.pem');
});

it('routes Escape to the current close handler only while the modal is open', async () => {
  const first = vi.fn();
  const next = vi.fn();
  const escape = () => act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
  });
  await mount(<IdentityModal isOpen onClose={first} />);
  await mount(<IdentityModal isOpen onClose={next} />);
  escape();
  expect(first).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledTimes(1);
  await mount(<IdentityModal isOpen={false} onClose={next} />);
  escape();
  expect(next).toHaveBeenCalledTimes(1);
});
