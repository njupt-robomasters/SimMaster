// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { platformShellAdapter } from '@/app/PlatformShellAdapter';
import {
  patchUserPreferences, readUserPreferences, USER_PREFERENCES_STORAGE_KEY,
} from '@/app/UserPreferencesStore';
import { LOCAL_ENGINE_PORT_RANGE } from '@/contracts';
import { offlineLogger } from '@/logging';
import { LocalEngineClient } from '@/net/LocalEngineClient';
import { useAppStore } from '@/store';
import { LocalEngineBridge } from '../LocalEngineBridge';

const state = useAppStore.getState;
const handoff = () => state().desktopHandoffState;
const registration = () => readUserPreferences().engineProtocolRegistered;
const known = () => patchUserPreferences({ engineProtocolRegistered: true, engineLoopbackPort: 53000 });
const activation = { isActive: true };
let current: LocalEngineBridge | undefined;

function setup(handoffTimeoutMs = 6000) {
  const client = new LocalEngineClient({ clientKind: 'browser' });
  const probe = vi.spyOn(client, 'probeAndConnect').mockResolvedValue(null);
  const cancel = vi.spyOn(client, 'cancelProbe');
  const trigger = vi.fn<(uri: string) => void>();
  const park = vi.fn();
  const bridge = new LocalEngineBridge({
    localEngine: client, handoffTimeoutMs, triggerProtocolUri: trigger, onParkWebSession: park,
  });
  current = bridge;
  bridge.bind();
  return { bridge, client, probe, cancel, trigger, park };
}

beforeEach(() => {
  vi.useFakeTimers();
  activation.isActive = true;
  vi.stubGlobal('navigator', { language: 'zh-CN', userActivation: activation });
  window.localStorage.clear();
  state().resetStore();
});

