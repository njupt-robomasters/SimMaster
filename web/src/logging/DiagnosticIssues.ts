import type { DiagnosticEvent } from './DiagnosticNative';
import {
  contextValue, escapeMdCell, formatErrorContext, formatLogTimestamp, logBlock, truncateText,
} from './DiagnosticFormatting';

export function eventTime(event: DiagnosticEvent): string {
  return event.timestampMs === null ? 'unknown time' : formatLogTimestamp(event.timestampMs);
}

export function evidence(event: DiagnosticEvent): string {
  const path = event.source === 'frontend' ? 'events.jsonl' : 'logs/' + event.source + '.log';
  return path + ':' + event.line;
}

export function isError(event: DiagnosticEvent): boolean {
  return !!event.fatal || event.level === 'Error';
}

function errorCode(event: DiagnosticEvent): string {
  const context = contextValue(event.contextJson);
  if (context && typeof context === 'object') {
    const fields = context as Record<string, unknown>;
    for (const key of ['errorCode', 'code', 'errno', 'statusCode']) {
      const value = fields[key];
      if (typeof value === 'number' || typeof value === 'string') return String(value);
    }
  }
  return /\b(?:[A-Z]+(?:_[A-Z0-9]+)+|0x[\da-fA-F]{4,})\b/.exec(event.message)?.[0] ?? '';
}

interface ErrorGroup {
  first: DiagnosticEvent;
  last: DiagnosticEvent;
  count: number;
  code: string;
}

function groupErrors(events: DiagnosticEvent[]): ErrorGroup[] {
  const groups = new Map<string, ErrorGroup>();
  for (const event of events) {
    const code = errorCode(event);
    const message = event.message.split('\n', 1)[0].replace(/\[anon-\d+\]/g, '[anon]').trim();
    const key = JSON.stringify([event.source, event.category, event.fatal ? 'Fatal' : event.level, code || message]);
    const group = groups.get(key);
    if (group) {
      ++group.count;
      group.last = event;
    } else {
      groups.set(key, { first: event, last: event, count: 1, code });
    }
  }
  return Array.from(groups.values()).filter(g => g.count > 1).sort((a, b) => b.count - a.count);
}

function categoryCounts(events: DiagnosticEvent[]): string[] {
  const totals = new Map<string, { fatal: number; error: number; warn: number }>();
  for (const event of events) {
    if (!isError(event) && event.level !== 'Warn') continue;
    const key = event.source + ' | ' + escapeMdCell(event.category);
    const count = totals.get(key) ?? { fatal: 0, error: 0, warn: 0 };
    ++count[event.fatal ? 'fatal' : event.level === 'Error' ? 'error' : 'warn'];
    totals.set(key, count);
  }
  if (!totals.size) return [];
  const groups = [...totals].sort(([, a], [, b]) => b.fatal - a.fatal || b.error - a.error || b.warn - a.warn);
  return [
    '### Error & Warning Summary by Category', '',
    '| Source | Category | Fatal | Error | Warn |', '| --- | --- | ---: | ---: | ---: |',
    ...groups.slice(0, 12).map(([key, value]) => `| ${key} | ${value.fatal} | ${value.error} | ${value.warn} |`),
    '', ...(groups.length > 12 ? [`Showing 12 of ${groups.length} categories by severity.`, ''] : []),
  ];
}

export function eventDetail(event: DiagnosticEvent): string {
  const severity = event.fatal ? 'FATAL' : event.level.toUpperCase();
  const title = eventTime(event) + ' ' + severity + ' [' + event.category + '] ';
  const context = formatErrorContext(event.contextJson);
  return logBlock(title + event.message + (context ? '\n\n' + context : ''));
}

export function issueReport(events: DiagnosticEvent[]) {
  const errors = events.filter(isError);
  const warnings = events.filter(event => !event.fatal && event.level === 'Warn');
  const fatal = errors.filter(event => event.fatal).length;
  const first = errors[0];
  const shown = new Set<DiagnosticEvent>();
  const groups = [...groupErrors(errors).slice(0, 5), ...groupErrors(warnings).slice(0, 3)];
  const lines: string[] = ['## First Error', ''];
  if (first) {
    // Native capture windows can predate this browser session. Keep its first
    // failure visible even when another source recorded an earlier exception.
    const sources = new Set<DiagnosticEvent['source']>();
    for (const event of errors) {
      if (sources.has(event.source)) continue;
      sources.add(event.source);
      shown.add(event);
      lines.push('**' + event.source + '** · `' + evidence(event) + '`', '', eventDetail(event), '');
    }
  } else {
    lines.push('No error or fatal event in the parsed records.', '');
    if (warnings.length) {
      shown.add(warnings[0]);
      lines.push('**First warning** in `' + evidence(warnings[0]) + '`', '', eventDetail(warnings[0]), '');
    }
  }

  lines.push('## Frequent Errors & Warnings', '');
  if (groups.length) {
    lines.push(
      '| Count | Level | Source | Category | Code or message | First seen | Last seen |',
      '| ---: | --- | --- | --- | --- | --- | --- |',
    );
    for (const { first: event, last, count, code } of groups) {
      const level = event.fatal ? 'Fatal' : event.level;
      const label = escapeMdCell(truncateText(code || event.message.split('\n', 1)[0], 120));
      lines.push(`| ${count} | ${level} | ${event.source} | ${escapeMdCell(event.category)} | ${label} | ${eventTime(event)} | ${eventTime(last)} |`);
    }
    lines.push('', 'Groups use source, severity, category and error code, or the first message line without a code.', '');
    for (const { first: event, count } of groups) {
      if (shown.has(event)) continue;
      lines.push(`### ${count} occurrences · ${evidence(event)}`, '', eventDetail(event), '');
    }
  } else {
    lines.push('No repeated failures in the parsed records.', '');
  }
  lines.push(...categoryCounts(events));
  return {
    first, lines,
    counts: `**${fatal} Fatal**, **${errors.length - fatal} Error**, **${warnings.length} Warn**`,
  };
}
