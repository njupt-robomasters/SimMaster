// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { readUserPreferences } from '@/app/UserPreferencesStore';
import { beginDesktopHandoff, markDesktopHandoffNotInstalled } from '@/app/desktopHandoff';
import { LocalEngineBridge } from '@/app/runtime/LocalEngineBridge';
import { LOCAL_ENGINE_PROTOCOL_VERSION, minEngineApiVersion, type EngineWelcomePayload } from '@/contracts';
import { EngineHttpClient, type EngineLanStatus } from '@/net/EngineHttpClient';
import type { EngineWebSocketLike } from '@/net/LocalEngineClient';
import { useAppStore } from '@/store';
import { click, createUiTestRoot } from '@/ui/__tests__/uiTestRoot';
import { DesktopClientActions } from '../DesktopClientActions';
import { DesktopHandoffOverlay } from '../DesktopHandoffOverlay';

vi.mock('@/app/SimMasterRuntime', async () => {
  const { LocalEngineClient } = await import('@/net/LocalEngineClient');
  return { simMasterRuntime: { localEngine: new LocalEngineClient({ clientKind: 'browser' }) } };
});

const { mount, unmount } = createUiTestRoot();
const client = simMasterRuntime.localEngine;
const address = '192.168.1.9:18740';
const code = 'ac'.repeat(32);
const disabled: EngineLanStatus = { enabled: false, addresses: [], pairingCode: null };
const enabled: EngineLanStatus = { enabled: true, addresses: [address], pairingCode: code };
const action = (name: string) => document.querySelector<HTMLButtonElement>(`[data-handoff-action="${name}"]`);
const entry = () => document.querySelector<HTMLButtonElement>('[data-desktop-action="wakeup"]');
const codeField = () => document.querySelector<HTMLInputElement>('[data-engine-pairing-code]');

function EngineMenu() {
  const status = useAppStore(s => s.desktopHandoffState.status);
  const close = useAppStore(s => s.commands.cancelDesktopHandoff ?? s.resetDesktopHandoff);
  return (
    <>
      <DesktopClientActions />
      {status !== 'idle' && <DesktopHandoffOverlay status={status} onCancel={close} onContinueWeb={close} />}
    </>
  );
}

function setController(controller: boolean) {
  const state = useAppStore.getState();
  state.setLease({ ...state.lease, isSelfActiveController: controller, leaseEpoch: state.lease.leaseEpoch + 1 });
}

function localConnection(controller = true) {
  const http = new EngineHttpClient('127.0.0.1:18740', 'test-only');
  const lan = vi.spyOn(http, 'lan').mockResolvedValue(disabled);
  const shutdown = vi.spyOn(http, 'shutdown').mockResolvedValue();
  const disconnect = vi.spyOn(client, 'disconnect').mockImplementation(() => {
    useAppStore.getState().clearLocalEngineConnection();
  });
  const transport = vi.spyOn(client, 'getHttpClient').mockReturnValue(http);
  vi.spyOn(client, 'getSnapshot').mockReturnValue({ ...client.getSnapshot(), hostMode: 'standalone' });
  useAppStore.getState().patchCapabilities({ localEngineConnected: true });
  setController(controller);
  return { lan, shutdown, disconnect, transport };
}

function edit(input: HTMLInputElement | null, value: string) {
  expect(input).not.toBeNull();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input!.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function openManual() {
  const state = useAppStore.getState();
  state.setDesktopHandoffState(markDesktopHandoffNotInstalled(beginDesktopHandoff(state.desktopHandoffState)));
  await mount(<EngineMenu />);
  expect(codeField()).toBeNull();
  await click(action('manual'));
  expect(action('connect')?.disabled).toBe(true);
  edit(document.querySelector('[data-engine-address]'), address);
  expect(codeField()?.type).toBe('password');
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  useAppStore.getState().resetStore();
});

afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  client.disconnect();
  useAppStore.getState().resetStore();
});

