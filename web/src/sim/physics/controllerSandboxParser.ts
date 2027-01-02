import {
  normalizeRobotControllerActions,
  type RobotControllerActionSpec,
} from '@/contracts/RobotControllerActions';

export const MAX_CONTROLLER_SOURCE_BYTES = 512 * 1024;

/**
 * Host & escape globals shadowed to `undefined` inside Option C sandboxed V8 execution.
 * Scripts may rely ONLY on pure standard ES math/collections + numeric API arguments,
 * keeping a single clean boundary for future QuickJS-WASM swap.
 */
export const SHADOWED_GLOBALS = [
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
  'global',
  'window',
  'Worker',
  'SharedWorker',
  'BroadcastChannel',
  'postMessage',
  'Function',
  'AsyncFunction',
  'GeneratorFunction',
  'AsyncGeneratorFunction',
  'eval',
  'Reflect',
  'Proxy',
  'Atomics',
  'SharedArrayBuffer',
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

export const SHADOWED_VALUES = SHADOWED_GLOBALS.map(() => undefined);

export class DirectControllerError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'DirectControllerError';
  }
}

export function stripCommentsAndStringsForSecurityScan(source: string): string {
  return source.replace(
    /\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g,
    (match) => (match.startsWith("'") || match.startsWith('"') || match.startsWith('`') ? '""' : ' '),
  );
}

export function assertSafeControllerSource(source: string, specifier: string): void {
  if (typeof source !== 'string' || source.trim().length === 0) {
    throw new DirectControllerError(`Empty controller module: ${specifier}`);
  }
  if (source.length > MAX_CONTROLLER_SOURCE_BYTES) {
    throw new DirectControllerError(`Controller module exceeds size limit: ${specifier}`);
  }
  const codeOnly = stripCommentsAndStringsForSecurityScan(source);
  if (/\\u/.test(codeOnly)) {
    throw new DirectControllerError(`Unicode identifier escapes are forbidden in controller module: ${specifier}`);
  }
  if (/\bwith\s*\(/.test(codeOnly)) {
    throw new DirectControllerError(`with() statement is forbidden in controller module: ${specifier}`);
  }
  if (/\bimport\s*\(/.test(codeOnly)) {
    throw new DirectControllerError(`Dynamic import() is forbidden in controller module: ${specifier}`);
  }
  if (/\bimport\s*\.\s*meta\b/.test(codeOnly)) {
    throw new DirectControllerError(`import.meta is forbidden in controller module: ${specifier}`);
  }
  if (/\b__proto__\b/.test(codeOnly) || /['"`]__proto__['"`]/.test(source)) {
    throw new DirectControllerError(`Prototype mutation (__proto__) is forbidden in controller module: ${specifier}`);
  }
  if (/\b(Reflect|Proxy)\b/.test(codeOnly)) {
    throw new DirectControllerError(`Meta-programming globals (Reflect/Proxy) are forbidden in controller module: ${specifier}`);
  }
  if (/\bconstructor\b/.test(codeOnly) || /['"`]constructor['"`]/.test(source)) {
    throw new DirectControllerError(`Prototype constructor access is forbidden in controller module: ${specifier}`);
  }
}

/**
 * Validates that `transformed` parses on its own as a strict-mode `FunctionBody` without executing it.
 * Prevents crafted `}).call(undefined); ...` syntax breakouts from escaping into the outer sloppy wrapper.
 */
export function validateStrictFunctionBody(transformed: string, specifier: string): void {
  try {
    new Function(`'use strict';\n${transformed}`);
  } catch (err) {
    throw new DirectControllerError(
      `Invalid controller syntax in '${specifier}': ${err instanceof Error ? err.message : String(err)}`,
      err,
    );
  }
}

/**
 * Zero-eval static parser for `export const actions = [...]` so main-thread ZIP validation
 * NEVER executes arbitrary user controller code.
 */
export function parseStaticExportedActions(source: string, specifier: string): RobotControllerActionSpec[] {
  const startIdx = findExportedActionsInitializer(source);
  if (startIdx < 0) return [];
  const cursor = new StaticLiteralParser(source, startIdx, specifier);
  const value = cursor.parseValue();
  if (!Array.isArray(value)) {
    throw new DirectControllerError(`export const actions in '${specifier}' must be a static literal array.`);
  }
  return normalizeRobotControllerActions(value);
}

/** Finds the character index immediately after `export (const|let|var) actions =` outside comments/strings. */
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
    if (ch === '{') {
      braceDepth++;
      i++;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      i++;
      continue;
    }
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
    if (src[i] === '\\') {
      i += 2;
      continue;
    }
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
  ) {
    this.i = start;
  }

  private fail(msg: string): never {
    throw new DirectControllerError(`Static actions parse error in '${this.specifier}': ${msg}`);
  }

  private skipTrivia(): void {
    const len = this.src.length;
    while (this.i < len) {
      const ch = this.src[this.i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        this.i++;
        continue;
      }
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
      if (this.src.startsWith('true', this.i) && !/[\w$]/.test(this.src[this.i + 4] ?? '')) {
        this.i += 4;
        return true;
      }
      if (this.src.startsWith('false', this.i) && !/[\w$]/.test(this.src[this.i + 5] ?? '')) {
        this.i += 5;
        return false;
      }
      if (this.src.startsWith('null', this.i) && !/[\w$]/.test(this.src[this.i + 4] ?? '')) {
        this.i += 4;
        return null;
      }
      if (this.src.startsWith('undefined', this.i) && !/[\w$]/.test(this.src[this.i + 9] ?? '')) {
        this.i += 9;
        return undefined;
      }
      this.fail('actions must contain only static JSON-like literals');
    } finally {
      this.depth--;
    }
  }

  private parseArray(): unknown[] {
    this.i++; // '['
    const items: unknown[] = [];
    while (true) {
      this.skipTrivia();
      if (this.src[this.i] === ']') {
        this.i++;
        return items;
      }
      if (items.length >= 64) this.fail('too many actions');
      items.push(this.parseValue());
      this.skipTrivia();
      if (this.src[this.i] === ',') {
        this.i++;
        continue;
      }
      if (this.src[this.i] === ']') {
        this.i++;
        return items;
      }
      this.fail('expected "," or "]" in actions array');
    }
  }

  private parseObject(): Record<string, unknown> {
    this.i++; // '{'
    const obj: Record<string, unknown> = Object.create(null);
    while (true) {
      this.skipTrivia();
      if (this.src[this.i] === '}') {
        this.i++;
        return obj;
      }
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
      if (this.src[this.i] === ',') {
        this.i++;
        continue;
      }
      if (this.src[this.i] === '}') {
        this.i++;
        return obj;
      }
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
