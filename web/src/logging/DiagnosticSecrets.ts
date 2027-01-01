const REDACTED = '[REDACTED]';
const PRIVATE_JWK_FIELDS = /^(?:d|k|p|q|dp|dq|qi|oth)$/;
const RAW_JWK_PARAMETER = /(["'](?:d|k|p|q|dp|dq|qi|r|t)["']\s*:\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;
const PRIVATE_BLOCK = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/gi;
const AUTH_HEADER = /\b(?:proxy-authorization|authorization|set-cookie|cookie|sec-websocket-protocol|x-simmaster-client)[ \t]*:[ \t]*[^\r\n]*/gi;
const AUTH_TOKEN = /\b(?:auth|ticket)\.[\w-]+(?:\.[\w-]+)*|\bBearer\s+[\w.~+/-]+=*/gi;
const CLI_SECRET = /--(?:session-token|pairing-code|password|passphrase|token|private-key)(?:["']?\s*,\s*|\s*=\s*|\s+)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;]+)/gi;
const PASSPHRASE = /(?<!\w)((?:(?:room|pairing)[ _-]?)?(?:password|passwd|passphrase|pwd|配对口令|口令|密码)["']?[ \t]*[:=：][ \t]*)(?!["'])([^,;&|\r\n}]+?)(?=[ \t]+(?:[\w.-]+[ \t]*[:=：]|--|ERROR\b|WARN\b)|[,;&|\r\n}]|$)/gi;
const SECRET = /((?:password(?:[ _-]?hash)?|passwd|passphrase|pwd(?:[ _-]?hash)?|secret|token|ticket|x-simmaster-client|asset[ _-]?session|pairing[ _-]?(?:code|passphrase)|session[ _-]?(?:token|salt)|private[ _-]?key(?:b64|pem|jwk)?|identity[ _-]?code|credential|authorization|api[ _-]?key|turn[ _-]?key|cookie|ice-pwd|sdp|simmaster_render_nonce|配对口令|口令|密码|私钥|令牌)["']?\s*[:=：]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;]+)/gi;
const SDP = /(?:^|[\r\n]|\\n)(?:v=0|[a-z]=.*(?:ICE|IN IP|m=)|a=(?:candidate|ice-|fingerprint|mid:|setup:|sctp-port:))|candidate:\d+\s+\d+\s+(?:udp|tcp)/i;
const PATH_START = /(?<![\w.+/\\\])\-])(?:file:\/{2,}(?:[a-z]:[/\\]+)?|[a-z]:[/\\]+|\\\\|(?<!:)\/\/|(?:~|\.{1,2})?\/(?!\/))(?=[^\s"'<>,;|()])/gi;
const PATH_END = /[\r\n"'<>|,;]|[ \t]+(?=(?:[\w.-]+[ \t]*[:=]|--|ERROR\b|WARN\b|INFO\b|DEBUG\b|FATAL\b))/;
const SOURCE_LOCATION = /(?:^|[/\\])([\w.-]+\.(?:[cm]?js|[jt]sx?|cpp|cc|hpp|h|py|wasm|wgsl|glsl|log)(?::\d+){0,2})$/i;

// Scan between successive path roots. A single filesystem pattern can otherwise
// swallow the status or error code between two filenames on the same line.
function hidePath(segment: string, before: string): string {
  const quoted = before === '"' || before === "'";
  const stop = quoted ? segment.indexOf(before) : segment.search(PATH_END);
  const candidate = stop < 0 ? segment : segment.slice(0, stop);
  const lastSlash = Math.max(candidate.lastIndexOf('/'), candidate.lastIndexOf('\\'));
  const leaf = candidate.slice(lastSlash + 1);
  const home = /(?:^|[/\\])(?:Users|home)[/\\]$/i.test(candidate.slice(0, lastSlash + 1));
  const trailing = quoted || home ? -1 : leaf.search(/[\s)\]}]/);
  const end = trailing < 0 ? candidate.length : lastSlash + 1 + trailing;
  const location = SOURCE_LOCATION.exec(candidate.slice(0, end));
  return (location ? '[path]/' + location[1] : '[path]') + segment.slice(end);
}

function hideLocalPaths(text: string): string {
  let output = '';
  let start = -1;
  for (const match of text.matchAll(PATH_START)) {
    const next = match.index!;
    output += start < 0 ? text.slice(0, next) : hidePath(text.slice(start, next), text[start - 1]);
    start = next;
  }
  return start < 0 ? text : output + hidePath(text.slice(start), text[start - 1]);
}

/** Strip a whole PEM before splitting a process log into timestamped records. */
export function redactPrivateBlocks(text: string): string {
  return text.replace(PRIVATE_BLOCK, REDACTED);
}

/** Keep source basenames and line numbers in stacks, never local directory names. */
export function redactStringValue(text: string): string {
  const withoutKeys = /["']kty["']\s*:/.test(text)
    ? text.replace(RAW_JWK_PARAMETER, '$1"' + REDACTED + '"') : text;
  const clean = redactPrivateBlocks(withoutKeys)
    .replace(AUTH_HEADER, REDACTED)
    .replace(/SMROOM-[\w-]+|simmaster:\/\/\S+|(?:turns?|https?|wss?):\/\/[^/\s@]+@/gi, REDACTED)
    .replace(AUTH_TOKEN, REDACTED)
    .replace(CLI_SECRET, REDACTED)
    .replace(PASSPHRASE, '$1' + REDACTED)
    .replace(SECRET, (match: string, field: string, offset: number, input: string) => {
      // Keep flags such as hasPassword=true, never the corresponding password.
      const prefix = input.slice(Math.max(0, offset - 12), offset);
      if (/\b(?:has|requires|is)$/i.test(prefix) && /^(?:true|false)$/i.test(match.slice(field.length))) {
        return match;
      }
      return field + REDACTED;
    });
  return SDP.test(clean) ? REDACTED : hideLocalPaths(clean);
}

const SENSITIVE_KEY = /(password|passwd|passphrase|pwd|secret|token|private[ _-]?key|identity[ _-]?code|pem|credential|authorization|sec-websocket-protocol|x-simmaster-client|asset[ _-]?session|^auth$|口令|密码|私钥|令牌|api[ _-]?key|cookie|ticket|pairing[ _-]?(?:code|passphrase)|session[ _-]?(?:token|salt)|sdp|turn[ _-]?key|ice[ _-]?pwd|simmaster_render_nonce)/i;
const SECRET_STATE = /^(?:has|requires|is)?(?:password|token|credential|secret|ticket|privatekey)(?:required|enabled|available|present|configured|valid|expired|length|count|status|state|errorcode)?$/i;

function sensitive(key: string, value: unknown): boolean {
  if (!SENSITIVE_KEY.test(key)) return false;
  const field = key.replace(/[ _-]/g, '');
  if (SECRET_STATE.test(field) && /^(?:has|requires|is)|(?:required|enabled|available|present|configured|valid|expired|length|count|status|state|errorcode)$/i.test(field)) {
    if (typeof value === 'boolean' || typeof value === 'number') return false;
    if (typeof value === 'string' && /^(?:available|unavailable|valid|invalid|expired|missing|present|required|denied|ready|pending|failed|error)$/i.test(value)) return false;
  }
  return true;
}

function redactInner(value: unknown, ancestors: Set<object>, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactStringValue(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return String(value);
  if (depth > 8) return '[MaxDepth]';

  if (ancestors.has(value)) return '[Circular]';
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map(item => redactInner(item, ancestors, depth + 1));
    const fields = value instanceof Error ? {
      ...value, name: value.name, message: value.message, stack: value.stack, cause: value.cause,
      ...(value instanceof AggregateError && { errors: value.errors }),
    } : value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(fields)) {
      if (item === undefined) continue;
      const privateKey = 'kty' in value && PRIVATE_JWK_FIELDS.test(key);
      out[key] = privateKey || sensitive(key, item) ? REDACTED : redactInner(item, ancestors, depth + 1);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

export function redactSensitiveData<T>(value: T): T {
  return redactInner(value, new Set<object>(), 0) as T;
}