describe('connected engine menu', () => {
  it('reports unavailable runtime commands without claiming that an app was launched', async () => {
    await mount(<EngineMenu />);
    await click(entry());
    expect(useAppStore.getState().toastNotifications.at(-1)?.message).toBe('暂时无法连接引擎。');
    expect(useAppStore.getState().desktopHandoffState.status).toBe('idle');
  });

  it('keeps keyboard focus in the dialog and restores the trigger on Escape', async () => {
    const { disconnect } = localConnection();
    await mount(<EngineMenu />);
    entry()?.focus();
    await click(entry());
    const key = (key: string, shiftKey = false) => act(() => {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', {
        key, shiftKey, bubbles: true, cancelable: true,
      }));
    });
    key('Tab');
    expect(document.activeElement).toBe(action('close'));
    key('Tab', true);
    expect(document.activeElement).toBe(action('shutdown'));
    key('Tab');
    expect(document.activeElement).toBe(action('close'));
    key('Escape');
    expect(document.activeElement).toBe(entry());
    expect(action('close')).toBeNull();
    expect(disconnect).not.toHaveBeenCalled();
  });

  it('opens the existing connection without probing and masks pairing until explicitly revealed', async () => {
    const { lan, disconnect } = localConnection();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { language: 'zh-CN', clipboard: { writeText } });
    const launchLocalEngine = vi.fn();
    useAppStore.getState().registerCommands({ launchLocalEngine });
    const host = await mount(<EngineMenu />);
    expect(lan).not.toHaveBeenCalled();
    expect(entry()?.disabled).toBe(false);
    await click(entry());
    expect(launchLocalEngine).not.toHaveBeenCalled();
    expect(host.querySelector('[data-engine-kind="local"]')).not.toBeNull();
    expect(action('download-engine')).toBeNull();
    expect(lan).toHaveBeenCalledTimes(1);
    lan.mockResolvedValue(enabled);
    await click(action('toggle-lan'));
    expect(lan.mock.calls[1][0]).toBe(true);
    expect(host.querySelector('[data-engine-lan-address]')?.textContent).toBe(address);
    expect(host.innerHTML).not.toContain(code);
    await click(action('show-code'));
    expect(codeField()?.value).toBe(code);
    await click(action('show-code'));
    expect(codeField()?.value).toBe('');
    await click(action('copy-code'));
    expect(writeText).toHaveBeenCalledWith(code);
    expect(action('copy-code')?.title).toBe('已复制到剪贴板');
    await click(action('close'));
    expect(disconnect).not.toHaveBeenCalled();
    expect(useAppStore.getState().desktopHandoffState.status).toBe('idle');
  });

  it('removes the pairing secret and shutdown access on lease loss while retaining emergency LAN shutoff', async () => {
    const { lan, shutdown } = localConnection();
    lan.mockResolvedValue(enabled);
    const host = await mount(<EngineMenu />);
    await click(entry());
    await click(action('show-code'));
    expect(codeField()?.value).toBe(code);
    await act(async () => setController(false));
    expect(host.innerHTML).not.toContain(code);
    expect(codeField()).toBeNull();
    expect(action('shutdown')).toBeNull();
    expect(action('toggle-lan')?.textContent).toContain('关闭配对');
    lan.mockResolvedValue(disabled);
    await click(action('toggle-lan'));
    expect(lan.mock.calls.at(-1)?.[0]).toBe(false);
    expect(action('toggle-lan')).toBeNull();
    expect(shutdown).not.toHaveBeenCalled();
  });

  it('discards a response from a superseded lease even if the HTTP mock ignores cancellation', async () => {
    const { lan } = localConnection();
    let release!: (reply: EngineLanStatus) => void;
    lan.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await mount(<EngineMenu />);
    await click(entry());
    const signal = lan.mock.calls[0][1];
    await act(async () => setController(true));
    expect(signal?.aborted).toBe(true);
    await act(async () => release(enabled));
    expect(codeField()).toBeNull();
    expect(action('toggle-lan')?.textContent).toContain('开启配对');
  });

  it('retries a failed status request and keeps clipboard errors free of credentials', async () => {
    const { lan } = localConnection();
    lan.mockRejectedValueOnce(new Error(code)).mockResolvedValue(enabled);
    vi.stubGlobal('navigator', {
      language: 'en-US', clipboard: { writeText: vi.fn().mockRejectedValue(new Error(code)) },
    });
    const host = await mount(<EngineMenu />, 'en-US');
    await click(entry());
    expect(host.textContent).toContain('Could not update LAN pairing');
    expect(host.textContent).not.toContain(code);
    await click(action('retry-lan'));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await click(action('copy-code'));
    expect(host.textContent).toContain('Clipboard unavailable');
    expect(host.innerHTML).not.toContain(code);
    await click(action('show-code'));
    expect(codeField()?.value).toBe(code);
  });

  it('revokes a pending shutdown confirmation as soon as control is transferred', async () => {
    const { shutdown } = localConnection();
    await mount(<EngineMenu />);
    await click(entry());
    await click(action('shutdown'));
    const stale = action('confirm-shutdown');
    expect(stale).not.toBeNull();
    await act(async () => {
      setController(false);
      stale?.click();
    });
    expect(shutdown).not.toHaveBeenCalled();
    expect(action('confirm-shutdown')).toBeNull();
    await act(async () => setController(true));
    expect(action('confirm-shutdown')).toBeNull();
    expect(action('shutdown')).not.toBeNull();
  });

  it('requires explicit shutdown confirmation, preserves the session on failure and allows a retry', async () => {
    const { shutdown, disconnect } = localConnection();
    shutdown.mockRejectedValueOnce(new Error(code));
    const host = await mount(<EngineMenu />);
    await click(entry());
    await click(action('shutdown'));
    expect(host.textContent).toContain('关闭引擎将断开所有客户端');
    await click(action('cancel-shutdown'));
    expect(shutdown).not.toHaveBeenCalled();
    await click(action('shutdown'));
    await click(action('confirm-shutdown'));
    expect(disconnect).not.toHaveBeenCalled();
    expect(host.textContent).toContain('无法关闭引擎');
    expect(host.textContent).not.toContain(code);
    await click(action('confirm-shutdown'));
    expect(shutdown).toHaveBeenCalledTimes(2);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(useAppStore.getState().desktopHandoffState.status).toBe('idle');
  });

  it('never disconnects a replacement engine when an earlier shutdown completes', async () => {
    const { shutdown, disconnect, transport } = localConnection();
    let finish!: () => void;
    shutdown.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await mount(<EngineMenu />);
    await click(entry());
    await click(action('shutdown'));
    await click(action('confirm-shutdown'));
    expect(action('confirm-shutdown')?.disabled).toBe(true);
    transport.mockReturnValue(null);
    act(() => setController(false));
    await act(async () => finish());
    expect(disconnect).not.toHaveBeenCalled();
    expect(action('shutdown')).toBeNull();
  });

  it('keeps desktop controls hidden in the embedded shell', async () => {
    useAppStore.getState().patchCapabilities({ localEngineConnected: true, isElectronShell: true });
    const host = await mount(<EngineMenu />);
    expect(host.querySelector('[data-web-desktop-actions]')).toBeNull();
    expect(host.querySelector('[data-desktop-handoff-overlay]')).toBeNull();
  });
});

