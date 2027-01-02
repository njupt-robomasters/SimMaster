import {
  normalizeRobotControllerActions,
  type RobotControllerActionSpec,
} from './RobotControllerActions';

/** Pure zero-eval parser for `export const actions = [...]` in robot controller scripts. */
export function parseStaticControllerActions(
  source: string,
  specifier: string,
  onError?: (message: string) => Error,
): RobotControllerActionSpec[] {
  const startIdx = findExportedActionsInitializer(source);
  if (startIdx < 0) return [];
  const cursor = new StaticLiteralParser(source, startIdx, specifier, onError);
  const value = cursor.parseValue();
  if (!Array.isArray(value)) {
    const msg = `export const actions in '${specifier}' must be a static literal array.`;
    throw onError ? onError(msg) : new Error(msg);
  }
  return normalizeRobotControllerActions(value);
}

function findExportedActionsInitializer(source: string): number {
  let i = 0;
  let braceDepth = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipQuoted(source, i);
      continue;
    }
    if (ch === '{') { braceDepth++; i++; continue; }
    if (ch === '}') { braceDepth = Math.max(0, braceDepth - 1); i++; continue; }
    if (braceDepth === 0 && ch === 'e' && source.startsWith('export', i)) {
      const prev = i > 0 ? source[i - 1] : '';
      const next = source[i + 6] ?? '';
      if (!/[\w$]/.test(prev) && !/[\w$]/.test(next)) {
        const match = /^export\s+(?:const|let|var)\s+actions\s*=\s*/.exec(source.slice(i));
        if (match) return i + match[0].length;
      }
    }
    i++;
  }
  return -1;
}

function skipQuoted(src: string, start: number): number {
  const quote = src[start];
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue; }
    if (src[i] === quote) return i + 1;
    i++;
  }
  return src.length;
}

class StaticLiteralParser {
  private i: number;
  private depth = 0;

  constructor(
    private readonly src: string,
    start: number,
    private readonly specifier: string,
    private readonly onError?: (message: string) => Error,
  ) {
    this.i = start;
  }

  private fail(msg: string): never {
    const full = `Static actions parse error in '${this.specifier}': ${msg}`;
    throw this.onError ? this.onError(full) : new Error(full);
  }

