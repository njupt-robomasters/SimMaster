import { redactSensitiveData } from './DiagnosticFormatting';
import type { LogRecord } from '@/contracts';

const REDACTED = '[REDACTED]';
const PLACEHOLDER = /\[(?:REDACTED|home|anon-\d+)\]/;
const UID = /(?<!\d)\d{4}-\d{4}-\d{4}(?!\d)/;
const ROOM = /(?<![a-zA-Z0-9])\d{6}(?![a-zA-Z0-9])/;
const IPV4 = /\b(?:(?:10|127)\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)(?:\.\d{1,3}){2}\b/;
const IPV6 = /\b(?:[fF][eE][89abAB][\da-fA-F]|[fF][cdCD][\da-fA-F]{2}):[\da-fA-F:]+(?:%[\w.-]+)?|(?<![\da-fA-F:])::1\b/;
const IDENTIFIER = [UID, ROOM, IPV4, IPV6].map(re => re.source).join('|');
const IDENTIFIER_PREFIX = new RegExp('^(?:' + IDENTIFIER + ')');
function identifiers(extended: string[] = [], names: string[] = []) {
  return new RegExp([PLACEHOLDER.source, ...extended, IDENTIFIER, ...names].join('|'), 'gu');
}
const AUTH_HEADER = /\b(?:proxy-authorization|authorization|set-cookie|cookie|sec-websocket-protocol|x-simmaster-client)\s*:\s*[^\r\n]*/gi;
const AUTH_TOKEN = /\b(?:auth|ticket)\.[\w-]+(?:\.[\w-]+)*|\bBearer\s+[\w.~+/-]+=*/gi;
const CLI_SECRET = /--(?:session-token|pairing-code|password|token)(?:["']?\s*,\s*|\s*=\s*|\s+)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s&,;]+)/gi;
const HOME = /(?:[a-z]:)?[\\/]+(?:Users|home)[\\/]+[^\\/\r\n"'<>|,;]+/gi;
const SECRET = /((?:password|passwd|pwd(?:[ _-]?hash)?|secret|token|ticket|x-simmaster-client|asset[ _-]?session|pairing[ _-]?(?:code|passphrase)|session[ _-]?token|private[ _-]?key(?:b64)?|identity[ _-]?code|credential|authorization|api[ _-]?key|turn[ _-]?key|cookie|ice-pwd|配对口令)["']?\s*[:=：]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s&,;]+)/gi;
const FIELD_KEY = /^(?:displayName|nickname|(?:(?:desktop)?system)?userName|playerName|hostName|roomName|roomCode|peerId|publicPlayerId|roomId|ownerUid|hostUid|uid|昵称|房间名)$/i;
// Unquoted display names can contain spaces. An ID ends at the next space.
const FIELD = /(?<!\w)((?:displayName|nickname|(?:(?:desktop)?system)?userName|playerName|hostName|roomName|昵称|房间名)["']?[ \t]*[:=：][ \t]*)("(?:\\.|[^"\\])*"|'[^']*'|[^,;&|\r\n}]+?(?=[ \t]+[\w.-]+[ \t]*[:=]|[,;&|\r\n}]|$))|(?<!\w)((?:roomCode|peerId|publicPlayerId|roomId|ownerUid|hostUid|uid)["']?[ \t]*[:=：][ \t]*)("[^"]*"|'[^']*'|[^\s&,;]+)/gi;
const SDP = /(?:^|[\r\n]|\\n)(?:v=0|[a-z]=.*(?:ICE|IN IP|m=)|a=(?:candidate|ice-|fingerprint|mid:|setup:|sctp-port:))|candidate:\d+\s+\d+\s+(?:udp|tcp)/i;

function fieldValue(field: RegExpMatchArray): string {
  const raw = (field[2] ?? field[4]).trim();
  if (raw.startsWith('"')) {
    try { return JSON.parse(raw); } catch { /* Not a JSON-quoted string. */ }
  }
  return raw.replace(/^['"]|['"]$/g, '');
}

/** Aliases live only for the duration of one export, never in the persisted log or across ZIPs. */
export class DiagnosticPrivacy {
  private readonly aliases = new Map<string, string>();
  private identifiers = identifiers();

  private alias(value: string): string {
    if (!value || PLACEHOLDER.exec(value)?.[0] === value) return value;
    const existing = this.aliases.get(value);
    if (existing) return existing;
    const alias = '[anon-' + (this.aliases.size + 1) + ']';
    this.aliases.set(value, alias);
    return alias;
  }

  /** Index structured labels first, including names that also occur in earlier free-text messages. */
  private collect(value: unknown): void {
    if (typeof value === 'string') {
      for (const field of value.matchAll(FIELD)) this.alias(fieldValue(field));
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [k, v] of Object.entries(value)) {
      if (FIELD_KEY.test(k) && (typeof v === 'string' || typeof v === 'number')) this.alias(String(v));
      else this.collect(v);
    }
  }

  index(records: LogRecord[], labels: unknown): void {
    this.collect(labels);
    for (const { message, contextJson } of records) {
      this.collect(message);
      if (!contextJson) continue;
      try { this.collect(JSON.parse(contextJson)); } catch { this.collect(contextJson); }
    }
    const extended: string[] = [], names: string[] = [];
    for (const value of [...this.aliases.keys()].sort((a, b) => b.length - a.length)) {
      if (value.length > 128) continue;
      const prefix = IDENTIFIER_PREFIX.exec(value)?.[0];
      if (prefix === value) continue;
      // Match "643210 Pilot" as a whole before a room code. A shorter name
      // such as "10" must still lose to the full address in "10.0.0.1".
      const target = prefix ? extended : names;
      const literal = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // Chinese names are commonly adjacent to other text without spaces.
      if (/\p{Script=Han}/u.test(value)) target.push(literal);
      else {
        const word = value.length === 1 ? '[\\p{Script=Latin}\\p{N}_/-]' : '[\\p{Script=Latin}\\p{N}_]';
        target.push('(?<!' + word + ')' + literal + '(?!' + word + ')');
      }
    }
    this.identifiers = identifiers(extended, names);
  }

  private plain(text: string): string {
    return text.replace(this.identifiers, v => this.alias(v));
  }

  text(input: string): string {
    const clean = input
      .replace(AUTH_HEADER, REDACTED)
      .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/ig, REDACTED)
      .replace(/SMROOM-[\w-]+|simmaster:\/\/\S+|(?:turns?|https?|wss?):\/\/[^/\s@]+@/gi, REDACTED)
      .replace(AUTH_TOKEN, REDACTED)
      .replace(CLI_SECRET, REDACTED)
      .replace(SECRET, '$1' + REDACTED)
      .replace(HOME, '[home]');
    // A session description may span many lines, including opaque credentials.
    if (SDP.test(clean)) return REDACTED;
    let output = '', cursor = 0;
    for (const field of clean.matchAll(FIELD)) {
      const key = field[1] ?? field[3];
      output += this.plain(clean.slice(cursor, field.index)) + key + this.alias(fieldValue(field));
      cursor = field.index + field[0].length;
    }
    return output + this.plain(clean.slice(cursor));
  }

  value<T>(input: T, dynamicKeys = true): T {
    if (typeof input === 'string') return this.text(input) as T;
    if (!input || typeof input !== 'object') return input;
    if (Array.isArray(input)) return input.map(v => this.value(v, dynamicKeys)) as T;
    return Object.fromEntries(Object.entries(input).map(([k, v]) => [
      // Arbitrary map keys can be addresses, IDs or labels. Distinct addresses
      // need distinct aliases so Object.fromEntries retains every route.
      !dynamicKeys || FIELD_KEY.test(k) ? k : this.text(k),
      FIELD_KEY.test(k) && (typeof v === 'string' || typeof v === 'number')
        ? this.alias(String(v)) : this.value(v, dynamicKeys),
    ])) as T;
  }

  record(record: LogRecord): LogRecord {
    let contextJson = record.contextJson;
    if (contextJson) {
      try { contextJson = JSON.stringify(this.value(redactSensitiveData(JSON.parse(contextJson)))); }
      catch { contextJson = this.text(contextJson); }
    }
    return { ...record, message: this.text(record.message), category: this.text(record.category), contextJson };
  }
}