// Only the transport is simulated. Pairing, authentication, welcome, bindings and disconnection are real.
class PairingSocket implements EngineWebSocketLike {
  static hold = false;
  static hostMode: EngineWelcomePayload['hostMode'] = 'standalone';
  static latest: PairingSocket;
  readyState = 0;
  binaryType = 'arraybuffer';
  onopen: EngineWebSocketLike['onopen'] = null;
  onmessage: EngineWebSocketLike['onmessage'] = null;
  onclose: EngineWebSocketLike['onclose'] = null;
  onerror: EngineWebSocketLike['onerror'] = null;
  constructor(readonly url: string, readonly protocols: string[]) {
    PairingSocket.latest = this;
    if (!PairingSocket.hold) queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); });
  }
  close() { this.readyState = 3; this.onclose?.({}); }
  send(data: string | Uint8Array | ArrayBuffer) {
    if (typeof data !== 'string') return;
    const request = JSON.parse(data) as { type: string; id: string };
    if (request.type !== 'engine.hello') return;
    const state = useAppStore.getState();
    const payload: EngineWelcomePayload = {
      protocolVersion: LOCAL_ENGINE_PROTOCOL_VERSION, engineApiVersion: minEngineApiVersion,
      hostMode: PairingSocket.hostMode, engineVersion: 'test', enginePid: 1, osPlatform: 'linux',
      capabilities: { ...state.capabilities, localEngineConnected: true },
      lease: { ...state.lease, isSelfActiveController: true, leaseEpoch: 1 },
      gpus: [], render: state.renderStatus, sensors: state.sensorsStatus, mcuBoards: [],
    };
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: 'engine.welcome', id: request.id, payload }) }));
  }
}