afterEach(() => {
  current?.dispose();
  current = undefined;
  state().resetStore();
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('browser standalone engine requests', () => {
  it('never launches on boot, while offline without a gesture, or on a detection-only retry', async () => {
    known();
    const { bridge, probe, trigger } = setup();
    bridge.probeSilently();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(probe).not.toHaveBeenCalled();
    activation.isActive = false;
    await bridge.launchLocalEngine();
    expect(handoff()).toMatchObject({ status: 'not-installed-fallback', launchUrl: null });
    await state().commands.startStandaloneEngine?.(false);
    activation.isActive = true;
    await bridge.launchLocalEngine();
    expect(probe).toHaveBeenCalledTimes(2);
    expect(trigger).not.toHaveBeenCalled();
    expect(registration()).toBe(true);
  });

  it('coalesces repeated clicks, requests exactly one bare URI after a missed probe and bounds retries', async () => {
    known();
    const { bridge, probe, trigger, park } = setup();
    const pending = bridge.launchLocalEngine();
    await bridge.launchLocalEngine();
    await vi.advanceTimersByTimeAsync(0);
    expect(probe).toHaveBeenCalledWith({ mode: 'manual-full', preferredLoopbackPort: 53000 });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(trigger.mock.calls).toEqual([['simmaster-engine://launch']]);
    expect(handoff()).toMatchObject({ status: 'requesting', launchUrl: 'simmaster-engine://launch' });
    await state().commands.startStandaloneEngine?.(true);
    await bridge.wakeupLocalEngine();
    await vi.advanceTimersByTimeAsync(10_000);
    await pending;
    expect(probe).toHaveBeenCalledTimes(6);
    expect(trigger).toHaveBeenCalledTimes(1);
    expect(handoff()).toMatchObject({ status: 'not-installed-fallback', reason: 'engine-launch-failed' });
    expect(park).not.toHaveBeenCalled();
    expect(registration()).toBeUndefined();
    expect(readUserPreferences().engineLoopbackPort).toBe(53000);
    bridge.cancelDesktopHandoff();
    await bridge.launchLocalEngine();
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it('does not request a protocol when the probe succeeds or transient activation expires', async () => {
    known();
    const { bridge, client, probe, trigger } = setup();
    probe.mockImplementationOnce(async () => { activation.isActive = false; return null; });
    await bridge.launchLocalEngine();
    expect(handoff().status).toBe('not-installed-fallback');
    bridge.cancelDesktopHandoff();
    activation.isActive = true;
    const connected = vi.spyOn(client, 'isConnected');
    probe.mockImplementationOnce(async () => { connected.mockReturnValue(true); return null; });
    await bridge.launchLocalEngine();
    expect(handoff().status).toBe('idle');
    await bridge.launchLocalEngine();
    expect(probe).toHaveBeenCalledTimes(2);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('keeps a synchronous explicit action for browsers without UserActivation and recovers from rejection', async () => {
    const warn = vi.spyOn(offlineLogger, 'warn').mockImplementation(() => {});
    vi.stubGlobal('navigator', { language: 'zh-CN' });
    const { bridge, trigger, probe } = setup();
    trigger.mockImplementation(() => { throw new Error('blocked'); });
    await state().commands.startStandaloneEngine?.(true);
    expect(trigger).not.toHaveBeenCalled();
    await bridge.launchLocalEngine();
    await state().commands.startStandaloneEngine?.(false);
    expect(trigger).not.toHaveBeenCalled();
    const launch = state().commands.startStandaloneEngine?.(true);
    expect(trigger.mock.calls).toEqual([['simmaster-engine://launch']]);
    await launch;
    expect(warn).toHaveBeenCalledWith('ENGINE', 'Engine launch', {
      mode: 'standalone', phase: 'launch', reason: 'blocked',
    });
    expect(handoff().reason).toBe('engine-launch-failed');
    await bridge.launchLocalEngine();
    expect(probe).toHaveBeenCalledTimes(2);
    expect(trigger).toHaveBeenCalledTimes(1);
    bridge.cancelDesktopHandoff();
    expect(handoff().status).toBe('idle');
  });

  it('stops an unfinished probe on timeout and ignores a late response after a new request', async () => {
    known();
    const { bridge, cancel, probe, trigger } = setup(100);
    let finish!: () => void;
    probe.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(null); }));
    const first = bridge.launchLocalEngine();
    await vi.advanceTimersByTimeAsync(100);
    await first;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(handoff().status).toBe('not-installed-fallback');
    const second = state().commands.startStandaloneEngine?.(true);
    finish();
    await vi.advanceTimersByTimeAsync(1);
    expect(handoff().status).toBe('requesting');
    expect(trigger).toHaveBeenCalledTimes(1);
    bridge.cancelDesktopHandoff();
    await second;
    await vi.advanceTimersByTimeAsync(7000);
    expect(handoff().status).toBe('idle');
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('stops probing on disposal and does not reopen a prompt through stale commands', async () => {
    const { bridge, trigger, probe } = setup();
    await bridge.launchLocalEngine();
    const start = state().commands.startStandaloneEngine!;
    const pending = start(true);
    bridge.dispose();
    await pending;
    expect(handoff().status).toBe('idle');
    await vi.advanceTimersByTimeAsync(7000);
    await start(true);
    await bridge.launchLocalEngine();
    expect(trigger).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledTimes(1);
    bridge.bind();
    await bridge.launchLocalEngine();
    expect(probe).toHaveBeenCalledTimes(2);
    expect(handoff().status).toBe('not-installed-fallback');
  });

  it('never starts local discovery while a remote pairing is active', async () => {
    known();
    const { bridge, client, trigger, probe } = setup();
    vi.spyOn(client, 'isPaired').mockReturnValue(true);
    await bridge.launchLocalEngine();
    expect(handoff().status).toBe('idle');
    expect(trigger).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it('does not register a standalone action inside the desktop shell', () => {
    known();
    vi.spyOn(platformShellAdapter, 'isElectron').mockReturnValue(true);
    const { trigger, probe } = setup();
    expect(state().commands.startStandaloneEngine).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
    expect(trigger).not.toHaveBeenCalled();
  });
});

describe('loopback port selection', () => {
  it('accepts a single authenticated port preference, never a host, query or string flag', () => {
    localStorage.setItem(USER_PREFERENCES_STORAGE_KEY, JSON.stringify({ version: 1, engineProtocolRegistered: true }));
    expect(readUserPreferences()).toEqual({ version: 1 });
    for (const badPort of ['53000', '127.0.0.1:80?x=1', 0, -1, 65536, 1.5]) {
      localStorage.setItem(USER_PREFERENCES_STORAGE_KEY, JSON.stringify({
        version: 1, engineLoopbackPort: badPort, engineProtocolRegistered: 'true',
      }));
      expect(readUserPreferences()).toEqual({ version: 1 });
    }
    known();
    patchUserPreferences({ roomName: 'test' });
    expect(readUserPreferences()).toMatchObject({ engineProtocolRegistered: true, engineLoopbackPort: 53000 });
  });

  it('tries one preferred port before the usual range without duplicates or changes to silent discovery', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('WebSocket', class {});
    const client = new LocalEngineClient({ clientKind: 'browser' });
    const targets = () => fetch.mock.calls.map(([url]) => Number(new URL(String(url)).port));
    await client.probeAndConnect({ mode: 'auto-silent', pageHostname: 'localhost', preferredLoopbackPort: 53000 });
    expect(targets()).toEqual([18740]);
    fetch.mockClear();
    await client.probeAndConnect({ mode: 'manual-full', preferredLoopbackPort: 53000 });
    expect(targets()).toEqual([53000, ...LOCAL_ENGINE_PORT_RANGE]);
    fetch.mockClear();
    await client.probeAndConnect({ mode: 'manual-full', preferredLoopbackPort: 18743 });
    expect(targets()).toEqual([18743, 18740, 18741, 18742, 18744]);
  });
});
