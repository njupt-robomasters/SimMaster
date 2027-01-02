import {
  normalizeRobotControllerActions,
  type RobotControllerActionSpec,
} from '@/contracts/RobotControllerActions';
import type { RobotManifest } from '../types';

export const DEFAULT_BODY_CONTROLLER_SPECIFIER = 'shared/controllers/default_body.js';

export const SHARED_CONTROLLER_FILES = [
  'math.js',
  'chassis.js',
  'gimbal.js',
  'wheel_leg_balance.js',
  'dual_yaw_fold.js',
  'default_body.js',
] as const;

const MAX_CONTROLLER_SOURCE_BYTES = 512 * 1024;

/**
 * Host & escape globals shadowed to `undefined` inside Option C sandboxed V8 execution.
 * Scripts may rely ONLY on pure standard ES math/collections + numeric API arguments,
 * keeping a single clean boundary for future QuickJS-WASM swap.
 */
const SHADOWED_GLOBALS = [
  'fetch',
  'WebSocket',
  'XMLHttpRequest',
  'EventSource',
  'indexedDB',
  'caches',
  'importScripts',
  'navigator',
  'location',
  'self',
  'globalThis',
  'window',
  'Worker',
  'SharedWorker',
  'BroadcastChannel',
  'postMessage',
  'Function',
  'eval',
  'WebAssembly',
  'localStorage',
  'sessionStorage',
  'crypto',
  'process',
  'require',
  'document',
  'setTimeout',
  'setInterval',
  'clearTimeout',
  'clearInterval',
] as const;

const SHADOWED_VALUES = SHADOWED_GLOBALS.map(() => undefined);

export interface ControllerCreateContext {
  readonly manifest: RobotManifest;
  readonly totalMassKg: number;
  readonly yawInertiaKgM2: number;
  readonly wheelCount: number;
  readonly hasRollerContacts: boolean;
  readonly jointNames: readonly string[];
  registerGuardedJoints(jointNames: readonly string[]): void;
  publishJoint(jointName: string): void;
  disableTendon(tendonName: string): void;
  configureBaseHousingContact(opts: {
    condim?: number;
    minSolref?: number;
    minRollingFriction?: number;
  }): void;
}

export interface ControllerChassisPose {
  readonly qw: number;
  readonly qx: number;
  readonly qy: number;
  readonly qz: number;
  readonly vx: number;
  readonly vy: number;
  readonly vz: number;
  readonly wxB: number;
  readonly wyB: number;
  readonly wzB: number;
  readonly baseComZ: number;
  readonly subtreeComZ: number;
}

export interface ControllerStepState extends ControllerChassisPose {
  dt: number;
  simTimeSec: number;
  isFirstSubstep: boolean;
  isGrounded: boolean;
  supportLoadN: number;
  wheelLoadN: number;
  traction: number;
  wallGraceSeconds: number;
  driveActive: boolean;
  inLowProfileTunnel: boolean;
  posX: number;
  posY: number;
  posZ: number;
  totalMassKg: number;
  yawInertiaKgM2: number;
  powerLimitEnabled: boolean;
  effectiveAccelScale: number;
  effectiveSpeedScale: number;
}

export interface ControllerStepInput {
  moveForward: number;
  moveRight: number;
  spinTop: boolean;
  spinDirection: -1 | 0 | 1;
  gimbalWorldYawRad: number;
  gimbalPitchRad: number;
  jumpHeightM: number;
  wheelFriction: number;
  maxSpeedMps: number;
  spinRateRadS: number;
  moveAccelMps2: number;
  spinAccelRadS2: number;
  drivePowered: boolean;
  gimbalPowered: boolean;
  actions: Readonly<Record<string, boolean>>;
  triggers: readonly string[];
}

