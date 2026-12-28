// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NatReport } from '@/contracts/NatTypes';
import type { RoomDirectoryEntry, RoomMemberView } from '@/contracts';
import { I18nProvider } from '@/i18n';
import { natTypeDetector } from '@/net/NatTypeDetector';
import { DEFAULT_TURN_CONFIG } from '@/net/TurnCredentialResolver';
import { useAppStore } from '@/store';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import { HudRoomPanel } from '@/ui/arena/HudRoomPanel';
import { UnifiedMultiplayerLobby } from '@/ui/panels/UnifiedMultiplayerLobby';
import { SystemNetworkAndToolsTab } from '../SystemNetworkAndToolsTab';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const urls = ['stun:one.example:3478', 'stun:two.example:3478'];
const sample: NatReport = {
  natType: 'cone',
  mappingConsistent: true,
  hasPublicIPv6: true,
  relayAvailable: null,
  stunResults: urls.map((url) => ({
    url, reachable: true, address: '203.0.113.5', port: 45200, elapsedMs: 28, error: null,
  })),
  iceCandidateErrors: [],
  measuredAtMs: 1980000000000,
};

const room: RoomDirectoryEntry = {
  roomId: 'room_nat', roomCode: '555123', roomName: 'Net', hostName: 'Host',
  arenaId: 'rmuc2027_7v7', venueId: 'default_studio', format: '7V7',
  memberCount: 4, maxMembers: 14, hasPassword: false, allowDirectControl: true,
  source: 'webrtc-public', lastSeenMs: 1980000000000,
};

let container: HTMLDivElement;
let root: Root;
let snapshot: NatReport | null;
const listeners = new Set<(report: NatReport) => void>();

