// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RelayEndpointConfig } from '@/contracts';
import * as probes from '@/net/MqttProbe';
import { useAppStore } from '@/store';
import { click, createUiTestRoot } from '@/ui/__tests__/uiTestRoot';
import { SystemNetworkAndToolsTab } from '../SystemNetworkAndToolsTab';

const { mount, unmount } = createUiTestRoot();
const first: RelayEndpointConfig = { id: 'first', kind: 'mqtt', url: 'wss://a.invalid/mqtt', enabled: true };
const second: RelayEndpointConfig = { id: 'second', kind: 'mqtt', url: 'wss://b.invalid/mqtt', enabled: false };
const calls: {
  url: string;
  signal: AbortSignal;
  complete: (result: probes.MqttProbeResult | null) => void;
}[] = [];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useAppStore.getState().resetStore();
  useAppStore.setState({ relays: [first, second] });
  calls.length = 0;
  vi.spyOn(probes, 'probeMqttRelay').mockImplementation((url, signal) =>
    new Promise(resolve => {
      calls.push({ url, signal, complete: resolve });
    }),
  );
});

afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useAppStore.getState().resetStore();
});

describe('signaling diagnostics', () => {
  it('tests all endpoints independently, including disabled ones, without saving or enabling them', async () => {
    const saveRelays = vi.fn();
    useAppStore.getState().registerCommands({ saveRelays });
    const host = await mount(<SystemNetworkAndToolsTab />);
    const [rowA, rowB] = host.querySelectorAll('[data-relay-row]');
    const testA = rowA.querySelector<HTMLButtonElement>('[data-test-relay-btn]')!;
    const testAll = host.querySelector<HTMLButtonElement>('[data-test-all-relays-btn]')!;
    expect(calls).toHaveLength(0);
    expect(host.querySelectorAll('[data-relay-test-status="idle"]')).toHaveLength(2);

    await click(testA);
    expect(testA.disabled).toBe(true);
    expect(calls.map(request => request.url)).toEqual([first.url]);
    expect(rowB.querySelector('[data-relay-test-status="idle"]')).not.toBeNull();
    await click(testAll);
    expect(calls.map(request => request.url)).toEqual([first.url, second.url]);
    expect(testAll.disabled).toBe(true);

    await act(async () => calls[1].complete({ status: 'reachable', latencyMs: 43 }));
    expect(rowB.querySelector('[data-relay-latency-ms="43"]')?.textContent).toContain('可达 · 43 ms');
    expect(rowA.querySelector('[data-relay-test-status="testing"]')).not.toBeNull();
    await act(async () => calls[0].complete({ status: 'mqtt' }));
    expect(rowA.querySelector('[data-relay-test-status="mqtt"]')?.textContent).toContain('MQTT 连接失败');
    expect(testA.disabled).toBe(false);
    expect(testAll.disabled).toBe(false);
    expect(useAppStore.getState().relays).toEqual([first, second]);
    expect(saveRelays).not.toHaveBeenCalled();
  });

  it('replaces old RTT on retry and removes stale results on replacement or deletion', async () => {
    const host = await mount(<SystemNetworkAndToolsTab />, 'en-US');
    const row = () => host.querySelector('[data-relay-row="first"]')!;
    await click(row().querySelector('[data-test-relay-btn]'));
    await act(async () => calls[0].complete({ status: 'reachable', latencyMs: 12 }));
    expect(row().textContent).toContain('Reachable · 12 ms');
    await click(row().querySelector('[data-test-relay-btn]'));
    expect(row().querySelector('[data-relay-latency-ms]')).toBeNull();

    act(() => useAppStore.getState().setRelays([{ ...first, url: 'wss://changed.invalid' }]));
    expect(calls[1].signal.aborted).toBe(true);
    await act(async () => calls[1].complete({ status: 'reachable', latencyMs: 190 }));
    expect(row().textContent).toContain('Not tested');

    await click(row().querySelector('[data-test-relay-btn]'));
    await click(row().querySelector('[data-remove-relay-btn]'));
    expect(calls[2].signal.aborted).toBe(true);
    expect(host.querySelector('[data-relay-row]')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('[data-test-all-relays-btn]')?.disabled).toBe(true);
  });

  it('aborts pending tests on reset and on leaving the tab, ignoring late completions', async () => {
    const host = await mount(<SystemNetworkAndToolsTab />);
    await click(host.querySelector('[data-test-all-relays-btn]'));
    await click(host.querySelector('[data-reset-relays-btn]'));
    expect(calls.every(request => request.signal.aborted)).toBe(true);
    await click(host.querySelector('[data-test-all-relays-btn]'));
    expect(calls.some(request => !request.signal.aborted)).toBe(true);
    await unmount();
    expect(calls.every(request => request.signal.aborted)).toBe(true);
    await act(async () => {
      for (const request of calls) request.complete({ status: 'timeout' });
    });
    const fresh = await mount(<SystemNetworkAndToolsTab />);
    expect(fresh.querySelector('[data-relay-test-status="timeout"]')).toBeNull();
  });
});