export interface ChassisDriveApiCommand {
  fxW: number;
  fyW: number;
  tauXBody: number;
  tauYBody: number;
  tauZBody: number;
  liftN: number;
  driveArm: number;
  maxForce: number;
  maxYawTorque: number;
  maxSpeed: number;
  wishX: number;
  wishY: number;
  hasMove: boolean;
  mu: number;
  lateralBrakeEnabled: boolean;
  lateralAxisX: number;
  lateralAxisY: number;
  pitchUp: number;
  rollRight: number;
  rm: readonly number[];
}

export interface GuardedJointTarget {
  joint: string;
  value: number;
}

export interface ControllerMetaPatch {
  isFolded?: boolean;
  unfoldBlocked?: boolean;
  foldActive?: boolean;
  legHeightM?: number;
  jumpBuffered?: boolean;
}

export interface ControllerResetInit {
  readonly yawRad: number;
  readonly pitchRad: number;
  readonly gimbalWorldYawRad?: number;
}

export interface ControllerResetApi {
  setJointQpos(jointName: string, value: number): void;
  setJointQvel(jointName: string, value: number): void;
  setCtrl(jointName: string, value: number): void;
  setMeta(patch: ControllerMetaPatch): void;
}

export interface ControllerStepApi extends ControllerResetApi {
  getJointQpos(jointName: string): number;
  getJointQvel(jointName: string): number;
  zeroAllActuators(): void;
  applyJumpImpulse(jumpSpeedMps: number): boolean;
  followYawKinematic(
    targetYaw: number,
    redirect: boolean,
    mu: number,
    dt: number,
    spinAccelRadS2: number,
    maxFollowRateRadS: number,
    prevFollowYawRateRadS: number,
  ): { appliedDelta: number; nextFollowYawRateRadS: number };
  readChassisKinematics(): ControllerChassisPose;
  applyChassisDrive(cmd: ChassisDriveApiCommand): void;
  projectGuardedJoints(
    targets: readonly GuardedJointTarget[],
    options?: { active?: boolean },
  ): boolean;
}

export interface DirectControllerInstance {
  reset?(init: ControllerResetInit, api: ControllerResetApi): void;
  step(state: ControllerStepState, input: ControllerStepInput, api: ControllerStepApi): void;
}

export interface CompiledDirectController {
  readonly actions: readonly RobotControllerActionSpec[];
  readonly create: (ctx: ControllerCreateContext) => DirectControllerInstance;
}

export class DirectControllerError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'DirectControllerError';
  }
}

const builtinSharedModulesRaw = import.meta.glob<string>(
  '../../../../assets/robots/shared/controllers/*.js',
  { eager: true, import: 'default', query: '?raw' },
);

const builtinRobotControllersRaw = import.meta.glob<string>(
  '../../../../assets/robots/*/local/controller.js',
  { eager: true, import: 'default', query: '?raw' },
);

let cachedSharedModules: Readonly<Record<string, string>> | null = null;
let cachedBuiltinActions: ReadonlyMap<string, readonly RobotControllerActionSpec[]> | null = null;

/** Returns the built-in `shared/controllers/*.js` module table keyed by `shared/controllers/<name>.js`. */
export function getSharedControllerModules(): Readonly<Record<string, string>> {
  if (cachedSharedModules) return cachedSharedModules;
  const out: Record<string, string> = {};
  for (const [rawPath, source] of Object.entries(builtinSharedModulesRaw)) {
    const fileName = rawPath.split('/').at(-1);
    if (fileName) out[`shared/controllers/${fileName}`] = source;
  }
  cachedSharedModules = Object.freeze(out);
  return cachedSharedModules;
}

/** Returns inspected action metadata for built-in robots (single source of truth from `local/controller.js`). */
export function getBuiltinRobotControllerActions(profileId: string): readonly RobotControllerActionSpec[] {
  if (!cachedBuiltinActions) {
    const map = new Map<string, readonly RobotControllerActionSpec[]>();
    const shared = getSharedControllerModules();
    for (const [rawPath, source] of Object.entries(builtinRobotControllersRaw)) {
      const segments = rawPath.split('/');
      const id = segments.at(-3);
      if (!id) continue;
      try {
        map.set(id, inspectDirectControllerActions(source, shared));
      } catch {
        map.set(id, Object.freeze([]));
      }
    }
    cachedBuiltinActions = map;
  }
  return cachedBuiltinActions.get(profileId) ?? Object.freeze([]);
}

