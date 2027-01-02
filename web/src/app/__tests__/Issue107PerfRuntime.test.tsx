// @vitest-environment jsdom
import React, { Profiler, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ASSET_CACHE_SCHEMA_VERSION } from '@/assets/IndexedAssetStore';
import { openVersionedIdb } from '@/assets/openVersionedIdb';
import { validStoredAssetMeta } from '@/assets/assetIntegrity';
import { CuePlayer } from '@/audio/CuePlayer';
import { RoomAudioPlayback } from '@/audio/RoomAudioPlayback';
import { SfxPlayer } from '@/audio/SfxPlayer';
import type { AudioOutput } from '@/audio/AudioOutput';
import { MatchStage, type MatchSnapshot, type OscilloscopeSample, type SightGraphicPrimitive } from '@/contracts';
import { DiagnosticPrivacy } from '@/logging/DiagnosticPrivacy';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { useAppStore } from '@/store';
import { installRuntimeDiagnostics } from '@/app/runtime/RuntimeDiagnostics';
import { GameplayFeedback } from '@/app/runtime/viewport/GameplayFeedback';
import { RuntimeAudio } from '@/app/runtime/RuntimeAudio';
import { OfficialMouseInputStrip } from '@/ui/arena/OfficialMouseInputStrip';
import { BottomLeftStatusPanel } from '@/ui/hud/BottomLeftStatusPanel';
import { CustomUiCanvas } from '@/ui/hud/CustomUiCanvas';
import { OfficialHitFeedbackOverlay } from '@/ui/hud/OfficialHitFeedbackOverlay';
import { TopScoreboardBar } from '@/ui/hud/TopScoreboardBar';
import * as scoreboardHelpers from '@/ui/hud/scoreboard/scoreboardHelpers';
import * as robotStatus from '@/ui/hud/status/robotStatus';
import { OscilloscopeCanvas } from '@/ui/panels/oscilloscope/OscilloscopeCanvas';
import { ScopeSampler } from '@/ui/panels/oscilloscope/ScopeSampler';
import { sampleAtCursor, samplesInWindow } from '@/ui/panels/oscilloscope/scopeSeries';
import { getRefereeSignalById } from '@/ui/panels/oscilloscope/refereeSignalCatalog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createMock2dCtx() {
  return {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    globalAlpha: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn((t: string) => ({ width: t.length * 7 })),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    ellipse: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    setLineDash: vi.fn(),
    createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
  } as unknown as CanvasRenderingContext2D;
}