function publish(report: NatReport) {
  snapshot = report;
  listeners.forEach((listener) => listener(report));
  return report;
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useAppStore.getState().resetStore();
  useAppStore.getState().setTurnConfig({ ...DEFAULT_TURN_CONFIG, stunUrls: urls });
  snapshot = null;
  vi.spyOn(natTypeDetector, 'getSnapshot').mockImplementation(() => snapshot);
  vi.spyOn(natTypeDetector, 'subscribeLive').mockImplementation((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  vi.spyOn(natTypeDetector, 'detect').mockImplementation(async () => publish(sample));
});

afterEach(() => {
  vi.unstubAllEnvs();
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useAppStore.getState().resetStore();
  expect(listeners.size).toBe(0);
});

async function mount(node: React.ReactElement, language: 'zh-CN' | 'en-US' = 'zh-CN') {
  await act(async () => {
    root.render(<I18nProvider language={language} loadDictionary={async () => ({})}>{node}</I18nProvider>);
  });
}

async function click(selector: string) {
  await act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
}

describe('shared NAT diagnostics', () => {
  it('keeps mode, STUN, mode-specific fields in order and puts add controls above the relay list', async () => {
    vi.stubEnv('VITE_ENABLE_CF_TURN', 'true');
    useAppStore.getState().setRelays([{ id: 'sample', kind: 'mqtt', url: 'wss://example.org', enabled: true, status: 'unknown', latencyMs: null }]);
    await mount(<SystemNetworkAndToolsTab />);
    const controls = container.querySelectorAll('[data-save-relays-btn], [data-relay-url-input], [data-relay-row]');
    expect(Array.from(controls, (c) => c.tagName)).toEqual(['BUTTON', 'INPUT', 'DIV']);
    const details = container.querySelector('[data-turn-details]')!;
    const tabs = details.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    expect(tabs).toHaveLength(3);
    const stun = details.querySelector('[data-ice-urls="stun"]');
    for (const i of [1, 2, 0]) {
      act(() => tabs[i].click());
      expect(details.firstElementChild?.contains(tabs[i])).toBe(true);
      expect(details.children[1].contains(stun)).toBe(true);
      expect(details.querySelectorAll('input')).toHaveLength([1, 2, 4][i]);
    }
  });

  it('omits the room count on the menu even when a preconnected directory is populated', async () => {
    useAppStore.getState().setRooms([room, { ...room, roomId: 'two' }]);
    await mount(<MainMenuPanel />);
    const join = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('加入比赛'));
    expect(join?.textContent).toBe('加入比赛房间列表 · 房间号直连▸');
  });

  it('defaults to STUN, omits hosted TURN and probes the edited list without dropping typed commas', async () => {
    vi.stubEnv('VITE_ENABLE_CF_TURN', undefined);
    await mount(<SystemNetworkAndToolsTab />);
    const section = container.querySelector('[data-system-turn-section]')!;
    const stun = section.querySelector<HTMLInputElement>('[data-ice-urls="stun"]')!;
    const tabs = section.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    expect(tabs).toHaveLength(2);
    expect(section.textContent).not.toContain('CF Functions');
    expect(useAppStore.getState().turnConfig.mode).toBe('none');
    expect(section.querySelector('[data-turn-collapse-btn]')).toBeNull();
    for (const index of [1, 0]) {
      act(() => tabs[index].click());
      expect(section.querySelector('input')).toBe(stun);
      expect(section.querySelectorAll('input')).toHaveLength([1, 4][index]);
      expect(stun.value).toBe(urls.join(', '));
    }
    const input = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(stun, value);
      stun.dispatchEvent(new Event('input', { bubbles: true }));
    });
    input(urls[0] + ',');
    expect(stun.value).toBe(urls[0] + ',');
    input(stun.value + urls[1]);
    expect(natTypeDetector.detect).not.toHaveBeenCalled();
    await click('[data-nat-test-btn]');
    expect(natTypeDetector.detect).toHaveBeenCalledWith(urls.map((url) => ({ urls: url })), true);
    const details = container.querySelector('[data-nat-results]')!;
    expect(details.textContent).toContain('锥形 NAT');
    expect(details.textContent).toContain('可优先尝试直连');
    expect(details.textContent).toContain('公网 IPv6已检测到');
    expect(details.querySelectorAll('[data-nat-stun]')).toHaveLength(2);
    expect(details.textContent).toContain('203.0.113.5:45200');
    expect(details.textContent).toContain('28 ms');
    act(() => tabs[1].click());
    expect(container.querySelector('[data-nat-results]')).toBeNull();
    await click('[data-nat-test-btn]');
    expect(container.querySelector('[data-nat-turn-status]')?.textContent).toContain('检查地址和密钥');
  });

  it('renders the first reply during a retest after editing the STUN list, without stale failure labels', async () => {
    await mount(<SystemNetworkAndToolsTab />);
    act(() => useAppStore.getState().patchTurnConfig({ stunUrls: [...urls] }));
    let finish!: (report: NatReport) => void;
    vi.mocked(natTypeDetector.detect).mockImplementationOnce(() => new Promise((resolve) => {
      finish = resolve;
      publish({
        ...sample, natType: 'unknown', probing: true, mappingConsistent: null,
        stunResults: [sample.stunResults[0], {
          url: urls[1], reachable: false, elapsedMs: 0, error: null, address: null, port: null,
        }],
      });
    }));
    await click('[data-nat-test-btn]');
    expect(container.querySelector<HTMLButtonElement>('[data-nat-test-btn]')?.disabled).toBe(true);
    const progress = container.querySelector('[data-nat-results]')!;
    expect(progress.textContent).toContain('203.0.113.5:45200');
    expect(progress.textContent).toContain('28 ms');
    expect(progress.textContent).toContain('已响应 1/2');
    expect(progress.textContent).not.toMatch(/超时|离线|NAT 待定|0 ms/);
    await act(async () => finish(publish({ ...sample, natType: 'symmetric', mappingConsistent: false })));
    expect(container.querySelector('[data-nat-results]')?.textContent).toContain('对称 NAT');
    expect(container.querySelector<HTMLButtonElement>('[data-nat-test-btn]')?.disabled).toBe(false);
  });

  it('reports redacted socket evidence, concurrent ICE errors and unconfigured CF credentials separately', async () => {
    vi.stubEnv('VITE_ENABLE_CF_TURN', 'true');
    useAppStore.getState().patchTurnConfig({ mode: 'cf-functions' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'TURN_NOT_CONFIGURED' }), { status: 503 })));
    vi.mocked(natTypeDetector.detect).mockImplementation(async () => publish({
      ...sample, natType: 'unknown', mappingConsistent: null,
      iceCandidateErrors: [{ url: urls[1], errorCode: 701, errorText: 'Host lookup failed' }],
    }));
    await mount(<SystemNetworkAndToolsTab />, 'en-US');
    await click('[data-nat-test-btn]');
    const result = container.querySelector('[data-nat-results]')!;
    expect(result.textContent).toContain('NAT unknown');
    expect(result.textContent).toContain('STUN responded');
    expect(result.textContent).toContain('Too few samples');
    expect(result.textContent).toContain('Not configured');
    expect(result.querySelector('details')?.textContent).toContain('701 Host lookup failed');
    expect(result.textContent).not.toContain('TURN_NOT_CONFIGURED');
    expect(result.textContent).not.toContain('NAT4');
  });

  it('shows a TURN allocation and a failed STUN server independently', async () => {
    useAppStore.getState().patchTurnConfig({ mode: 'host-local-secret', turnUrls: ['turn:relay.example:3478'], sharedSecret: 'test' });
    vi.mocked(natTypeDetector.detect).mockImplementation(async () => publish({
      ...sample, natType: 'symmetric', mappingConsistent: false, relayAvailable: true,
      stunResults: [...sample.stunResults, {
        url: 'stun:slow.example', reachable: false, elapsedMs: 4500, error: 'timeout', address: null, port: null,
      }],
    }));
    await mount(<SystemNetworkAndToolsTab />);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-nat-test-btn]')!.click();
      await vi.waitFor(() => expect(natTypeDetector.detect).toHaveBeenCalledTimes(1));
    });
    expect(vi.mocked(natTypeDetector.detect).mock.calls[0][0][2].urls).toEqual(['turn:relay.example:3478']);
    const result = container.querySelector('[data-nat-results]')!;
    expect(result.textContent).toContain('跨网联机可能需要中继');
    expect(result.textContent).toContain('TURN 中继可用');
    expect(result.textContent).toContain('4500 ms超时');
  });

  it('probes once on entering the lobby, refreshes on request, and renders only the reported counts per room', async () => {
    useAppStore.getState().setRooms([
      { ...room, natSummary: { cone: 2, symmetric: 1, unknown: 1 } },
      { ...room, roomId: 'pending', natSummary: { unknown: 2 } },
      { ...room, roomId: 'cone', natSummary: { cone: 3, symmetric: 0 } },
    ]);
    await mount(<UnifiedMultiplayerLobby />);
    const rows = container.querySelectorAll('[data-lobby-nat-summary]');
    expect(rows[0].textContent).toBe('锥形NAT 2 · 对称NAT 1');
    expect(rows).toHaveLength(2);
    expect(rows[1].textContent).toBe('锥形NAT 3');
    expect(natTypeDetector.detect).toHaveBeenCalledTimes(1);
    expect(natTypeDetector.detect).toHaveBeenCalledWith(expect.any(Array), false);
    vi.mocked(natTypeDetector.detect).mockImplementationOnce(async () => publish({ ...sample, natType: 'cone' }));
    await click('[data-lobby-nat-retest]');
    expect(natTypeDetector.detect).toHaveBeenLastCalledWith(expect.any(Array), true);
    expect(container.querySelector('[data-lobby-nat-retest]')?.textContent).toContain('锥形 NAT');
    expect(container.textContent).not.toContain('203.0.113.5');
  });

  it('shows member, local and spectator badges to non-admins, updates from the probe and portals the tooltip', async () => {
    const member: RoomMemberView = {
      peerId: 'local', publicPlayerId: '1000-0000-0001', displayName: 'Local',
      role: 0, robotId: 3, profileId: 'wheel_leg', isReady: true,
      isOwner: false, isAdmin: false, isOnline: true, isVerifiedIdentity: true,
      connectionPath: 'lan-direct', rttMs: 8, hasLocalEngine: false,
    };
    const users: RoomMemberView[] = [
      member,
      { ...member, peerId: 'host', publicPlayerId: '1000-0000-0002', robotId: 4, isOwner: true, natType: 'cone' },
      { ...member, peerId: 'spectator', publicPlayerId: '1000-0000-0003', role: 1, robotId: 0, natType: 'symmetric' },
    ];
    useAppStore.getState().setCurrentRoom(room);
    useAppStore.getState().setRoomMembers(users);
    await mount(<HudRoomPanel defaultExpanded />);
    expect(document.querySelectorAll('[data-member-nat]')).toHaveLength(3);
    expect(document.querySelector('[data-member-nat="host"]')?.textContent).toBe('锥形 NAT');
    act(() => { publish(sample); });
    expect(document.querySelector('[data-member-nat="local"]')?.textContent).toBe('锥形 NAT');
    const badge = document.querySelector('[data-member-nat="spectator"]')!;
    expect(badge.textContent).toBe('对称 NAT');
    expect((badge as HTMLElement).style.color).toBe('rgb(244, 219, 117)');
    const counts = '锥形NAT 2 · 对称NAT 1';
    expect(document.querySelector('[data-room-members-section] [data-nat-summary]')?.textContent).toBe(counts);
    act(() => document.querySelector<HTMLButtonElement>('[data-toggle-topology-btn]')!.click());
    expect(document.querySelector('[data-topology-metrics] [data-nat-summary]')?.textContent).toBe(counts);
    act(() => useAppStore.getState().setRoomMembers(users.map((m) => m.peerId === 'spectator' ? { ...m, isOnline: false } : m)));
    expect(document.querySelector('[data-topology-disconnected]')?.textContent).toBe('1 人断连');
    expect(document.querySelector('[data-topology-metrics] [data-nat-summary]')?.textContent).toBe('锥形NAT 2');
    expect(document.querySelector('[data-topology-metrics]')?.textContent).toContain('均延迟 8ms');
    act(() => { badge.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
    const tip = document.querySelector('[role="tooltip"]')!;
    expect(tip.parentElement).toBe(document.body);
    expect(tip.textContent).toContain('跨网联机可能需要中继');
    expect(tip.textContent).not.toContain('TURN');
    act(() => { window.dispatchEvent(new Event('scroll')); });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(natTypeDetector.detect).not.toHaveBeenCalled();
  });
});
