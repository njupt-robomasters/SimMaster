import type { EngineLogsBundleResp, LogLevel } from '@/contracts';
import type { DiagnosticPrivacy } from './DiagnosticPrivacy';
import { redactPrivateBlocks } from './DiagnosticSecrets';

const SOURCES = ['engine', 'render', 'mcu', 'desktop'] as const;
type NativeSource = typeof SOURCES[number];
export type EngineCollectionFailure = 'disconnected' | 'paired' | 'timeout' | 'failed';

export interface DiagnosticEvent {
  source: 'frontend' | NativeSource;
  /** Line in events.jsonl or the corresponding sanitized native file. */
  line: number;
  timestampMs: number | null;
  level: LogLevel;
  fatal?: boolean;
  category: string;
  message: string;
  contextJson?: string;
}

interface NativeEntry {
  source: NativeSource;
  text: string;
  events: DiagnosticEvent[];
  redacted: number;
  graphics?: NativeCapture['graphics'];
}

export interface NativeCapture {
  status: EngineCollectionFailure | 'unavailable' | 'empty' | 'available' | 'partial';
  generatedAtIso: string | null;
  desktopReadErrors: number;
  engineWriteErrors: number;
  graphics?: { gpu: string; driver: string };
  sources: Array<{
    source: NativeSource;
    state: 'available' | 'empty' | 'unparsed' | 'redacted';
    entries: number;
    redacted: number;
    truncated: boolean;
  }>;
}

// SimMaster.Engine and Electron both emit local wall time, level and category.
// A stack or SDP block belongs to its header until the next complete header.
const HEADER = /^(\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?)[ \t]+(INFO|DEBUG|WARN(?:ING)?|ERROR|FATAL)[ \t]+(\[FATAL\][ \t]+)?\[([^\]\r\n]+)\][ \t]*/gm;
const LEVEL: Record<string, LogLevel> = {
  INFO: 'Info', DEBUG: 'Debug', WARN: 'Warn', WARNING: 'Warn', ERROR: 'Error', FATAL: 'Error',
};
const CHILD_HEADER = new RegExp(HEADER.source);
const GRAPHICS = 'SIMMASTER_GRAPHICS ';

/** The renderer emits this one JSON line after it has selected a real device. */
function graphicsReport(text: string, privacy: DiagnosticPrivacy): NativeCapture['graphics'] {
  if (!text.startsWith(GRAPHICS)) return;
  try {
    const report = JSON.parse(text.slice(GRAPHICS.length));
    if (typeof report?.gpu === 'string' && typeof report.driver === 'string') {
      return {
        gpu: privacy.text(report.gpu),
        driver: /^\d+(?:\.\d+)*$/.test(report.driver) ? report.driver : privacy.text(report.driver),
      };
    }
  } catch { /* intentionally ignored: a partial process line remains available as sanitized text */ }
}

function nativeFile(source: NativeSource, raw: string, privacy: DiagnosticPrivacy): NativeEntry {
  const input = redactPrivateBlocks(raw);
  const events: DiagnosticEvent[] = [];
  const parts: string[] = [];
  let line = 1;
  let redacted = 0;
  let graphics: NativeCapture['graphics'];

  function append(text: string) {
    parts.push(text);
    for (let i = 0; i < text.length; ++i) if (text.charCodeAt(i) === 10) ++line;
  }

  function add(header: RegExpMatchArray | null, until: number) {
    const start = header ? header.index! + header[0].length : 0;
    const rawBody = input.slice(start, until);
    const newline = rawBody.endsWith('\r\n') ? '\r\n' : rawBody.endsWith('\n') ? '\n' : '';
    const body = rawBody.slice(0, rawBody.length - newline.length);
    // A forwarded child line can have an outer INFO envelope. Use the child's
    // explicit severity and timestamp, never a keyword in an arbitrary message.
    const forwarded = source === 'render' && header?.[4] === 'RENDER' ? CHILD_HEADER.exec(body) : null;
    const child = forwarded?.[4] === 'RENDER' ? forwarded : null;
    const content = child ? body.slice(child[0].length) : body;
    const report = source === 'render' ? graphicsReport(content, privacy) : undefined;
    if (report) graphics = report;
    const message = report ? GRAPHICS + JSON.stringify(report) : privacy.text(content);
    if (message === '[REDACTED]') ++redacted;
    if (!header) {
      append(message + newline);
      return;
    }
    const eventHeader = child ?? header;
    const [, time, level, fatal, category] = eventHeader;
    const timestampMs = Date.parse(time.replace(' ', 'T'));
    const tag = privacy.category(category);
    events.push({
      source, line, timestampMs: Number.isFinite(timestampMs) ? timestampMs : null,
      level: LEVEL[level], fatal: level === 'FATAL' || !!fatal || (level === 'ERROR' && message.startsWith('[FATAL] ')),
      category: tag, message,
    });
    const prefix = (child ? header[0] : '') + eventHeader[0].slice(0, eventHeader[0].lastIndexOf('['));
    append(prefix + '[' + tag + '] ' + message + newline);
  }

  let previous: RegExpMatchArray | null = null;
  for (const header of input.matchAll(HEADER)) {
    if (previous || header.index) add(previous, header.index!);
    previous = header;
  }
  add(previous, input.length);
  return { source, text: parts.join(''), events, redacted, graphics };
}

function count(value?: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function captureNativeLogs(
  engine: EngineLogsBundleResp | null | undefined,
  failure: EngineCollectionFailure | undefined,
  privacy: DiagnosticPrivacy,
) {
  const capture: NativeCapture = {
    status: failure ?? 'unavailable',
    generatedAtIso: null,
    desktopReadErrors: count(engine?.capture?.desktopReadErrors),
    engineWriteErrors: count(engine?.capture?.engineWriteErrors),
    sources: [],
  };
  const files: Array<[string, string]> = [];
  const events: DiagnosticEvent[] = [];
  if (engine) {
    const generated = Date.parse(engine.generatedAtIso);
    if (Number.isFinite(generated)) capture.generatedAtIso = new Date(generated).toISOString();
    for (const source of SOURCES) {
      const raw = engine[`${source}LogText`];
      if (source === 'desktop' && !raw) continue;
      const file = nativeFile(source, typeof raw === 'string' ? raw : '', privacy);
      if (file.graphics) capture.graphics = file.graphics;
      files.push([`logs/${source}.log`, file.text]);
      for (const event of file.events) events.push(event);
      capture.sources.push({
        source,
        state: !file.text.trim() ? 'empty'
          : file.redacted && file.redacted >= file.events.length ? 'redacted'
          : file.events.length ? 'available' : 'unparsed',
        entries: file.events.length, redacted: file.redacted,
        truncated: engine.capture?.truncated?.includes(source) ?? false,
      });
    }
    const partial = capture.desktopReadErrors || capture.engineWriteErrors ||
      capture.sources.some(s => s.truncated || s.redacted);
    capture.status = partial ? 'partial' : capture.sources.some(s => s.state !== 'empty') ? 'available' : 'empty';
  }
  return { files, events, capture };
}