describe('Issue #107 P0 Performance, Asset DB v3, Runtime, Audio & Security Regression Suite', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    useAppStore.getState().resetStore();
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    host.remove();
    delete (window as { __SIMMASTER_DIAG__?: unknown }).__SIMMASTER_DIAG__;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('1. Asset DB v3 & Multi-Tab IndexedDB onblocked Safety', () => {
    it('uses schema version 3 and validates cached records via metadata without invoking blob.arrayBuffer()', () => {
      expect(ASSET_CACHE_SCHEMA_VERSION).toBe(3);

      const arrayBufferSpy = vi.fn(() => Promise.resolve(new ArrayBuffer(12)));
      const blob = new Blob(['test-payload'], { type: 'application/octet-stream' });
      Object.defineProperty(blob, 'arrayBuffer', { value: arrayBufferSpy, configurable: true });

      const ok = validStoredAssetMeta({
        path: 'arenas/rmuc2027_7v7/field.glb',
        sha256: 'a'.repeat(64),
        sizeBytes: blob.size,
        contentType: 'model/gltf-binary',
        bundleId: 'arena_rmuc',
        cachedAtMs: Date.now(),
        schemaVersion: ASSET_CACHE_SCHEMA_VERSION,
        updatedAt: Date.now(),
        blob,
      });
      expect(ok).toBe(true);
      expect(arrayBufferSpy).not.toHaveBeenCalled();

      const badSize = validStoredAssetMeta({
        path: 'arenas/rmuc2027_7v7/field.glb',
        sha256: 'a'.repeat(64),
        sizeBytes: blob.size + 10,
        contentType: 'model/gltf-binary',
        bundleId: 'arena_rmuc',
        cachedAtMs: Date.now(),
        schemaVersion: ASSET_CACHE_SCHEMA_VERSION,
        updatedAt: Date.now(),
        blob,
      });
      expect(badSize).toBe(false);
      expect(arrayBufferSpy).not.toHaveBeenCalled();
    });

    it('NEVER calls indexedDB.deleteDatabase when another tab triggers onblocked', async () => {
      const deleteSpy = vi.fn();
      const fakeIdb = {
        open: vi.fn(() => {
          const req: Partial<IDBOpenDBRequest> = {};
          queueMicrotask(() => {
            req.onblocked?.call(req as IDBOpenDBRequest, new Event('blocked') as IDBVersionChangeEvent);
          });
          return req as IDBOpenDBRequest;
        }),
        deleteDatabase: deleteSpy,
      } as unknown as IDBFactory;

      const db = await openVersionedIdb({
        idb: fakeIdb,
        dbName: 'SimMasterAssetCache',
        schemaVersion: ASSET_CACHE_SCHEMA_VERSION,
        requiredStore: 'assets',
        blockedTimeoutMs: 25,
        onUpgrade: () => {},
        onVersionChange: () => {},
      });

      expect(db).toBeNull();
      expect(deleteSpy).not.toHaveBeenCalled();
    });
  });

  describe('2. UI / HUD High-Frequency Render Storm Elimination', () => {
    it('OfficialMouseInputStrip incurs 0 React re-renders across 100 rapid mousemove events while updating DOM arrows', () => {
      vi.useFakeTimers();
      let renders = 0;
      root = createRoot(host);
      act(() => {
        root!.render(
          <Profiler id="mouse-strip" onRender={() => { renders += 1; }}>
            <OfficialMouseInputStrip pointerCaptured />
          </Profiler>,
        );
      });
      expect(renders).toBe(1);

      const rightArrow = host.querySelector('[data-mouse-dir="right"]')!;
      expect(rightArrow.getAttribute('data-active')).toBe('false');

      for (let i = 0; i < 100; i += 1) {
        const evt = new MouseEvent('mousemove', { bubbles: true });
        Object.defineProperty(evt, 'movementX', { value: 6 });
        Object.defineProperty(evt, 'movementY', { value: -4 });
        window.dispatchEvent(evt);
      }

      // 0 React re-renders, direct DOM attribute updates active!
      expect(renders).toBe(1);
      expect(rightArrow.getAttribute('data-active')).toBe('true');
      expect(host.querySelector('[data-mouse-dir="up"]')?.getAttribute('data-active')).toBe('true');

      vi.advanceTimersByTime(160);
      expect(renders).toBe(1);
      expect(rightArrow.getAttribute('data-active')).toBe('false');
    });

    it('TopScoreboardBar and BottomLeftStatusPanel React.memo skip 25 Hz unchanged ticks', () => {
      const outpostRingSpy = vi.spyOn(scoreboardHelpers, 'resolveOutpostRingState');
      const statusDisplaySpy = vi.spyOn(robotStatus, 'robotStatusDisplay');

      const baseSnap = new RefereeEngine2027('rmuc2027_7v7', () => 0.5).getSnapshot();
      baseSnap.stage = MatchStage.InProgress;
      baseSnap.phaseRemainingSeconds = 419.8;
      const noop = () => {};
      const dummyRenderStats = useAppStore.getState().renderStats;
      const dummyPerf = useAppStore.getState().perfStats;
      const notices: never[] = [];
      const robotNotices: never[] = [];

      root = createRoot(host);

      const renderWith = (snap: MatchSnapshot, activeKeys: Record<string, boolean>) => {
        const localRobot = snap.robots.find((r) => r.robotId === 3);
        act(() => {
          root!.render(
            <>
              <TopScoreboardBar
                snapshot={snap}
                viewerTeam="red"
                localRobotId={3}
                renderStats={dummyRenderStats}
                perf={dummyPerf}
                collapsed={false}
                onToggleCollapse={noop}
                showTopRightStats={false}
              />
              <BottomLeftStatusPanel
                robot={localRobot}
                snapshot={snap}
                notices={notices}
                robotNotices={robotNotices}
                activeKeys={activeKeys}
              />
            </>,
          );
        });
      };

      renderWith(baseSnap, {});
      const initialOutpostCalls = outpostRingSpy.mock.calls.length;
      const initialStatusCalls = statusDisplaySpy.mock.calls.length;
      expect(initialOutpostCalls).toBeGreaterThan(0);
      expect(initialStatusCalls).toBe(1);

      // Push 10 new snapshot objects within the same integer second and with changing activeKeys
      for (let i = 1; i <= 10; i += 1) {
        const tickSnap: MatchSnapshot = {
          ...baseSnap,
          sequence: baseSnap.sequence + i,
          elapsedSeconds: baseSnap.elapsedSeconds + i * 0.04,
          phaseRemainingSeconds: 419.8 - i * 0.04,
          robots: baseSnap.robots.map((r) => ({ ...r })),
          territories: baseSnap.territories.map((t) => ({ ...t })),
        };
        renderWith(tickSnap, { KeyW: i % 2 === 0 });
      }
      // 0 extra renders inside TopScoreboardBar or BottomLeftStatusPanel!
      expect(outpostRingSpy.mock.calls.length).toBe(initialOutpostCalls);
      expect(statusDisplaySpy.mock.calls.length).toBe(initialStatusCalls);
    });

    it('OfficialHitFeedbackOverlay clears once on mount, does 0 idle clears on 25 Hz damageBreakdown churn, and never ghost-flashes across respawn/block', () => {
      const mockCtx = createMock2dCtx();
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCtx as never);
      root = createRoot(host);

      const renderHit = (props: React.ComponentProps<typeof OfficialHitFeedbackOverlay>) => {
        act(() => {
          root!.render(<OfficialHitFeedbackOverlay {...props} />);
        });
      };

      // Initial healthy mount clears virgin canvas once and seeds baseline without flashing.
      renderHit({
        robotId: 3,
        hp: 200,
        maxHp: 200,
        isAlive: true,
        damageBreakdown: { projectile17mm: 50, collision: 10 },
        blocked: false,
      });
      expect(mockCtx.clearRect).toHaveBeenCalledTimes(1);
      expect(mockCtx.createRadialGradient).not.toHaveBeenCalled();

      // 20 ticks of fresh object references with identical numeric values -> 0 additional clears/draws
      for (let i = 0; i < 20; i += 1) {
        renderHit({
          robotId: 3,
          hp: 200,
          maxHp: 200,
          isAlive: true,
          damageBreakdown: { projectile17mm: 50, collision: 10 },
          blocked: false,
        });
      }
      expect(mockCtx.clearRect).toHaveBeenCalledTimes(1);
      expect(mockCtx.createRadialGradient).not.toHaveBeenCalled();

      // Yellow-card/respawn block -> unblocked with SAME cumulative damage -> 0 ghost red flash!
      renderHit({
        robotId: 3,
        hp: 200,
        maxHp: 200,
        isAlive: true,
        damageBreakdown: { projectile17mm: 50, collision: 10 },
        blocked: true,
      });
      renderHit({
        robotId: 3,
        hp: 200,
        maxHp: 200,
        isAlive: true,
        damageBreakdown: { projectile17mm: 50, collision: 10 },
        blocked: false,
      });
      expect(mockCtx.createRadialGradient).not.toHaveBeenCalled();
    });

    it('CustomUiCanvas deduplicates identical 25 Hz 0x0301 primitive arrays and redraws only on content change', () => {
      const mockCtx = createMock2dCtx();
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCtx as never);
      root = createRoot(host);

      const makeGraphics = (x: number): SightGraphicPrimitive[] => [
        {
          name: 1,
          type: 2,
          layer: 0,
          color: 1,
          width: 2,
          x,
          y: 540,
          endX: 0,
          endY: 0,
          radius: 12,
          startAngle: 0,
          endAngle: 0,
          fontSize: 0,
          text: '',
        },
      ];

      act(() => root!.render(<CustomUiCanvas graphics={makeGraphics(960)} visible isBlueTeam={false} />));
      expect(mockCtx.clearRect).toHaveBeenCalledTimes(1);

      // 15 new arrays with identical content -> 0 extra redraws!
      for (let i = 0; i < 15; i += 1) {
        act(() => root!.render(<CustomUiCanvas graphics={makeGraphics(960)} visible isBlueTeam={false} />));
      }
      expect(mockCtx.clearRect).toHaveBeenCalledTimes(1);

      // Actual content change -> immediately redraws!
      act(() => root!.render(<CustomUiCanvas graphics={makeGraphics(980)} visible isBlueTeam={false} />));
      expect(mockCtx.clearRect).toHaveBeenCalledTimes(2);
    });

    it('OscilloscopeCanvas uses a single ResizeObserver across sample updates and scopeSeries binary search preserves exact tie-break', () => {
      const mockCtx = createMock2dCtx();
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCtx as never);

      let roConstructs = 0;
      const origRO = globalThis.ResizeObserver;
      class CountingRO {
        constructor(_cb: ResizeObserverCallback) { roConstructs += 1; }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
      globalThis.ResizeObserver = CountingRO as unknown as typeof ResizeObserver;

      try {
        const sig = getRefereeSignalById('ref.0x0201.current_HP')!;
        const channels = [{ signalId: sig.id, visible: true, color: '#00D4FF', signal: sig }];
        const samples: OscilloscopeSample[] = [
          { timestampS: 1, values: { current_HP: 200 } },
          { timestampS: 2, values: { current_HP: 190 } },
        ];
        root = createRoot(host);
        for (let i = 0; i < 10; i += 1) {
          const next = [...samples, { timestampS: 3 + i * 0.1, values: { current_HP: 190 - i } }];
          act(() => {
            root!.render(
              <OscilloscopeCanvas
                visibleSamples={next}
                activeChannels={channels}
                timebaseSec={10}
                autoScale
                normalize={false}
                cursorRatio={null}
                cursorSample={next[next.length - 1]}
                onCursorRatioChange={() => {}}
              />,
            );
          });
        }
        expect(roConstructs).toBe(1);
      } finally {
        globalThis.ResizeObserver = origRO;
      }

      // Binary search verification
      const series: OscilloscopeSample[] = [
        { timestampS: 0, values: {} },
        { timestampS: 2, values: {} },
        { timestampS: 4, values: {} },
        { timestampS: 10, values: {} },
      ];
      expect(samplesInWindow(series, 10)).toBe(series);
      expect(samplesInWindow(series, 6).map((s) => s.timestampS)).toEqual([4, 10]);
      // Exact tie at targetT = 3 (equidistant to 2 and 4) -> earlier sample (2) wins
      expect(sampleAtCursor(series, 10, 0.3)?.timestampS).toBe(2);

      // ScopeSampler O(k) incremental tail cache hit
      const sampler = new ScopeSampler();
      const tel = {
        matchSnapshot: null,
        selectedRobotId: 3,
        perfStats: useAppStore.getState().perfStats,
        mcuBoards: [],
        controlSource: 'direct' as const,
      };
      const buf: OscilloscopeSample[] = [{ timestampS: 1, values: { current_HP: 200 } }];
      const first = sampler.enrich(buf, { arenaId: 'rmuc2027_7v7', resetSequence: 1 }, tel, 100);
      const second = sampler.enrich(buf, { arenaId: 'rmuc2027_7v7', resetSequence: 1 }, tel, 140);
      expect(second).toBe(first);
      buf.push({ timestampS: 1.1, values: { current_HP: 180 } });
      const third = sampler.enrich(buf, { arenaId: 'rmuc2027_7v7', resetSequence: 1 }, tel, 180);
      expect(third).toHaveLength(2);
      expect(third[0]).toBe(first[0]);
    });
  });

  describe('3. Runtime Multi-Subscriber GameplayFeedback & Audio Fixes', () => {
    it('GameplayFeedback uses subscribeArmorHit without overriding sibling armor-hit subscribers', () => {
      const listeners = new Set<(hit: Record<string, unknown>) => void>();
      const fakeRuntime = {
        session: {
          subscribeArmorHit: (fn: (hit: Record<string, unknown>) => void) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          getLatestRenderFrame: () => null,
          getPhysicsBridge: () => null,
          getLatestMatchSnapshot: () => new RefereeEngine2027('rmuc2027_7v7', () => 0.5).getSnapshot(),
        },
        engineBridge: {
          isMcuHilActive: () => false,
        },
      };
      const siblingSpy = vi.fn();
      const feedbackSpy = vi.fn();
      fakeRuntime.session.subscribeArmorHit(siblingSpy);

      const feedback = new GameplayFeedback(fakeRuntime as never, () => 1234, feedbackSpy);
      const unbind = feedback.bindArmorHitFeedback(3);

      for (const fn of listeners) {
        fn({
          targetId: 3,
          shooterId: 103,
          armorId: 0,
          ammoType: '17mm',
          surfaceKind: 'robot-armor',
          hitPosXMm: 0,
          hitPosYMm: 0,
        });
      }
      expect(siblingSpy).toHaveBeenCalledTimes(1);
      expect(feedbackSpy).toHaveBeenCalledTimes(1);

      unbind();
      expect(listeners.size).toBe(1); // sibling listener preserved!
      feedback.dispose();
    });

    it('SfxPlayer caps concurrent voices at 16 and disconnects AudioBufferSourceNode onended', async () => {
      const createdSources: Array<{
        start: ReturnType<typeof vi.fn>;
        stop: ReturnType<typeof vi.fn>;
        disconnect: ReturnType<typeof vi.fn>;
        onended: (() => void) | null;
      }> = [];
      const fakeCtx = {
        state: 'running',
        currentTime: 0,
        createBufferSource: vi.fn(() => {
          const src = {
            buffer: null,
            connect: vi.fn(),
            disconnect: vi.fn(),
            start: vi.fn(),
            stop: vi.fn(),
            onended: null as (() => void) | null,
          };
          createdSources.push(src);
          return src;
        }),
      };
      const fakeBuf = {} as AudioBuffer;
      const output = {
        settings: { muted: false, bgmVolume: 0.5, sfxVolume: 0.8 },
        current: fakeCtx,
        ensureGraph: () => ({ ctx: fakeCtx, sfx: {} }),
        decode: vi.fn(async () => fakeBuf),
      } as unknown as AudioOutput;

      const player = new SfxPlayer(output);
      for (let i = 0; i < 20; i += 1) {
        await player.play('fire_17mm');
      }
      expect(createdSources).toHaveLength(20);
      // 4 oldest voices evicted (stopped & disconnected) so at most 16 stay active
      expect(
        createdSources
          .slice(0, 4)
          .every((s) => s.stop.mock.calls.length === 1 && s.disconnect.mock.calls.length === 1),
      ).toBe(true);
      createdSources[10].onended?.();
      expect(createdSources[10].disconnect).toHaveBeenCalledTimes(1);
    });

    it('CuePlayer bounds unknown-duration HTMLAudioElement playback instead of hanging forever', async () => {
      vi.useFakeTimers();
      const origAudio = globalThis.Audio;
      const fakeEl = {
        duration: Number.NaN,
        currentTime: 0,
        volume: 1,
        loop: false,
        play: vi.fn(() => Promise.resolve()),
        pause: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      globalThis.Audio = vi.fn(() => fakeEl) as unknown as typeof Audio;
      try {
        const output = {
          settings: { muted: false, bgmVolume: 0.5, sfxVolume: 0.8 },
          current: null,
          ensureGraph: () => null,
          decode: async () => null,
          fallbackAssets: { getObjectUrl: async () => 'blob:cue' },
          isUnlocked: () => true,
        } as unknown as AudioOutput;

        const player = new CuePlayer(output);
        let settled = false;
        const p = player.play('countdown_5s').then(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(16_000);
        await p;
        expect(settled).toBe(true);
      } finally {
        globalThis.Audio = origAudio;
      }
    });

    it('RoomAudioPlayback guards negative startCue offset to 0', () => {
      let receivedOffset = -1;
      const fakeAudio = {
        stopCue: vi.fn(),
        alignBgm: vi.fn(),
        pauseBgm: vi.fn(),
        stopBgm: vi.fn(),
        selectRoomBgm: vi.fn(),
        getState: () => ({ muted: false, unlocked: true, activeBgm: null }),
        isCuePlaying: () => false,
        playCue: vi.fn((_id: string, cursor?: (dur: number) => number) => {
          receivedOffset = cursor ? cursor(5.0) : -1;
          return Promise.resolve(true);
        }),
      };
      const playback = new RoomAudioPlayback(fakeAudio as never);
      playback.setAnchor({
        stage: MatchStage.Countdown5s,
        paused: false,
        positionMs: () => -500, // negative clock skew
      } as never);
      expect(receivedOffset).toBe(0);
      playback.setAnchor(null);
    });

    it('RuntimeAudio narrows store subscription and ignores unrelated 25 Hz telemetry ticks', () => {
      const audio = new RuntimeAudio({ getRoomAudioAnchor: () => null });
      const syncSpy = vi.spyOn(audio, 'sync').mockImplementation(() => {});
      audio.bind(() => false);

      const snap = new RefereeEngine2027('rmuc2027_7v7', () => 0.5).getSnapshot();
      useAppStore.getState().setMatchSnapshot({ ...snap, elapsedSeconds: 1.0 });
      expect(syncSpy).toHaveBeenCalledTimes(1); // initial sync on first state read

      useAppStore.getState().setMatchSnapshot({ ...snap, elapsedSeconds: 1.04 });
      useAppStore.getState().setPerfStats({ ...useAppStore.getState().perfStats, physicsStepMs: 1.5 });
      expect(syncSpy).toHaveBeenCalledTimes(1);

      // Actual screen transition triggers sync
      useAppStore.getState().setScreen('arena');
      expect(syncSpy).toHaveBeenCalledTimes(2);
      audio.dispose();
    });
  });

  describe('4. Zero-Cost Security & Privacy Hygiene', () => {
    it('does NOT expose destructive verifyIdentityRoundTrip on window.__SIMMASTER_DIAG__', () => {
      installRuntimeDiagnostics({
        session: { getAutoAimTelemetry: () => ({ locked: false }) } as never,
        assets: {} as never,
        engineBridge: {} as never,
        startSoloSession: async () => {},
        setTestSlowdownEnabled: () => {},
      });
      const diag = (window as unknown as { __SIMMASTER_DIAG__?: Record<string, unknown> }).__SIMMASTER_DIAG__;
      expect(diag).toBeTruthy();
      expect('verifyIdentityRoundTrip' in (diag ?? {})).toBe(false);
    });

    it('DiagnosticPrivacy redacts public IPv4 & global IPv6 while preserving version strings, timestamps & C++ symbols', () => {
      const privacy = new DiagnosticPrivacy();
      const ipv4Out = privacy.text('Peer connected from 203.0.113.42:56301');
      expect(ipv4Out).not.toContain('203.0.113.42');
      expect(ipv4Out).toMatch(/^Peer connected from \[anon-\d+\]:56301$/);

      const ipv6Out = privacy.text('IPv6 addr 2001:db8:85a3::8a2e:370:7334 connected');
      expect(ipv6Out).not.toContain('2001:db8:85a3::8a2e:370:7334');
      expect(ipv6Out).toMatch(/^IPv6 addr \[anon-\d+\] connected$/);

      expect(privacy.text('Chrome/131.0.0.0 App v1.2.3.4 version=2.4.6.8')).toBe(
        'Chrome/131.0.0.0 App v1.2.3.4 version=2.4.6.8',
      );
      expect(privacy.text('time 12:34:56 err std::runtime_error')).toBe(
        'time 12:34:56 err std::runtime_error',
      );
    });

    it('addRelay validates ws:/wss: URL protocol and rejects http/javascript/malformed URLs', () => {
      const initialCount = useAppStore.getState().relays.length;
      expect(() => useAppStore.getState().addRelay('mqtt', 'http://evil.example.com/ws')).toThrow();
      expect(() => useAppStore.getState().addRelay('mqtt', 'https://evil.example.com/ws')).toThrow();
      expect(() => useAppStore.getState().addRelay('mqtt', 'javascript:alert(1)')).toThrow();
      expect(() => useAppStore.getState().addRelay('mqtt', 'not a valid url')).toThrow();
      expect(useAppStore.getState().relays.length).toBe(initialCount);

      useAppStore.getState().addRelay('mqtt', 'wss://relay.example.com/mqtt');
      expect(useAppStore.getState().relays.length).toBe(initialCount + 1);
      expect(useAppStore.getState().relays.at(-1)?.url).toBe('wss://relay.example.com/mqtt');
    });
  });
});