describe('manual engine connection', () => {
  beforeEach(() => {
    PairingSocket.hold = false;
    vi.stubGlobal('WebSocket', PairingSocket);
  });

  it('retries invalid input, authenticates a paired client and offers only disconnection', async () => {
    const triggerProtocolUri = vi.fn();
    const bridge = new LocalEngineBridge({ localEngine: client, triggerProtocolUri });
    vi.spyOn(client, 'sensorsWslList').mockResolvedValue({ distros: [], selectedDistro: '' });
    bridge.bind();
    try {
      await openManual();
      edit(codeField(), 'bad');
      await click(action('connect'));
      expect(document.querySelector('[role="alert"]')?.textContent).toContain('请检查地址与配对口令');
      edit(codeField(), code);
      await click(action('connect'));
      expect(PairingSocket.latest.url).toBe('ws://' + address + '/ws');
      expect(PairingSocket.latest.protocols).toEqual(['simmaster', 'auth.' + code]);
      expect(useAppStore.getState().desktopHandoffState.status).toBe('idle');
      expect(client.isConnected()).toBe(true);
      expect(client.isPaired()).toBe(true);
      expect(triggerProtocolUri).not.toHaveBeenCalled();
      expect(readUserPreferences().engineLoopbackPort).toBeUndefined();
      expect(readUserPreferences().engineProtocolRegistered).toBeUndefined();
      await click(entry());
      expect(document.querySelector('[data-engine-kind="remote"]')).not.toBeNull();
      expect(action('toggle-lan')).toBeNull();
      expect(action('shutdown')).toBeNull();
      expect(document.body.innerHTML).not.toContain(code);
      await click(action('disconnect'));
      expect(client.isConnected()).toBe(false);
      expect(client.isPaired()).toBe(false);
      expect(useAppStore.getState().capabilities.localEngineConnected).toBe(false);
      expect(useAppStore.getState().desktopHandoffState.status).toBe('idle');
    } finally {
      bridge.dispose();
    }
  });

  it('clears a collapsed draft and cancels an unfinished dial when staying in the browser', async () => {
    PairingSocket.hold = true;
    await openManual();
    edit(codeField(), code);
    await click(action('manual'));
    expect(codeField()).toBeNull();
    await click(action('manual'));
    expect(codeField()?.value).toBe('');
    edit(document.querySelector('[data-engine-address]'), address);
    edit(codeField(), code);
    await click(action('connect'));
    expect(action('retry-wakeup')?.disabled).toBe(true);
    expect(client.isConnecting()).toBe(true);
    await click(action('continue-web'));
    expect(PairingSocket.latest.readyState).toBe(3);
    expect(client.isConnecting()).toBe(false);
    expect(client.isPaired()).toBe(false);
    expect(JSON.stringify(localStorage)).not.toContain(code);
    expect(JSON.stringify(sessionStorage)).not.toContain(code);
  });
});

