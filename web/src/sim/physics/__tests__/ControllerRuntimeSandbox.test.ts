import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  compileDirectController,
  DEFAULT_BODY_CONTROLLER_SPECIFIER,
  DirectControllerError,
  DirectControllerRuntime,
  getBuiltinRobotControllerActions,
  getSharedControllerModules,
  inspectDirectControllerActions,
} from '../controllerRuntime';
import { MujocoDirectEngine } from '../MujocoDirectCore';
import { physicsRobotKey } from '../PhysicsSceneAssets';
import { loadManifest, loadRealSceneRequest, makeStep } from './physicsFixture';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_ROOT = path.resolve(THIS_DIR, '../../../../../assets');

describe('DirectControllerRuntime (Option C sandboxed V8 loader)', () => {
  it('compiles built-in wheel_leg, tunnel_sentry, and default_body controllers with validated frozen actions', () => {
    const shared = getSharedControllerModules();
    expect(Object.keys(shared)).toEqual(
      expect.arrayContaining([
        'shared/controllers/math.js',
        'shared/controllers/chassis.js',
        'shared/controllers/gimbal.js',
        'shared/controllers/wheel_leg_balance.js',
        'shared/controllers/dual_yaw_fold.js',
        'shared/controllers/default_body.js',
      ]),
    );

    const wheelSrc = fs.readFileSync(path.join(ASSETS_ROOT, 'robots/wheel_leg/local/controller.js'), 'utf8');
    const sentrySrc = fs.readFileSync(path.join(ASSETS_ROOT, 'robots/tunnel_sentry/local/controller.js'), 'utf8');

    const wheelCompiled = compileDirectController(wheelSrc, shared);
    expect(wheelCompiled.actions.map((a) => a.id)).toEqual(['jump', 'leg_low', 'leg_mid', 'leg_high']);
    expect(Object.isFrozen(wheelCompiled.actions)).toBe(true);
    expect(Object.isFrozen(wheelCompiled.actions[0])).toBe(true);
    expect(getBuiltinRobotControllerActions('wheel_leg')).toEqual(wheelCompiled.actions);

    const sentryCompiled = compileDirectController(sentrySrc, shared);
    expect(sentryCompiled.actions.map((a) => a.id)).toEqual(['fold', 'unfold']);
    expect(getBuiltinRobotControllerActions('tunnel_sentry')).toEqual(sentryCompiled.actions);

    const defaultBody = compileDirectController(
      shared[DEFAULT_BODY_CONTROLLER_SPECIFIER],
      shared,
      DEFAULT_BODY_CONTROLLER_SPECIFIER,
    );
    expect(defaultBody.actions).toEqual([]);
  });

  it('shadows dangerous host globals to undefined inside controller execution', () => {
    const globalsToCheck = [
      'fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource', 'indexedDB', 'caches',
      'importScripts', 'navigator', 'location', 'self', 'globalThis', 'window',
      'Worker', 'SharedWorker', 'BroadcastChannel', 'postMessage', 'Function', 'eval',
      'WebAssembly', 'localStorage', 'sessionStorage', 'crypto', 'process', 'require',
      'document', 'setTimeout', 'setInterval',
    ];
    const probeScript = `
      export const actions = [];
      export function create() {
        const leaked = [];
        const values = {
          ${globalsToCheck.map((g) => `${g}: typeof ${g}`).join(',\n          ')}
        };
        for (const [k, t] of Object.entries(values)) {
          if (t !== 'undefined') leaked.push(k + ':' + t);
        }
        const thisVal = (function() { return this; })();
        if (thisVal !== undefined) leaked.push('this:' + typeof thisVal);
        if (leaked.length > 0) throw new Error('Leaked globals: ' + leaked.join(','));
        return { step() {} };
      }
    `;
    const compiled = compileDirectController(probeScript);
    expect(() => compiled.create({} as never)).not.toThrow();
  });

  it('statically rejects dynamic import(), import.meta, constructor escape, path traversal, and missing create()', () => {
    expect(() =>
      compileDirectController(`export function create() { return import('fs'); }`),
    ).toThrow(DirectControllerError);

    expect(() =>
      compileDirectController(`export const x = import.meta.url; export function create() { return { step() {} }; }`),
    ).toThrow(DirectControllerError);

    expect(() =>
      compileDirectController(`export function create() { const F = ({}).constructor; return { step() {} }; }`),
    ).toThrow(DirectControllerError);

    expect(() =>
      compileDirectController(`export function create() { const F = ({})['constructor']; return { step() {} }; }`),
    ).toThrow(DirectControllerError);

    // Sloppy-mode IIFE breakout attempt must be rejected by standalone strict FunctionBody check
    expect(() =>
      compileDirectController(`}).call(undefined); const leak = (function(){ return this; })(); (function(){ export function create() { return { step() {} }; }`),
    ).toThrow(DirectControllerError);

    // Unicode identifier escape (\u0063onstructor), __proto__, with(), Reflect/Proxy must be rejected
    expect(() =>
      compileDirectController(`export function create() { const F = ({}).\\u0063onstructor; return { step() {} }; }`),
    ).toThrow(DirectControllerError);

    expect(() =>
      compileDirectController(`export function create() { return Reflect.get({}, 'x'); }`),
    ).toThrow(DirectControllerError);

    expect(() =>
      compileDirectController(`export function create() { const p = {}; p.__proto__ = null; return { step() {} }; }`),
    ).toThrow(DirectControllerError);

    // Main-thread inspectDirectControllerActions MUST parse statically with ZERO code execution
    // (an infinite loop at top-level or inside create() must return instantly instead of freezing UI)
    const untrustedLoopSource = `
      while (true) {}
      export const actions = [{ id: 'turbo', label: 'Turbo', kind: 'momentary', defaultKey: 'KeyV' }];
      export function create() { while (true) {} }
    `;
    expect(inspectDirectControllerActions(untrustedLoopSource)).toEqual([
      { id: 'turbo', label: 'Turbo', kind: 'momentary', defaultKey: 'KeyV' },
    ]);

    expect(() =>
      compileDirectController(`import { clamp } from '../secret.js'; export function create() { return { step() {} }; }`),
    ).toThrow(DirectControllerError);

    expect(() =>
      compileDirectController(`import { nope } from 'shared/controllers/does_not_exist.js'; export function create() { return { step() {} }; }`),
    ).toThrow(DirectControllerError);

    expect(() => compileDirectController(`export const actions = [];`)).toThrow(/create\(ctx\)/);

    expect(() =>
      inspectDirectControllerActions(`export const actions = [{ id: 'boost', label: 'Boost', kind: 'momentary', defaultKey: 'KeyB' }]; export function create() { return { step() {} }; }`),
    ).not.toThrow();

    const inspected = inspectDirectControllerActions(
      `export const actions = [{ id: 'boost', label: { 'zh-CN': '加速', 'en-US': 'Boost' }, kind: 'momentary', defaultKey: 'KeyB', mobileIcon: 'boost' }]; export function create() { return { step() {} }; }`,
    );
    expect(inspected).toEqual([
      {
        id: 'boost',
        label: { 'zh-CN': '加速', 'en-US': 'Boost' },
        kind: 'momentary',
        defaultKey: 'KeyB',
        mobileIcon: 'boost',
      },
    ]);
  });

  it('rejects malformed controller scripts cleanly during loadScene without leaving corrupted engine state', async () => {
    const engine = new MujocoDirectEngine();
    try {
      const badReq = loadRealSceneRequest('lab_flat', 'wheel_leg', 3, {
        controllerSourceOverride: `import('https://evil.invalid/x.js'); export function create() { return { step() {} }; }`,
      });
      const res = await engine.loadScene(badReq);
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/Dynamic import/i);
      expect(engine.isLoaded).toBe(false);

      // Engine recovers cleanly on a subsequent valid loadScene
      const goodRes = await engine.loadScene(loadRealSceneRequest('lab_flat', 'wheel_leg', 3));
      expect(goodRes.ok, goodRes.error).toBe(true);
      expect(engine.isLoaded).toBe(true);
    } finally {
      engine.dispose();
    }
  });

  it('enforces unbypassable ChassisEnergy2027 power limits even if a rogue controller requests huge force', async () => {
    const rogueController = `
      import { quatToRotMat } from 'shared/controllers/math.js';
      export const actions = [];
      export function create() {
        return {
          step(state, _input, api) {
            const rm = quatToRotMat(state.qw, state.qx, state.qy, state.qz);
            api.applyChassisDrive({
              fxW: 1e9, fyW: 0, tauXBody: 0, tauYBody: 0, tauZBody: 0,
              liftN: 0, driveArm: 0.085, maxForce: 1e9, maxYawTorque: 1e9,
              maxSpeed: 50, wishX: 1, wishY: 0, hasMove: true, mu: 1.0,
              lateralBrakeEnabled: false, lateralAxisX: 1, lateralAxisY: 0,
              pitchUp: 0, rollRight: 0, rm,
            });
          },
        };
      }
    `;
    const engine = new MujocoDirectEngine();
    try {
      const req = loadRealSceneRequest('lab_flat', 'tunnel_sentry', 7, {
        spawnYawOverride: 0,
        controllerSourceOverride: rogueController,
      });
      const loaded = await engine.loadScene(req);
      expect(loaded.ok, loaded.error).toBe(true);
      let state = engine.getCurrentState()!;
      for (let i = 0; i < 60; i++) {
        state = engine.step(
          makeStep(0, {
            moveForward: 1,
            powerLimitEnabled: true,
            powerLimitW: 45,
            superCapEnabled: false,
            powerTripEnabled: true,
          }),
        )!;
        expect(Number.isFinite(state.chassisPowerWatts)).toBe(true);
        expect(Number.isFinite(state.bufferEnergyJ)).toBe(true);
      }
      // Power limit must cap sustained power / deplete buffer instead of allowing runaway speed
      expect(Math.hypot(state.linearVelocity.x, state.linearVelocity.y)).toBeLessThan(12.5);
      expect(state.circuitBreakerTrips).toBe(0);
    } finally {
      engine.dispose();
    }
  });

  it('changes physicsRobotKey when custom controllerSource changes so hot-swap ZIPs reload immediately', () => {
    const manifest = loadManifest('wheel_leg');
    const a = physicsRobotKey(manifest, {
      robotXml: '<mujoco/>',
      collisionMeshes: [],
      controllerSource: 'export const actions = []; export function create() { return { step() {} }; }',
    });
    const b = physicsRobotKey(manifest, {
      robotXml: '<mujoco/>',
      collisionMeshes: [],
      controllerSource: 'export const actions = [{ id: "dash", label: "Dash", kind: "momentary", defaultKey: "KeyV" }]; export function create() { return { step() {} }; }',
    });
    const bodyOnly = physicsRobotKey(manifest, {
      robotXml: '<mujoco/>',
      collisionMeshes: [],
    });
    expect(a).not.toBe(b);
    expect(a).not.toBe(bodyOnly);
  });

  it('loads default_body.js automatically when DirectControllerRuntime receives undefined source', () => {
    const runtime = new DirectControllerRuntime();
    const manifest = loadManifest('tunnel_sentry');
    const actions = runtime.load(undefined, undefined, {
      manifest,
      totalMassKg: 18,
      yawInertiaKgM2: 0.65,
      wheelCount: 4,
      hasRollerContacts: true,
      jointNames: manifest.syncJoints,
      registerGuardedJoints() {},
      publishJoint() {},
      disableTendon() {},
      configureBaseHousingContact() {},
    });
    expect(actions).toEqual([]);
    expect(runtime.isLoaded).toBe(true);
    runtime.dispose();
    expect(runtime.isLoaded).toBe(false);
  });

  it('blocks mid-air jump impulse spam so a rogue controller cannot levitate', async () => {
    const levitateController = `
      export const actions = [];
      export function create() {
        return {
          step(_state, _input, api) {
            api.applyJumpImpulse(8.0);
          },
        };
      }
    `;
    const engine = new MujocoDirectEngine();
    try {
      const req = loadRealSceneRequest('lab_flat', 'wheel_leg', 3, {
        controllerSourceOverride: levitateController,
      });
      const loaded = await engine.loadScene(req);
      expect(loaded.ok, loaded.error).toBe(true);
      let maxZ = 0;
      for (let i = 0; i < 80; i++) {
        const st = engine.step(makeStep(0, { dtSec: 0.016 }))!;
        maxZ = Math.max(maxZ, st.position.z);
      }
      // Single bounded jump peaks well under 4 m; continuous mid-air levitation would exceed 10 m
      expect(maxZ).toBeLessThan(4.5);
    } finally {
      engine.dispose();
    }
  });
});