  private skipTrivia(): void {
    const len = this.src.length;
    while (this.i < len) {
      const ch = this.src[this.i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { this.i++; continue; }
      if (ch === '/' && this.src[this.i + 1] === '/') {
        this.i += 2;
        while (this.i < len && this.src[this.i] !== '\n') this.i++;
        continue;
      }
      if (ch === '/' && this.src[this.i + 1] === '*') {
        const end = this.src.indexOf('*/', this.i + 2);
        if (end < 0) this.fail('unterminated block comment');
        this.i = end + 2;
        continue;
      }
      break;
    }
  }

  parseValue(): unknown {
    this.skipTrivia();
    if (++this.depth > 16) this.fail('nesting too deep');
    try {
      const ch = this.src[this.i];
      if (ch === '[') return this.parseArray();
      if (ch === '{') return this.parseObject();
      if (ch === "'" || ch === '"') return this.parseString();
      if (ch === '-' || (ch >= '0' && ch <= '9')) return this.parseNumber();
      if (this.src.startsWith('true', this.i) && !/[\w$]/.test(this.src[this.i + 4] ?? '')) { this.i += 4; return true; }
      if (this.src.startsWith('false', this.i) && !/[\w$]/.test(this.src[this.i + 5] ?? '')) { this.i += 5; return false; }
      if (this.src.startsWith('null', this.i) && !/[\w$]/.test(this.src[this.i + 4] ?? '')) { this.i += 4; return null; }
      if (this.src.startsWith('undefined', this.i) && !/[\w$]/.test(this.src[this.i + 9] ?? '')) { this.i += 9; return undefined; }
      this.fail('actions must contain only static JSON-like literals');
    } finally {
      this.depth--;
    }
  }

  private parseArray(): unknown[] {
    this.i++;
    const items: unknown[] = [];
    while (true) {
      this.skipTrivia();
      if (this.src[this.i] === ']') { this.i++; return items; }
      if (items.length >= 64) this.fail('too many actions');
      items.push(this.parseValue());
      this.skipTrivia();
      if (this.src[this.i] === ',') { this.i++; continue; }
      if (this.src[this.i] === ']') { this.i++; return items; }
      this.fail('expected "," or "]" in actions array');
    }
  }

  private parseObject(): Record<string, unknown> {
    this.i++;
    const obj: Record<string, unknown> = Object.create(null);
    while (true) {
      this.skipTrivia();
      if (this.src[this.i] === '}') { this.i++; return obj; }
      const ch = this.src[this.i];
      let key: string;
      if (ch === "'" || ch === '"') {
        key = this.parseString();
      } else {
        const match = /^[A-Za-z_$][\w$]*/.exec(this.src.slice(this.i));
        if (!match) this.fail('expected object property key');
        key = match[0];
        this.i += key.length;
      }
      this.skipTrivia();
      if (this.src[this.i] !== ':') this.fail(`expected ":" after key '${key}'`);
      this.i++;
      obj[key] = this.parseValue();
      this.skipTrivia();
      if (this.src[this.i] === ',') { this.i++; continue; }
      if (this.src[this.i] === '}') { this.i++; return obj; }
      this.fail('expected "," or "}" in actions object');
    }
  }

  private parseString(): string {
    const quote = this.src[this.i++];
    let out = '';
    while (this.i < this.src.length) {
      const ch = this.src[this.i++];
      if (ch === quote) return out;
      if (ch === '\\') {
        const esc = this.src[this.i++];
        if (esc === undefined) this.fail('unterminated escape');
        switch (esc) {
          case 'n': out += '\n'; break;
          case 'r': out += '\r'; break;
          case 't': out += '\t'; break;
          case '\\': out += '\\'; break;
          case "'": out += "'"; break;
          case '"': out += '"'; break;
          case 'u': {
            const hex = this.src.slice(this.i, this.i + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail('invalid \\u escape');
            out += String.fromCharCode(parseInt(hex, 16));
            this.i += 4;
            break;
          }
          case 'x': {
            const hex = this.src.slice(this.i, this.i + 2);
            if (!/^[0-9a-fA-F]{2}$/.test(hex)) this.fail('invalid \\x escape');
            out += String.fromCharCode(parseInt(hex, 16));
            this.i += 2;
            break;
          }
          default: out += esc; break;
        }
      } else {
        out += ch;
      }
    }
    this.fail('unterminated string literal');
  }

  private parseNumber(): number {
    const match = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(this.src.slice(this.i));
    if (!match) this.fail('invalid number literal');
    this.i += match[0].length;
    const n = Number(match[0]);
    if (!Number.isFinite(n)) this.fail('non-finite number');
    return n;
  }
}

export interface BuiltinRobotCatalogSummary {
  profileId: string;
  displayNameKey: string;
  chassisSummaryKey: string;
  roles: string[];
  capabilitySlots: string[];
  canStrafe: boolean;
  canJump: boolean;
  hasFold: boolean;
  hasLegs: boolean;
  controllerActions: readonly RobotControllerActionSpec[];
}

interface RawBuiltinRobotJson {
  profileId?: string;
  sortOrder?: number;
  displayNameKey: string;
  chassisSummaryKey?: string;
  roles: string[];
  capabilitySlots: string[];
  transmissions?: Record<string, unknown>;
  kinematics: {
    canStrafe: boolean;
    canJump: boolean;
    fold?: unknown;
  };
}

const rawBuiltinRobots = import.meta.glob<string>('../../../assets/robots/*/robot.json', {
  eager: true,
  import: 'default',
  query: '?raw',
});

const rawBuiltinControllers = import.meta.glob<string>(
  '../../../assets/robots/*/local/controller.js',
  { eager: true, import: 'default', query: '?raw' },
);

const actionsByProfile = new Map<string, readonly RobotControllerActionSpec[]>();
for (const [rawPath, source] of Object.entries(rawBuiltinControllers)) {
  const id = rawPath.split('/').at(-3);
  if (!id) continue;
  try {
    actionsByProfile.set(id, Object.freeze(parseStaticControllerActions(source, 'local/controller.js')));
  } catch {
    actionsByProfile.set(id, Object.freeze([]));
  }
}

export function getBuiltinControllerActionsForProfile(
  profileId: string,
): readonly RobotControllerActionSpec[] {
  return actionsByProfile.get(profileId) ?? Object.freeze([]);
}

export function listBuiltinRobotCatalogSummaries(): BuiltinRobotCatalogSummary[] {
  return Object.entries(rawBuiltinRobots)
    .map(([rawPath, body]) => {
      const folderId = rawPath.split('/').at(-2)!;
      const parsed = JSON.parse(body) as RawBuiltinRobotJson;
      const profileId = parsed.profileId || folderId;
      return {
        sortOrder: parsed.sortOrder ?? Number.MAX_SAFE_INTEGER,
        summary: {
          profileId,
          displayNameKey: parsed.displayNameKey,
          chassisSummaryKey: parsed.chassisSummaryKey ?? parsed.displayNameKey,
          roles: [...parsed.roles],
          capabilitySlots: [...parsed.capabilitySlots],
          canStrafe: Boolean(parsed.kinematics?.canStrafe),
          canJump: Boolean(parsed.kinematics?.canJump),
          hasFold: Boolean(parsed.kinematics?.fold),
          hasLegs: Object.keys(parsed.transmissions ?? {}).length > 0,
          controllerActions: getBuiltinControllerActionsForProfile(profileId),
        },
      };
    })
    .sort((a, b) => a.sortOrder - b.sortOrder || a.summary.profileId.localeCompare(b.summary.profileId, 'en'))
    .map((item) => item.summary);
}
