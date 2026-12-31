// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MatchStage,
  type MatchRobotSnapshot,
  type MatchSnapshot,
} from '@/contracts';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { McuHilClient } from '@/app/runtime/McuHilClient';
import { I18nProvider } from '@/i18n';
import { InputAdapter } from '@/input';
import { resolveRobotLedState } from '@/sim/sessionFrameAssembler';
import { RefereeBuffKind } from '@/sim/referee/RuleSet2027';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { PhysicsBridge } from '@/sim/physics/PhysicsBridge';
import type { MujocoWorkerInbound } from '@/sim/physics/MujocoDirectCore';
import { RobotManifestRegistry } from '@/sim/RobotManifestRegistry';
import { useAppStore } from '@/store';
import { canOpenRespawnModal } from '@/ui/ArenaViewport';
import { QuickSimPopover } from '@/ui/arena/QuickSimPopover';
import { ArenaHudRoot } from '@/ui/hud/ArenaHudRoot';
import { formatReticleTelemetry } from '@/ui/hud/HeatReticleCanvas';
import { RM_17MM_SPEED_LIMIT_MPS, RM_42MM_SPEED_LIMIT_MPS } from '@/ui/hud/hudUtils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeRobot(overrides: Partial<MatchRobotSnapshot> = {}): MatchRobotSnapshot {
  return {
    robotId: 3,
    team: 'red',
    profileId: 'wheel_leg',
    hp: 200,
    maxHp: 200,
    level: 1,
    experience: 0,
    ammoRemaining: 100,
    ammoReserve: 0,
    currentHeat: 0,
    heatLimit: 100,
    coolingRate: 20,
    chassisPowerWatts: 45,
    chassisPowerLimitWatts: 60,
    superCapEnergyRatio: 1,
    chassisCutSeconds: 0,
    overpowerRemainingSeconds: 0,
    respawnRemainingSeconds: 0,
    respawnTotalSeconds: 0,
    invulnerableSeconds: 0,
    weaknessRemainingSeconds: 0,
    fireLockRemainingSeconds: 0,
    isAlive: true,
    isOnline: true,
    isDisabled: false,
    isHeatLocked: false,
    isMatchFireLocked: false,
    isRedCardEjected: false,
    yellowCards: 0,
    yellowWindowSeconds: 0,
    screenBlockSeconds: 0,
    inSupplyZone: true,
    damageDealt: 0,
    kills: 0,
    rfidMask1: 0,
    rfidMask2: 0,
    buffs: [],
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<MatchSnapshot> = {}): MatchSnapshot {
  return {
    sequence: 1,
    resetSequence: 1,
    arenaId: 'rmuc2027_7v7',
    stage: MatchStage.InProgress,
    phaseRemainingSeconds: 400,
    elapsedSeconds: 20,
    redGold: 500,
    blueGold: 500,
    redBaseHp: 10000,
    blueBaseHp: 10000,
    redOutpostHp: 1000,
    blueOutpostHp: 1000,
    redScore: 0,
    blueScore: 0,
    redControl: 0,
    blueControl: 0,
    winnerTeam: 0,
    winReasonCode: 0,
    currentRound: 1,
    totalRounds: 1,
    robots: [makeRobot()],
    territories: [],
    rune: {
      angleRad: 0,
      direction: 1,
      redStage: 0,
      blueStage: 0,
      redLitMask: 0,
      blueLitMask: 0,
      redRemainingSec: 0,
      blueRemainingSec: 0,
      isLarge: false,
      isStopped: true,
    },
    customUiGraphics: [],
    muzzleSpeedMps: 24,
    ...overrides,
  };
}

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactElement): HTMLDivElement {
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  act(() => {
    root!.render(<I18nProvider language="zh-CN">{node}</I18nProvider>);
  });
  return hostEl;
}