describe('standalone engine dialog with a stubbed browser transport', () => {
  const token = 'd5'.repeat(32);
  const session = (protocolRegistered = true) => Response.json({
    token, engineApiVersion: minEngineApiVersion, protocolRegistered,
  });
  const addressField = () => document.querySelector<HTMLInputElement>('[data-engine-address]');
  const triggerProtocolUri = vi.fn<(uri: string) => void>();
  const request = vi.fn<typeof globalThis.fetch>();
  let bridge: LocalEngineBridge;

  beforeEach(() => {
    PairingSocket.hold = false;
    PairingSocket.hostMode = 'standalone';
    triggerProtocolUri.mockReset();
    request.mockReset().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('navigator', { language: 'zh-CN', userActivation: { isActive: true } });
    vi.stubGlobal('WebSocket', PairingSocket);
    vi.stubGlobal('fetch', request);
    vi.spyOn(client, 'sensorsWslList').mockResolvedValue({ distros: [], selectedDistro: '' });
    bridge = new LocalEngineBridge({ localEngine: client, triggerProtocolUri });
    bridge.bind();
  });

  afterEach(() => {
    PairingSocket.hostMode = 'standalone';
    bridge.dispose();
    vi.useRealTimers();
  });

  it('launches only from an explicit click, keeps the web session and reconnects after idle exit', async () => {
    vi.useFakeTimers();
    await mount(<EngineMenu />);
    await click(entry());
    expect(triggerProtocolUri).not.toHaveBeenCalled();
    expect(action('launch-engine')?.textContent).toBe('启动并连接');
    await click(action('launch-engine'));
    expect(triggerProtocolUri.mock.calls).toEqual([['simmaster-engine://launch']]);
    expect(action('cancel')).not.toBeNull();
    expect(client.isConnected()).toBe(false);
    request.mockResolvedValueOnce(session(false));
    await act(async () => { await vi.advanceTimersByTimeAsync(220); });
    expect(client.isConnected()).toBe(true);
    expect(useAppStore.getState().desktopHandoffState.status).toBe('idle');
    expect(readUserPreferences()).toMatchObject({ engineLoopbackPort: 18740, engineProtocolRegistered: true });
    await act(async () => client.disconnect());
    expect(client.getSnapshot().protocolRegistered).toBeUndefined();
    await click(entry());
    expect(triggerProtocolUri.mock.calls).toEqual([['simmaster-engine://launch'], ['simmaster-engine://launch']]);
    request.mockResolvedValueOnce(session());
    await act(async () => { await vi.advanceTimersByTimeAsync(220); });
    expect(client.isConnected()).toBe(true);
    expect(useAppStore.getState().desktopHandoffState.status).toBe('idle');
    expect(JSON.stringify(localStorage)).not.toContain(token);
  });

  it('allows detection, manual pairing or staying in the browser after a silent denial', async () => {
    vi.useFakeTimers();
    await mount(<EngineMenu />, 'en-US');
    await click(entry());
    expect(action('launch-engine')?.textContent).toBe('Launch and connect');
    await click(action('launch-engine'));
    await act(async () => { await vi.advanceTimersByTimeAsync(6500); });
    expect(document.querySelector('[role="status"]')?.textContent).toContain('Start the engine manually');
    await click(action('retry-wakeup'));
    expect(triggerProtocolUri).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="status"]')).toBeNull();
    await click(action('manual'));
    expect(action('launch-engine')?.disabled).toBe(true);
    expect(codeField()).not.toBeNull();
    await click(action('continue-web'));
    expect(useAppStore.getState().desktopHandoffState.status).toBe('idle');
  });

  it('authenticates a custom loopback port, drops an old LAN secret and remembers only a successful port', async () => {
    await openManual();
    edit(codeField(), code);
    edit(addressField(), '127.0.0.1:53000');
    expect(codeField()).toBeNull();
    expect(action('connect')?.disabled).toBe(false);
    edit(addressField(), 'localhost:53000');
    expect(codeField()?.value).toBe('');
    expect(action('connect')?.disabled).toBe(true);
    edit(addressField(), '127.0.0.1:53000');
    await click(action('connect'));
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('本机引擎和端口');
    expect(readUserPreferences().engineLoopbackPort).toBeUndefined();
    request.mockResolvedValueOnce(session());
    await click(action('connect'));
    expect(request.mock.calls.map(call => call[0])).toEqual(Array(2).fill('http://127.0.0.1:53000/v1/session'));
    expect(PairingSocket.latest.url).toBe('ws://127.0.0.1:53000/ws');
    expect(PairingSocket.latest.protocols).toEqual(['simmaster', 'auth.' + token]);
    expect(client.isConnected()).toBe(true);
    expect(client.isPaired()).toBe(false);
    expect(readUserPreferences()).toMatchObject({ engineLoopbackPort: 53000, engineProtocolRegistered: true });
    expect(JSON.stringify(localStorage)).not.toContain(token);
    expect(JSON.stringify(localStorage)).not.toContain(code);
    await act(async () => client.disconnect());
    request.mockClear().mockResolvedValueOnce(session());
    await click(entry());
    expect(request.mock.calls.map(call => call[0])).toEqual(['http://127.0.0.1:53000/v1/session']);
    expect(client.isConnected()).toBe(true);
    expect(triggerProtocolUri).not.toHaveBeenCalled();
  });

  it('does not cache a valid HTTP credential when the WebSocket welcome belongs to another host mode', async () => {
    PairingSocket.hostMode = 'desktop-embedded';
    request.mockResolvedValueOnce(session());
    await openManual();
    edit(addressField(), '127.0.0.1:53000');
    await click(action('connect'));
    expect(client.isConnected()).toBe(false);
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(readUserPreferences().engineLoopbackPort).toBeUndefined();
    expect(readUserPreferences().engineProtocolRegistered).toBeUndefined();
    expect(triggerProtocolUri).not.toHaveBeenCalled();
  });

  it('cancels manual loopback authentication when leaving the dialog', async () => {
    let dial: AbortSignal | null = null;
    request.mockImplementationOnce((_, init) => new Promise<Response>((_, reject) => {
      dial = init?.signal ?? null;
      dial?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    }));
    await openManual();
    edit(addressField(), '127.0.0.1:53000');
    await click(action('connect'));
    expect(client.isConnecting()).toBe(true);
    await click(action('continue-web'));
    expect(dial).toHaveProperty('aborted', true);
    expect(client.isConnecting()).toBe(false);
    expect(triggerProtocolUri).not.toHaveBeenCalled();
    expect(readUserPreferences().engineLoopbackPort).toBeUndefined();
  });
});