/** Deep-freezes plain JSON objects exposed to sandboxed controller scripts. */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (!Object.isFrozen(value)) Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) {
    if (child !== null && typeof child === 'object' && !Object.isFrozen(child)) {
      deepFreeze(child);
    }
  }
  return value;
}

function stripCommentsAndStringsForSecurityScan(source: string): string {
  // Replace comments and string literals with whitespace while preserving line structure
  return source.replace(
    /\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g,
    (match) => (match.startsWith("'") || match.startsWith('"') || match.startsWith('`') ? '""' : ' '),
  );
}

function assertSafeControllerSource(source: string, specifier: string): void {
  if (typeof source !== 'string' || source.trim().length === 0) {
    throw new DirectControllerError(`Empty controller module: ${specifier}`);
  }
  if (source.length > MAX_CONTROLLER_SOURCE_BYTES) {
    throw new DirectControllerError(`Controller module exceeds size limit: ${specifier}`);
  }
  const codeOnly = stripCommentsAndStringsForSecurityScan(source);
  if (/\bimport\s*\(/.test(codeOnly)) {
    throw new DirectControllerError(`Dynamic import() is forbidden in controller module: ${specifier}`);
  }
  if (/\bimport\s*\.\s*meta\b/.test(codeOnly)) {
    throw new DirectControllerError(`import.meta is forbidden in controller module: ${specifier}`);
  }
  if (/\.\s*constructor\b/.test(codeOnly) || /\[\s*['"`]constructor['"`]\s*\]/.test(source)) {
    throw new DirectControllerError(`Prototype constructor access is forbidden in controller module: ${specifier}`);
  }
}

function resolveModuleSpecifier(fromSpecifier: string, rawRequest: string): string {
  const req = rawRequest.trim();
  if (!req || req.includes('\\') || req.includes('..') || req.startsWith('/') || req.includes(':')) {
    throw new DirectControllerError(`Forbidden controller import specifier '${rawRequest}' in '${fromSpecifier}'`);
  }
  if (req.startsWith('shared/controllers/')) {
    if (!/^shared\/controllers\/[\w-][\w.-]*\.js$/.test(req)) {
      throw new DirectControllerError(`Invalid shared controller import '${rawRequest}'`);
    }
    return req;
  }
  if (req.startsWith('./')) {
    const dir = fromSpecifier.includes('/') ? fromSpecifier.slice(0, fromSpecifier.lastIndexOf('/') + 1) : '';
    const resolved = `${dir}${req.slice(2)}`;
    if (!/^shared\/controllers\/[\w-][\w.-]*\.js$/.test(resolved)) {
      throw new DirectControllerError(`Unsupported relative controller import '${rawRequest}' from '${fromSpecifier}'`);
    }
    return resolved;
  }
  throw new DirectControllerError(`Unknown controller import specifier '${rawRequest}' in '${fromSpecifier}'`);
}

function transformEsmToSandboxedBody(source: string, specifier: string): string {
  assertSafeControllerSource(source, specifier);
  const exportedLocals: Array<{ local: string; exported: string }> = [];

  let body = source;

  // 1. Named imports: import { a, b as c } from 'spec';
  body = body.replace(
    /^\s*import\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"]\s*;?/gm,
    (_full, rawList: string, rawSpec: string) => {
      const target = resolveModuleSpecifier(specifier, rawSpec);
      const bindings = rawList
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
          if (asMatch) return `${asMatch[1]}: ${asMatch[2]}`;
          if (/^[A-Za-z_$][\w$]*$/.test(part)) return part;
          throw new DirectControllerError(`Invalid import binding '${part}' in '${specifier}'`);
        });
      return `const { ${bindings.join(', ')} } = __import__(${JSON.stringify(target)});`;
    },
  );

  // 2. Namespace imports: import * as ns from 'spec';
  body = body.replace(
    /^\s*import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*['"]([^'"]+)['"]\s*;?/gm,
    (_full, alias: string, rawSpec: string) => {
      const target = resolveModuleSpecifier(specifier, rawSpec);
      return `const ${alias} = __import__(${JSON.stringify(target)});`;
    },
  );

  // 3. Default imports: import def from 'spec';
  body = body.replace(
    /^\s*import\s+([A-Za-z_$][\w$]*)\s+from\s*['"]([^'"]+)['"]\s*;?/gm,
    (_full, alias: string, rawSpec: string) => {
      const target = resolveModuleSpecifier(specifier, rawSpec);
      return `const ${alias} = __import__(${JSON.stringify(target)}).default;`;
    },
  );

  // Reject any leftover unparsed import statement
  if (/^\s*import\b/m.test(stripCommentsAndStringsForSecurityScan(body))) {
    throw new DirectControllerError(`Unsupported import syntax in '${specifier}'`);
  }

  // 4. export default ...
  body = body.replace(/(^|[;\n])\s*export\s+default\s+/gm, '$1__exports__.default = ');

  // 5. export const/let/var NAME =
  body = body.replace(
    /(^|[;\n])\s*export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)\b/gm,
    (_full, prefix: string, kind: string, name: string) => {
      exportedLocals.push({ local: name, exported: name });
      return `${prefix}${kind} ${name}`;
    },
  );

  // 6. export function NAME(
  body = body.replace(
    /(^|[;\n])\s*export\s+function\s+([A-Za-z_$][\w$]*)\s*\(/gm,
    (_full, prefix: string, name: string) => {
      exportedLocals.push({ local: name, exported: name });
      return `${prefix}function ${name}(`;
    },
  );

  // 7. export { a, b as c };
  body = body.replace(/(^|[;\n])\s*export\s*\{([\s\S]*?)\}\s*;?/gm, (_full, prefix: string, rawList: string) => {
    const assigns: string[] = [];
    for (const part of rawList.split(',').map((s) => s.trim()).filter(Boolean)) {
      const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
      if (asMatch) {
        assigns.push(`__exports__[${JSON.stringify(asMatch[2])}] = ${asMatch[1]};`);
      } else if (/^[A-Za-z_$][\w$]*$/.test(part)) {
        assigns.push(`__exports__[${JSON.stringify(part)}] = ${part};`);
      } else {
        throw new DirectControllerError(`Invalid export binding '${part}' in '${specifier}'`);
      }
    }
    return prefix + assigns.join('\n');
  });

  if (exportedLocals.length > 0) {
    body +=
      '\n' +
      exportedLocals
        .map(({ local, exported }) => `__exports__[${JSON.stringify(exported)}] = ${local};`)
        .join('\n');
  }

  return body;
}

function executeSandboxedModuleGraph(
  entrySource: string,
  sharedModules: Readonly<Record<string, string>>,
  entrySpecifier: string,
): Readonly<Record<string, unknown>> {
  const sources = new Map<string, string>();
  for (const [key, val] of Object.entries(sharedModules)) {
    sources.set(key, val);
  }
  sources.set(entrySpecifier, entrySource);

  const cache = new Map<string, Readonly<Record<string, unknown>>>();
  const loading = new Set<string>();

  const loadModule = (specifier: string): Readonly<Record<string, unknown>> => {
    const cached = cache.get(specifier);
    if (cached) return cached;
    if (loading.has(specifier)) {
      throw new DirectControllerError(`Circular controller module dependency: ${specifier}`);
    }
    const src = sources.get(specifier);
    if (src === undefined) {
      throw new DirectControllerError(`Missing controller module: ${specifier}`);
    }

    loading.add(specifier);
    try {
      const transformed = transformEsmToSandboxedBody(src, specifier);
      const exportsObj: Record<string, unknown> = Object.create(null);
      // Outer wrapper shadows host globals (including `eval`, which cannot be a parameter name
      // inside a strict-mode function header); inner IIFE executes controller code in strict mode
      // with `this === undefined`.
      const runner = new Function(
        '__import__',
        '__exports__',
        ...SHADOWED_GLOBALS,
        `return (function() {\n'use strict';\n${transformed}\n}).call(undefined);`,
      );
      runner.call(undefined, loadModule, exportsObj, ...SHADOWED_VALUES);
      const frozen = Object.freeze(exportsObj);
      cache.set(specifier, frozen);
      return frozen;
    } catch (err) {
      if (err instanceof DirectControllerError) throw err;
      throw new DirectControllerError(
        `Controller module '${specifier}' failed: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    } finally {
      loading.delete(specifier);
    }
  };

  return loadModule(entrySpecifier);
}

/**
 * Compiles a direct-control ES module (`local/controller.js` or `default_body.js`) inside the
 * Option C V8 sandbox with dangerous host globals shadowed to `undefined`.
 */
export function compileDirectController(
  source: string,
  sharedModules: Readonly<Record<string, string>> = getSharedControllerModules(),
  entrySpecifier = 'local/controller.js',
): CompiledDirectController {
  const mod = executeSandboxedModuleGraph(source, sharedModules, entrySpecifier);
  if (typeof mod.create !== 'function') {
    throw new DirectControllerError(`Controller '${entrySpecifier}' must export a create(ctx) function.`);
  }
  const actions = Object.freeze(
    normalizeRobotControllerActions(mod.actions).map((spec) => deepFreeze({ ...spec })),
  );
  return Object.freeze({
    actions,
    create: mod.create as (ctx: ControllerCreateContext) => DirectControllerInstance,
  });
}

/**
 * Inspects and validates the exported `actions` array of a controller script without instantiating it.
 */
export function inspectDirectControllerActions(
  source: string,
  sharedModules: Readonly<Record<string, string>> = getSharedControllerModules(),
): RobotControllerActionSpec[] {
  return [...compileDirectController(source, sharedModules).actions];
}

/**
 * Single swappable direct-controller runtime boundary (Option C native V8 sandbox today;
 * swappable to QuickJS-WASM later without touching any controller script or core physics).
 */
export class DirectControllerRuntime {
  private compiled: CompiledDirectController | null = null;
  private instance: DirectControllerInstance | null = null;

  get actions(): readonly RobotControllerActionSpec[] {
    return this.compiled?.actions ?? Object.freeze([]);
  }

  get isLoaded(): boolean {
    return this.instance !== null;
  }

  load(
    source: string | undefined,
    sharedModules: Readonly<Record<string, string>> | undefined,
    ctx: ControllerCreateContext,
  ): readonly RobotControllerActionSpec[] {
    const resolvedShared =
      sharedModules && Object.keys(sharedModules).length > 0
        ? sharedModules
        : getSharedControllerModules();
    const fallbackSource = resolvedShared[DEFAULT_BODY_CONTROLLER_SPECIFIER];
    const effectiveSource = source && source.trim().length > 0 ? source : fallbackSource;
    if (!effectiveSource) {
      throw new DirectControllerError('Missing default_body.js fallback direct controller.');
    }
    const entrySpecifier =
      source && source.trim().length > 0 ? 'local/controller.js' : DEFAULT_BODY_CONTROLLER_SPECIFIER;

    const compiled = compileDirectController(effectiveSource, resolvedShared, entrySpecifier);
    const instance = compiled.create(ctx);
    if (!instance || typeof instance.step !== 'function') {
      throw new DirectControllerError(`Controller '${entrySpecifier}' create(ctx) must return an object with step().`);
    }
    this.compiled = compiled;
    this.instance = instance;
    return compiled.actions;
  }

  reset(init: ControllerResetInit, api: ControllerResetApi): void {
    this.instance?.reset?.(init, api);
  }

  step(state: ControllerStepState, input: ControllerStepInput, api: ControllerStepApi): void {
    this.instance?.step(state, input, api);
  }

  dispose(): void {
    this.compiled = null;
    this.instance = null;
  }
}
