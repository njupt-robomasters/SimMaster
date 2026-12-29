import { redactSensitiveData } from './DiagnosticFormatting';
import type { LogRecord } from '@/contracts';

const REDACTED = '[REDACTED]';
const UID = /(?<!\d)\d{4}-\d{4}-\d{4}(?!\d)/g;
const ROOM = /(?<![a-z0-9])\d{6}(?![a-z0-9])/gi;
const PRIVATE_IP = /\b(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)(?:\.\d{1,3}){2,3}\b|\b(?:fe[89ab][\da-f]|f[cd][\da-f]{2}):[\da-f:]+(?:%[\w.-]+)?|(?<![\da-f:])::1\b/gi;
const AUTH_HEADER = /\b(?:proxy-authorization|authorization|set-cookie|cookie)\s*:\s*[^\r\n]*/gi;
const SECRET = /((?:password|passwd|pwd|secret|token|ticket|pairing[-_]?(?:code|passphrase)|session[-_]?token|private[-_]?key(?:b64)?|identity[-_]?code|credential|authorization|api[-_]?key|turn[-_]?key|cookie|ice-pwd)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|(?:Bearer\s+)?[^\s&,;]+)/gi;
const FIELD = /((?:displayName|nickname|playerName|roomName|peerId|publicPlayerId|roomId|uid|昵称|房间名)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s&,;]+)/gi;
const FIELD_KEY = /^(?:displayName|nickname|playerName|hostName|roomName|roomCode|peerId|publicPlayerId|roomId|uid)$/i;
const SDP = /(?:^|[\r\n]|\\n)(?:v=0|[a-z]=.*(?:ICE|IN IP|m=)|a=(?:candidate|ice-|fingerprint|mid:|setup:|sctp-port:))|candidate:\d+\s+\d+\s+(?:udp|tcp)/i;

/** Aliases live only for the duration of one export, never in the persisted log or across ZIPs. */
export class DiagnosticPrivacy {
  private readonly aliases = new Map<string, string>();
  private names?: RegExp;

  private alias(value: string): string {
    if (!value || value === REDACTED) return value;
    const existing = this.aliases.get(value);
    if (existing) return existing;
    const alias = '[anon-' + (this.aliases.size + 1) + ']';
    this.aliases.set(value, alias);
    return alias;
  }

  /** Index structured labels first, including names that also occur in earlier free-text messages. */
  private collect(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    for (const [k, v] of Object.entries(value)) {
      if (FIELD_KEY.test(k) && (typeof v === 'string' || typeof v === 'number')) this.alias(String(v));
      else if (typeof v === 'object') this.collect(v);
    }
  }

  index(records: LogRecord[], labels: unknown): void {
    this.collect(labels);
    for (const { contextJson } of records) {
      if (!contextJson) continue;
      try { this.collect(JSON.parse(contextJson)); } catch { /* Plain text is cleaned separately. */ }
    }
    const values = [...this.aliases.keys()].filter(v => v.length <= 128)
      .sort((a, b) => b.length - a.length).map(v => v.replace(/[.*+?^$|{}()[\]\\]/g, '\\$&'));
    if (values.length) this.names = new RegExp('(?:' + values.join('|') + ')', 'g');
  }

  text(input: string): string {
    const clean = input
      .replace(AUTH_HEADER, REDACTED)
      .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/ig, REDACTED)
      .replace(/SMROOM-[\w-]+|simmaster:\/\/\S+|(?:turns?|https?|wss?):\/\/[^/\s@]+@/gi, REDACTED);
    // A session description may span many lines, including opaque credentials.
    if (SDP.test(clean)) return REDACTED;
    const stripped = clean.replace(SECRET, '$1' + REDACTED)
      .replace(PRIVATE_IP, '[address]')
      .replace(FIELD, (full: string, key: string) =>
        key + this.alias(full.slice(key.length).replace(/^['"]|['"]$/g, '')));
    return (this.names ? stripped.replace(this.names, v => this.alias(v)) : stripped)
      .replace(UID, v => this.alias(v)).replace(ROOM, v => this.alias(v));
  }

  value<T>(input: T): T {
    if (typeof input === 'string') return this.text(input) as T;
    if (!input || typeof input !== 'object') return input;
    if (Array.isArray(input)) return input.map(v => this.value(v)) as T;
    return Object.fromEntries(Object.entries(input).map(([k, v]) => [
      k,
      FIELD_KEY.test(k) && (typeof v === 'string' || typeof v === 'number')
        ? this.alias(String(v)) : this.value(v),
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