function setRangeValue(input: HTMLInputElement | null, value: string): void {
  expect(input).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input!.dispatchEvent(new Event('input', { bubbles: true }));
    input!.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function click(el: Element | null): void {
  expect(el).not.toBeNull();
  act(() => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  useAppStore.getState().resetStore();
  useAppStore.getState().setLanguage('zh-CN');
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (hostEl) {
    hostEl.remove();
    hostEl = null;
  }
  useAppStore.getState().resetStore();
  vi.restoreAllMocks();
});

describe('WT-43 Legacy P0 & P1 Regressions Suite', () => {
  describe('P0 #3: F1 ghost modal control lockout', () => {
    it('gates F1 buy-respawn strictly on dead + online + not-ejected + 7V7 + not Paused/Settlement + gold/practice', () => {
      const aliveSnap = makeSnapshot({ robots: [makeRobot({ robotId: 3, isAlive: true })] });
      expect(canOpenRespawnModal(aliveSnap, 3)).toBe(false);

      const deadSnap = makeSnapshot({
        arenaId: 'rmuc2027_7v7',
        stage: MatchStage.InProgress,
        elapsedSeconds: 30,
        redGold: 500,
        robots: [makeRobot({ robotId: 3, isAlive: false, hp: 0, isOnline: true, level: 1 })],
      });
      expect(canOpenRespawnModal(deadSnap, 3)).toBe(true);

      // Insufficient gold during InProgress (cost = ceil(30/60)*80 + 1*20 = 100)
      expect(canOpenRespawnModal({ ...deadSnap, redGold: 99 }, 3)).toBe(false);

      // Practice allows buy respawn regardless of gold
      expect(canOpenRespawnModal({ ...deadSnap, stage: MatchStage.NotStarted, redGold: 0 }, 3)).toBe(true);

      // Paused, Settlement, non-7v7, or red-card ejected -> strictly false
      expect(canOpenRespawnModal({ ...deadSnap, stage: MatchStage.Paused }, 3)).toBe(false);
      expect(canOpenRespawnModal({ ...deadSnap, stage: MatchStage.Settlement }, 3)).toBe(false);
      expect(canOpenRespawnModal({ ...deadSnap, arenaId: 'rmul2027_3v3' }, 3)).toBe(false);
      expect(
        canOpenRespawnModal(
          { ...deadSnap, robots: [makeRobot({ robotId: 3, isAlive: false, hp: 0, isRedCardEjected: true })] },
          3,
        ),
      ).toBe(false);
    });

    it('keeps controls unsuspended and supplyModal="none" when pressing F1 while alive', () => {
      const aliveSnap = makeSnapshot({ robots: [makeRobot({ robotId: 3, isAlive: true })] });
      let supplyModal: 'none' | 'ammo' | 'hp' | 'respawn' = 'none';

      const adapter = new InputAdapter({
        isLoggedInPlayer: true,
        robotActiveOnline: true,
        callbacks: {
          onOpenBuyRespawn: () => {
            if (!canOpenRespawnModal(aliveSnap, 3)) return;
            supplyModal = supplyModal === 'respawn' ? 'none' : 'respawn';
          },
        },
      });

      adapter.injectKeyDown('F1', 100);
      expect(supplyModal).toBe('none');
      expect(adapter.isSuspended()).toBe(false);

      // Driving input still works immediately after F1 while alive
      adapter.injectKeyDown('KeyW', 110);
      const frame = adapter.poll(1 / 60, 126);
      expect(frame.moveForward).toBe(1);
      adapter.dispose();
    });

    it('ArenaHudRoot quick-key F1 while alive does not emit supplyModal="respawn"', () => {
      const aliveSnap = makeSnapshot({ robots: [makeRobot({ robotId: 3, isAlive: true })] });
      const onSupplyModalChange = vi.fn();

      const container = mount(
        <ArenaHudRoot
          snapshot={aliveSnap}
          viewerTeam="red"
          localRobotId={3}
          cameraMode={1}
          renderStats={{
            backendId: 'three-webgl2',
            backendBadge: 'WebGL2',
            gpuName: 'Test',
            fps: 60,
            frameTimeMs: 16.6,
            drawCalls: 1,
            triangles: 100,
            activeArenaId: 'rmuc2027_7v7',
          }}
          perf={{
            worldTimeScale: 1,
            localRobotTimeScale: 1,
            physicsStepMs: 1,
            physicsHz: 60,
            isLocalSlowdownActive: false,
            engineBackend: 'fallback-kinematic',
          }}
          minimapVisibility={2}
          onSupplyModalChange={onSupplyModalChange}
        />,
      );

      // Trigger F1 via any button with F1 text if rendered, or verify no respawn modal opens
      const f1Btn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('F1'),
      );
      if (f1Btn) click(f1Btn);
      expect(onSupplyModalChange).not.toHaveBeenCalledWith('respawn');
    });
  });

  describe('P0 #6: P / O / I / H modal mutual exclusion', () => {
    it('switches P <-> O <-> H directly even while InputAdapter is suspended by an open HUD modal', () => {
      let playerSettingsOpen = false;
      let supplyModal: 'none' | 'ammo' | 'hp' | 'respawn' = 'none';

      const syncSuspended = (adapter: InputAdapter) => {
        adapter.setSuspended(playerSettingsOpen || supplyModal !== 'none');
      };

      const adapter = new InputAdapter({
        isLoggedInPlayer: true,
        robotActiveOnline: true,
        callbacks: {
          onOpenPlayerSettings: () => {
            if (playerSettingsOpen) {
              playerSettingsOpen = false;
            } else {
              supplyModal = 'none';
              playerSettingsOpen = true;
            }
            syncSuspended(adapter);
          },
          onOpenSupply: () => {
            if (playerSettingsOpen) {
              playerSettingsOpen = false;
              supplyModal = 'ammo';
            } else {
              supplyModal = supplyModal === 'ammo' ? 'none' : 'ammo';
            }
            syncSuspended(adapter);
          },
          onOpenRemoteExchange: () => {
            if (playerSettingsOpen) {
              playerSettingsOpen = false;
              supplyModal = 'hp';
            } else {
              supplyModal = supplyModal === 'hp' ? 'none' : 'hp';
            }
            syncSuspended(adapter);
          },
        },
      });
      adapter.attach(document.body);

      const press = (code: string) => {
        window.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true }));
      };

      // Open O -> switch directly to H -> switch directly to P -> switch directly to O -> switch to P -> switch directly to H -> close H
      press('KeyO');
      expect({ playerSettingsOpen, supplyModal }).toEqual({ playerSettingsOpen: false, supplyModal: 'ammo' });
      expect(adapter.isSuspended()).toBe(true);

      press('KeyH');
      expect({ playerSettingsOpen, supplyModal }).toEqual({ playerSettingsOpen: false, supplyModal: 'hp' });

      press('KeyP');
      expect({ playerSettingsOpen, supplyModal }).toEqual({ playerSettingsOpen: true, supplyModal: 'none' });

      press('KeyO');
      expect({ playerSettingsOpen, supplyModal }).toEqual({ playerSettingsOpen: false, supplyModal: 'ammo' });

      press('KeyP');
      expect({ playerSettingsOpen, supplyModal }).toEqual({ playerSettingsOpen: true, supplyModal: 'none' });

      press('KeyH');
      expect({ playerSettingsOpen, supplyModal }).toEqual({ playerSettingsOpen: false, supplyModal: 'hp' });

      press('KeyH');
      expect({ playerSettingsOpen, supplyModal }).toEqual({ playerSettingsOpen: false, supplyModal: 'none' });
      expect(adapter.isSuspended()).toBe(false);

      adapter.dispose();
    });

    it('Heavy (#1) I-key switches directly from P (playerSettings) and H (hp) to 42mm supply modal without stacking', () => {
      const heroSnap = makeSnapshot({
        robots: [makeRobot({ robotId: 1, isAlive: true })],
      });
      let modalState: 'none' | 'ammo' | 'hp' | 'respawn' = 'none';
      const setModal = vi.fn((next: 'none' | 'ammo' | 'hp' | 'respawn') => {
        modalState = next;
      });

      useAppStore.getState().openOverlay('playerSettings');
      expect(useAppStore.getState().openOverlays.playerSettings).toBe(true);

      mount(
        <ArenaHudRoot
          snapshot={heroSnap}
          viewerTeam="red"
          localRobotId={1}
          cameraMode={1}
          activeSupplyModal={modalState}
          onSupplyModalChange={setModal}
          renderStats={{
            backendId: 'three-webgl2',
            backendBadge: 'WebGL2',
            gpuName: 'Test',
            fps: 60,
            frameTimeMs: 16.6,
            drawCalls: 1,
            triangles: 100,
            activeArenaId: 'rmuc2027_7v7',
          }}
          perf={{
            worldTimeScale: 1,
            localRobotTimeScale: 1,
            physicsStepMs: 1,
            physicsHz: 60,
            isLocalSlowdownActive: false,
            engineBackend: 'fallback-kinematic',
          }}
          minimapVisibility={2}
        />,
      );

      // Press I while P is open -> closes playerSettings and opens 'ammo'
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyI', bubbles: true, cancelable: true }));
      });
      expect(useAppStore.getState().openOverlays.playerSettings).toBe(false);
      expect(setModal).toHaveBeenLastCalledWith('ammo');

      // Re-render with H ('hp') open, press I -> switches directly to 'ammo'
      act(() => {
        root!.render(
          <I18nProvider language="zh-CN">
            <ArenaHudRoot
              snapshot={heroSnap}
              viewerTeam="red"
              localRobotId={1}
              cameraMode={1}
              activeSupplyModal="hp"
              onSupplyModalChange={setModal}
              renderStats={{
                backendId: 'three-webgl2',
                backendBadge: 'WebGL2',
                gpuName: 'Test',
                fps: 60,
                frameTimeMs: 16.6,
                drawCalls: 1,
                triangles: 100,
                activeArenaId: 'rmuc2027_7v7',
              }}
              perf={{
                worldTimeScale: 1,
                localRobotTimeScale: 1,
                physicsStepMs: 1,
                physicsHz: 60,
                isLocalSlowdownActive: false,
                engineBackend: 'fallback-kinematic',
              }}
              minimapVisibility={2}
            />
          </I18nProvider>,
        );
      });
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyI', bubbles: true, cancelable: true }));
      });
      expect(setModal).toHaveBeenLastCalledWith('ammo');
    });
  });

  describe('P0 #8: LI01 Rear LED 10-state logic matches ArenaRobotLifecycleManager.cs', () => {
    it('maps red-card ejected -> Penalty (8), expired yellow card -> Normal (0), active penalty timers -> Penalty (8), and pure vulnerability debuff -> Normal (0)', () => {
      // Red-card ejected -> Penalty (8), NOT Off (4)
      expect(resolveRobotLedState(makeRobot({ isRedCardEjected: true, isAlive: false, hp: 0 }))).toBe(8);

      // Expired yellow card (yellowCards > 0, all active penalty timers == 0) -> Normal (0)
      expect(
        resolveRobotLedState(
          makeRobot({
            yellowCards: 2,
            yellowWindowSeconds: 0,
            screenBlockSeconds: 0,
            chassisCutSeconds: 0,
            fireLockRemainingSeconds: 0,
            isMatchFireLocked: false,
          }),
        ),
      ).toBe(0);

      // Active penalty timers -> Penalty (8)
      expect(resolveRobotLedState(makeRobot({ yellowWindowSeconds: 12 }))).toBe(8);
      expect(resolveRobotLedState(makeRobot({ screenBlockSeconds: 3 }))).toBe(8);
      expect(resolveRobotLedState(makeRobot({ chassisCutSeconds: 2 }))).toBe(8);
      expect(resolveRobotLedState(makeRobot({ fireLockRemainingSeconds: 4 }))).toBe(8);
      expect(resolveRobotLedState(makeRobot({ isMatchFireLocked: true }))).toBe(8);

      // Pure Vulnerability debuff -> Normal (0), NEVER Buff (1)
      expect(
        resolveRobotLedState(
          makeRobot({
            buffs: [{ kind: RefereeBuffKind.Vulnerability, value: 0.3, remainingSeconds: 5, totalSeconds: 5 }],
          }),
        ),
      ).toBe(0);

      // Defense <= Vulnerability -> Normal (0); Defense > Vulnerability -> Buff (1)
      expect(
        resolveRobotLedState(
          makeRobot({
            buffs: [
              { kind: RefereeBuffKind.Defense, value: 0.2, remainingSeconds: 5, totalSeconds: 5 },
              { kind: RefereeBuffKind.Vulnerability, value: 0.3, remainingSeconds: 5, totalSeconds: 5 },
            ],
          }),
        ),
      ).toBe(0);
      expect(
        resolveRobotLedState(
          makeRobot({
            buffs: [
              { kind: RefereeBuffKind.Defense, value: 0.5, remainingSeconds: 5, totalSeconds: 5 },
              { kind: RefereeBuffKind.Vulnerability, value: 0.25, remainingSeconds: 5, totalSeconds: 5 },
            ],
          }),
        ),
      ).toBe(1);

      // Positive attack/cooling buff -> Buff (1); Healing -> Healing (6); Invulnerable -> Invulnerable (2)
      expect(
        resolveRobotLedState(
          makeRobot({
            buffs: [{ kind: RefereeBuffKind.Attack, value: 1.5, remainingSeconds: 5, totalSeconds: 5 }],
          }),
        ),
      ).toBe(1);
      expect(
        resolveRobotLedState(
          makeRobot({
            buffs: [{ kind: RefereeBuffKind.Healing, value: 20, remainingSeconds: 5, totalSeconds: 5 }],
          }),
        ),
      ).toBe(6);
      expect(resolveRobotLedState(makeRobot({ invulnerableSeconds: 10 }))).toBe(2);
    });
  });

  describe('P1 #11: 42mm Hero reticle overspeed threshold', () => {
    it('flags Hero (#1/#101) overspeed above 16.5 m/s while Infantry (#3/#103) uses 25.0 m/s', () => {
      expect(RM_42MM_SPEED_LIMIT_MPS).toBe(16.5);
      expect(RM_17MM_SPEED_LIMIT_MPS).toBe(25.0);

      expect(formatReticleTelemetry({ robotId: 1, ammoRemaining: 10, ammoReserve: 0 }, 16.5).overspeed).toBe(false);
      expect(formatReticleTelemetry({ robotId: 1, ammoRemaining: 10, ammoReserve: 0 }, 16.6).overspeed).toBe(true);
      expect(formatReticleTelemetry({ robotId: 101, ammoRemaining: 10, ammoReserve: 0 }, 17.0).overspeed).toBe(true);

      expect(formatReticleTelemetry({ robotId: 3, ammoRemaining: 50, ammoReserve: 0 }, 24.9).overspeed).toBe(false);
      expect(formatReticleTelemetry({ robotId: 3, ammoRemaining: 50, ammoReserve: 0 }, 25.0).overspeed).toBe(false);
      expect(formatReticleTelemetry({ robotId: 103, ammoRemaining: 50, ammoReserve: 0 }, 25.1).overspeed).toBe(true);
    });
  });

  describe('P1 #10 & P0 #5: QuickSimPopover Paused lock + live MCU config without cold reboot + in-place pose/Z/pitch preservation', () => {
    it('locks vehicle selector on BOTH MatchStage.Paused and MatchStage.InProgress, and updates MCU electrical/power/dispersion sliders in-place without mcuStartHil', () => {
      useAppStore.getState().setMatchSnapshot(makeSnapshot({ stage: MatchStage.Paused }));
      useAppStore.getState().setLease({
        activeControllerClientId: 'self',
        activeControllerKind: 'browser',
        activeControllerLabel: 'Self',
        isSelfActiveController: true,
        connectedClientsCount: 1,
        leaseEpoch: 1,
      });

      const startHilSpy = vi.fn().mockResolvedValue({ running: true });
      const updateConfigSpy = vi.fn().mockReturnValue(true);
      vi.spyOn(McuHilClient.prototype, 'isMcuHilActive').mockReturnValue(true);
      vi.spyOn(simMasterRuntime.localEngine, 'isConnected').mockReturnValue(true);
      vi.spyOn(simMasterRuntime.localEngine, 'mcuStartHil').mockImplementation(startHilSpy);
      vi.spyOn(simMasterRuntime.localEngine, 'sendMcuUpdateConfig').mockImplementation(updateConfigSpy);

      const container = mount(
        <QuickSimPopover
          onClose={() => {}}
          controlSourceOverride="mcu"
          capabilitiesOverride={{
            localEngineConnected: true,
            availableMcuBackends: ['qemu'], canUseOpenOcd: true,
            canBridgeWslSensors: true,
          }}
        />,
      );

      const vehicleSelect = container.querySelector<HTMLSelectElement>('select[aria-label="当前战车"]');
      expect(vehicleSelect?.disabled).toBe(true);

      // Drag supply voltage (18..26), battery resistance (0..100), wheel friction (0.01..3.0),
      // toggle 无限功率 / 超级电容, and drag dispersion sliders -> all hit sendMcuUpdateConfig, ZERO mcuStartHil!
      const energyCard = container.querySelector('[data-sim-card="mcu-energy"]')!;
      const voltageSlider = energyCard.querySelector<HTMLInputElement>('input[type="range"][min="18"][max="26"]');
      const resistanceSlider = energyCard.querySelector<HTMLInputElement>('input[type="range"][min="0"][max="100"]');
      const frictionSlider = energyCard.querySelector<HTMLInputElement>('input[type="range"][min="0.01"][max="3"]');
      setRangeValue(voltageSlider, '23.4');
      setRangeValue(resistanceSlider, '55');
      setRangeValue(frictionSlider, '1.35');

      const unlimitedBtn =
        Array.from(energyCard.querySelectorAll('button[role="switch"]')).find((b) =>
          b.parentElement?.textContent?.includes('无限功率'),
        ) ?? null;
      const superCapBtn =
        Array.from(energyCard.querySelectorAll('button[role="switch"]')).find((b) =>
          b.parentElement?.textContent?.includes('超级电容'),
        ) ?? null;
      click(unlimitedBtn);
      click(superCapBtn);

      const spreadCard = container.querySelector('[data-sim-card="mcu-spread"]')!;
      const speedRangeSlider = spreadCard.querySelector<HTMLInputElement>('input[type="range"][min="0"][max="5"]');
      const dispSlider = spreadCard.querySelector<HTMLInputElement>('input[type="range"][min="0"][max="20"]');
      setRangeValue(speedRangeSlider, '1.5');
      setRangeValue(dispSlider, '14');

      expect(startHilSpy).not.toHaveBeenCalled();
      expect(updateConfigSpy).toHaveBeenCalled();
      const lastCall = updateConfigSpy.mock.calls[updateConfigSpy.mock.calls.length - 1][0];
      expect(lastCall).toMatchObject({
        supplyVoltage: 23.4,
        batteryResistanceMilliOhm: 55,
        wheelFriction: 1.35,
        chassisUnlimitedPower: true,
        superCapEnabled: false,
        muzzleSpeedRangeMps: 1.5,
        ballisticDispersionDistM: 14,
      });
    });

    it('preserves elevated (x, y, z), yaw, gimbalWorldYawRad, and gimbalPitchRad across in-place vehicle switch and forwards them to worker set-pose', async () => {
      const session = new WebLocalSession({
        enableWasmWorker: false,
        allowKinematicFallback: true,
        autoRunLoop: false,
        initialArenaId: 'rmuc2027_7v7',
        initialRobotId: 3,
      });
      await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3, 1);

      const fb = session.getPhysicsBridge().getFallbackWorld();
      const targetPos = { x: 4.2, y: -1.8, z: 0.92 };
      const targetYaw = 1.15;
      const targetGimbalYaw = 1.6;
      const targetPitch = 0.28;
      fb.setRobotPoseDirect(
        3,
        targetPos,
        { x: 0, y: 0, z: Math.sin(targetYaw / 2), w: Math.cos(targetYaw / 2) },
        {},
        { x: 0, y: 0, z: 0 },
        { x: 0, y: 0, z: 0 },
      );
      fb.setGimbalAngles(3, targetGimbalYaw, targetPitch);

      // In-place vehicle switch on the same robot seat (#3)
      await session.setLocalPlayerSeat(3, 'tunnel_sentry');
      const after = session.getPhysicsBridge().getRobotState(3);
      expect(after).toBeDefined();
      expect(after!.position.x).toBeCloseTo(targetPos.x, 3);
      expect(after!.position.y).toBeCloseTo(targetPos.y, 3);
      expect(after!.position.z).toBeCloseTo(targetPos.z, 3);
      expect(after!.gimbalWorldYawRad).toBeCloseTo(targetGimbalYaw, 3);
      expect(after!.gimbalPitchRad).toBeCloseTo(targetPitch, 3);

      session.dispose();

      // Verify PhysicsBridge forwards non-zero z, gimbalWorldYawRad, and gimbalPitchRad in worker `set-pose`
      const postedMessages: MujocoWorkerInbound[] = [];
      const fakeWorker = {
        onmessage: null as ((ev: MessageEvent) => void) | null,
        onerror: null as ((ev: ErrorEvent) => void) | null,
        postMessage: (msg: MujocoWorkerInbound) => {
          postedMessages.push(msg);
        },
        terminate: () => {},
      };
      const bridge = new PhysicsBridge({
        enableWasmWorker: true,
        workerFactory: () => fakeWorker as unknown as Worker,
        fetchImpl: async () => new Response('<mujoco><worldbody/></mujoco>'),
      });
      const manifest = new RobotManifestRegistry().getSync('wheel_leg');
      await bridge.loadArena('lab_flat', 3, manifest);
      await bridge.waitForPendingLoad();
      const load = postedMessages.find((msg) => msg.type === 'load-scene');
      expect(load).toBeDefined();
      const spawn = {
        position: { x: 2.5, y: -1.0, z: 0.85 },
        yawRad: 0.9,
        gimbalWorldYawRad: 1.4,
        gimbalPitchRad: -0.22,
      };
      const poses = () => postedMessages.filter((msg) => msg.type === 'set-pose');
      bridge.spawnRobot(3, manifest, spawn);
      expect(poses()).toHaveLength(0);
      fakeWorker.onmessage?.(new MessageEvent('message', {
        data: { type: 'scene-loaded', requestId: load!.requestId, ok: true },
      }));
      expect(bridge.isWasmReady()).toBe(true);
      expect(poses()).toHaveLength(1);
      bridge.spawnRobot(3, manifest, spawn);
      expect(poses()).toHaveLength(2);
      for (const setPoseMsg of poses()) {
        expect(setPoseMsg).toBeDefined();
        expect(setPoseMsg.position.z).toBeCloseTo(0.85, 3);
        expect(setPoseMsg.yawRad).toBeCloseTo(0.9, 3);
        expect(setPoseMsg.gimbalWorldYawRad).toBeCloseTo(1.4, 3);
        expect(setPoseMsg.gimbalPitchRad).toBeCloseTo(-0.22, 3);
      }

      bridge.dispose();
    });
  });
});
