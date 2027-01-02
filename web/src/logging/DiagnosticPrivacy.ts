import { redactSensitiveData, redactStringValue } from './DiagnosticSecrets';
import type { LogRecord } from '@/contracts';

const PLACEHOLDER = /\[(?:REDACTED|home|path|anon-\d+)\]/;
const UID = /(?<!\d)\d{4}-\d{4}-\d{4}(?!\d)/;
const ROOM = /(?<![a-zA-Z0-9_])\d{6}(?![a-zA-Z0-9_])/;
const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
// Match both private and public IPv4 while skipping single-slash UA/product tokens (e.g. Chrome/131.0.0.0)
// and letter-prefixed versions (e.g. v1.2.3.4). URLs like https://203.0.113.5 still match via `//`.
const IPV4 = new RegExp(`(?<![\\w.]|(?<!\\/)\\/)${OCTET}\\.${OCTET}\\.${OCTET}\\.${OCTET}(?![\\w.])`);
const IPV4_EXACT = new RegExp(`^${OCTET}\\.${OCTET}\\.${OCTET}\\.${OCTET}$`);
const VERSION_PREFIX = /(?:^|[^\w])(?:v(?:er(?:sion)?)?|build|release|driver|chrome|chromium|firefox|safari|edge|edg|electron|node|opengl|vulkan|metal|d3d|directx|mesa|webkit|gecko|trident|rv|os|windows\s+nt|android|ios|macos|linux|kernel|sdk|firmware|proto(?:col)?)["']?[\s/:=：-]+["']?$/i;
// Match loopback ::1, IPv4-mapped ::ffff:a.b.c.d, full 8-group IPv6, and compressed global/ULA/link-local IPv6
// without colliding with timestamps (12:00:00), file:line:col stacks, or short C++ symbols (a::b).
const IPV6 = new RegExp(
  '(?<![\\w:])(?:' +
    `::ffff:${OCTET}\\.${OCTET}\\.${OCTET}\\.${OCTET}` +
    '|(?:[\\da-fA-F]{1,4}:){7}[\\da-fA-F]{1,4}' +
    '|(?:[\\da-fA-F]{1,4}:){2,7}:(?:[\\da-fA-F]{1,4}(?::[\\da-fA-F]{1,4}){0,5})?' +
    '|(?:[23][\\da-fA-F]{3}|[fF][cCdDeEfF][\\da-fA-F]{2}|[1-9a-fA-F][\\da-fA-F]{3})::(?:[\\da-fA-F]{1,4}(?::[\\da-fA-F]{1,4}){0,5})?' +
    '|[\\da-fA-F]{1,4}::[\\da-fA-F]{1,4}(?::[\\da-fA-F]{1,4}){1,5}' +
    '|::[\\da-fA-F]{1,4}(?::[\\da-fA-F]{1,4}){1,6}' +
    '|::1' +
  ')(?:%[\\w.-]+)?(?![\\w:])',
);
const IDENTIFIER = [UID, ROOM, IPV4, IPV6].map(re => re.source).join('|');
const MAX_REGEX_DYNAMIC_LABELS = 256;
const IDENTIFIER_PREFIX = new RegExp('^(?:' + IDENTIFIER + ')');
function identifiers(extended: string[] = [], names: string[] = []) {
  return new RegExp([PLACEHOLDER.source, ...extended, IDENTIFIER, ...names].join('|'), 'gu');
}
const LABEL = /displayName|nickname|(?:(?:desktop)?system)?userName|playerName|hostName|roomName|昵称|房间名/;
const ID = /roomCode|roomId|publicPlayerId|(?:(?:self|remote|local|owner|host|peer|member|node|client|from|to|player|participant)(?:Uid|Id))|uid/;
const FIELD_KEY = new RegExp('^(?:' + LABEL.source + '|' + ID.source + ')$', 'i');
const ID_MAP = /(?:by(?:node|member|peer|client)?(?:id|uid|name)|^(?:nodes|peers|members|clients))$/i;
// A nickname can coincide with a property such as "state", or with a value such
// as "ready". Preserve schema fields, status enums and explicitly labelled codes.
const STATUS_KEY = /^(?:code|errorCode|statusCode|errno|state|status|phase|role|path|level|reason|generation|epoch|fromEpoch|connection|connectionPath|local|remote|localCandidateType|remoteCandidateType|candidateType|backend|backendId|backendBadge|renderBackend|activeRenderBackendId)$/i;
const SCHEMA_KEYS = new Set([
  'stack', 'message', 'name', 'cause', 'error', 'errors', 'count', 'online', 'rttMs',
  'current', 'recent', 'faults', 'link', 'peers', 'atMs', 'frameP95Ms', 'frameCount',
  'room', 'hasPassword', 'passwordRequired', 'hasSecret', 'hasToken', 'tokenExpired', 'memberCount', 'format',
  'screen', 'arenaId', 'venueId', 'selectedProfileId', 'selectedTeam', 'selectedRobotId', 'controlSource',
  'cameraMode', 'renderPreset', 'physicsError', 'matchStage', 'matchTimeRemainingSec', 'localEngineConnected',
  'isElectronShell', 'mcuPhase', 'sensorsEnabled', 'render', 'contextRevision', 'gpuName', 'fps', 'frameTimeMs',
  'gpuUtilizationPct', 'renderWorkMs', 'adapterFallback', 'rayFallback',
]);
const STATE_VALUE = /^(?:online|offline|connecting|connected|disconnected|ready|failed|running|idle|pending|error|timeout|closed|lost|unavailable|available|active|inactive|enabled|disabled|open|new|checking|complete|completed|clear|rejected|accepted|observer|controller|offerer|answerer|local|paired|host|guest|peer|srflx|prflx|relay|lan|ipv4|ipv6|local-host|steam-sdr|stun|turn|unknown|webgpu|webgl2?|three-webgpu|three-webgl2|render-shm|n\/a)$/i;
const CODE_KEY = /^(?:code|errorCode|statusCode|errno|generation|epoch|fromEpoch)$/i;
const STATUS_PREFIX = /(?:^|[^\w])(?:code|errorCode|statusCode|errno|epoch|fromEpoch|generation|status|phase|role|state|candidateType|localCandidateType|remoteCandidateType|pid|count|\w+ms)["']?\s*[:=：]\s*["']?$/i;
const CODE_VALUE = /^(?:-?\d+|0x[\da-f]+|[A-Z][A-Z0-9_-]*)$/;
// Unquoted display names can contain spaces. An ID ends at the next space.
const FIELD = new RegExp(
  String.raw`(?<!\w)((?:` + LABEL.source + String.raw`)["']?[ \t]*[:=：][ \t]*)("(?:\\.|[^"\\])*"|'[^']*'|[^,;&|\r\n}]+?(?=[ \t]+[\w.-]+[ \t]*[:=]|[,;&|\r\n}]|$))` +
  String.raw`|(?<!\w)((?:` + ID.source + String.raw`)["']?[ \t]*[:=：][ \t]*)("[^"]*"|'[^']*'|[^\s&,;|}]+?(?=[.!?)]*(?:[\s&,;|}]|$)))`, 'gi',
);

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
  private readonly reserved = new Set<string>();
  private readonly longLabels: string[] = [];
  private nextAlias = 1;
  private identifiers = identifiers();

  private alias(value: string): string {
    if (!value || PLACEHOLDER.exec(value)?.[0] === value) return value;
    const existing = this.aliases.get(value);
    if (existing) return existing;
    let alias: string;
    do { alias = '[anon-' + this.nextAlias++ + ']'; } while (this.reserved.has(alias));
    this.aliases.set(value, alias);
    return alias;
  }

  /** Index structured labels first, including names that also occur in earlier free-text messages. */
  private collect(value: unknown, labels: Set<string>): void {
    if (typeof value === 'string') {
      for (const field of value.matchAll(FIELD)) labels.add(fieldValue(field));
      for (const token of value.matchAll(/\[anon-\d+\]/g)) this.reserved.add(token[0]);
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [k, v] of Object.entries(value)) {
      if (FIELD_KEY.test(k) && (typeof v === 'string' || typeof v === 'number')) labels.add(String(v));
      else {
        if (ID_MAP.test(k) && v && typeof v === 'object' && !Array.isArray(v)) {
          for (const id of Object.keys(v)) labels.add(id);
        }
        this.collect(v, labels);
      }
    }
  }

  index(records: LogRecord[], labels: unknown): void {
    const values = new Set<string>();
    this.collect(labels, values);
    for (const { message, contextJson } of records) {
      this.collect(message, values);
      if (!contextJson) continue;
      try { this.collect(JSON.parse(contextJson), values); } catch { this.collect(contextJson, values); }
    }
    // Existing anonymized IDs may appear alongside new labels. Never merge them.
    for (const value of values) {
      if (PLACEHOLDER.exec(value)?.[0] === value) this.reserved.add(value);
    }
    for (const value of values) this.alias(value);
    const extended: string[] = [], names: string[] = [];
    for (const value of [...this.aliases.keys()].sort((a, b) => b.length - a.length)) {
      if (/^\d+$/.test(value)) continue;
      if (value.length > 128 || (extended.length + names.length >= MAX_REGEX_DYNAMIC_LABELS)) {
        this.longLabels.push(value);
        continue;
      }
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
    for (const label of this.longLabels) text = text.replaceAll(label, this.alias(label));
    return text.replace(this.identifiers, (value: string, offset: number) => {
      const prefix = text.slice(Math.max(0, offset - 48), offset);
      if (/(?:room|lobby|join)[ _-]*code["']?\s*[:=：]\s*["']?$/i.test(prefix)) return this.alias(value);
      if (IPV4_EXACT.test(value) && VERSION_PREFIX.test(prefix)) return value;
      if (STATUS_PREFIX.test(prefix) && (CODE_VALUE.test(value) || STATE_VALUE.test(value))) return value;
      if (/^\d{6}$/.test(value) && /(?:\b[A-Z]+-|\d\.)$/.test(prefix) && !/\b(?:ROOM|UID|LOBBY)-$/.test(prefix)) return value;
      if (STATUS_KEY.test(value) && /^["']?\s*[:=：]/.test(text.slice(offset + value.length))) return value;
      return this.alias(value);
    });
  }

  text(input: string, skipSecretRedaction = false): string {
    const clean = skipSecretRedaction ? input : redactStringValue(input);
    let output = '', cursor = 0;
    for (const field of clean.matchAll(FIELD)) {
      const key = field[1] ?? field[3];
      output += this.plain(clean.slice(cursor, field.index)) + key + this.alias(fieldValue(field));
      cursor = field.index + field[0].length;
    }
    return output + this.plain(clean.slice(cursor));
  }

  value<T>(input: T, dynamicKeys = true, idMap = false, skipSecretRedaction = false): T {
    if (typeof input === 'string') return this.text(input, skipSecretRedaction) as T;
    if (!input || typeof input !== 'object') return input;
    if (Array.isArray(input)) return input.map(v => this.value(v, dynamicKeys, false, skipSecretRedaction)) as T;
    return Object.fromEntries(Object.entries(input).map(([key, value]) => {
      const schema = FIELD_KEY.test(key) || STATUS_KEY.test(key) || SCHEMA_KEYS.has(key);
      const outputKey = idMap ? this.alias(key) : !dynamicKeys || schema ? key : this.text(key, skipSecretRedaction);
      if (!idMap && FIELD_KEY.test(key) && (typeof value === 'string' || typeof value === 'number')) {
        return [outputKey, this.alias(String(value))];
      }
      if (!idMap && typeof value === 'string' && STATUS_KEY.test(key) &&
          (STATE_VALUE.test(value) || (CODE_KEY.test(key) && CODE_VALUE.test(value)))) {
        return [outputKey, value];
      }
      return [outputKey, this.value(value, dynamicKeys, ID_MAP.test(key), skipSecretRedaction)];
    })) as T;
  }

  category(value: string): string {
    return /^(?:BOOT|USER|NET|ENGINE|MCU|RENDER|WebGL|WebGPU|GPU|ROOM|ASSETS|ARENA|SESSION|WindowError|UnhandledRejection|SERVER|WS|DESKTOP|USB|SENSORS|QEMU)$/i.test(value)
      ? value : this.text(value);
  }

  record(record: LogRecord): LogRecord {
    let contextJson = record.contextJson;
    if (contextJson) {
      try {
        // redactSensitiveData already runs redactStringValue on every string inside the parsed object;
        // pass skipSecretRedaction=true to avoid scanning every string a second time.
        contextJson = JSON.stringify(this.value(redactSensitiveData(JSON.parse(contextJson)), true, false, true));
      } catch {
        contextJson = this.text(contextJson);
      }
    }
    return {
      ...record, message: this.text(record.message), sessionId: this.text(record.sessionId),
      category: this.category(record.category), contextJson,
    };
  }
}
