import { escapeMdCell, truncateText } from './DiagnosticFormatting';
import { eventTime, evidence, isError } from './DiagnosticIssues';
import type { DiagnosticEvent } from './DiagnosticNative';

/** Use the existing categories at capture time, without duplicating high-rate telemetry. */
function stage(event: DiagnosticEvent): string | null {
  const category = event.category.toUpperCase();
  const message = event.message;
  if (category === 'BOOT' || (category === 'SESSION' && event.source === 'frontend')) return 'Cold start';
  if (category === 'USER') {
    if (message.startsWith('room.')) return 'Room';
    if (message.startsWith('arena.')) return 'Arena';
    if (message.startsWith('render.')) return 'Renderer';
    if (message.startsWith('mcu.hil.')) return 'HIL';
    return null;
  }
  if (category === 'ARENA' || (category === 'ASSETS' && /arena|switch/i.test(message))) return 'Arena';
  if (category === 'ASSETS' && /startup/i.test(message)) return 'Cold start';
  if (/^(?:RENDER|WEBGL|WEBGPU|GPU)$/.test(category)) {
    return /lost|fail|fallback|recover|回退/i.test(message) ? 'GPU recovery' : 'Renderer';
  }
  if (category === 'NET' || category === 'ROOM') {
    if (/epoch|follow host|promote|reclaim host|authority|handoff/i.test(message)) return 'Host epoch';
    if (/mqtt|signal|turn|stun/i.test(message)) return 'Signaling';
    if (/disconnect|clos|fail|timeout|notice|offline/i.test(message)) return 'Disconnect';
    if (/\bPC\b|ice|candidate|webrtc/i.test(message)) return 'ICE / RTC';
    return 'Room';
  }
  if (/^(?:ENGINE|WS|SESSION|SERVER)$/.test(category)) return 'Engine';
  if (category === 'DESKTOP' && /engine|launch|start|exit/i.test(message)) return 'Desktop';
  if (/^(?:MCU|HIL|QEMU)$/.test(category) && /hil|start|stop|boot|phase|fault|fail/i.test(message)) return 'HIL';
  return isError(event) ? 'Error' : null;
}

/** A burst of one kind must not crowd out a map change or an ICE transition. */
export function lifecycleTimeline(events: DiagnosticEvent[], firstError?: DiagnosticEvent): string[] {
  const byStage = new Map<string, DiagnosticEvent[]>();
  for (const event of events) {
    const key = stage(event);
    if (!key) continue;
    const group = byStage.get(key) ?? [];
    group.push(event);
    byStage.set(key, group);
  }
  const selected = new Map<DiagnosticEvent, string>();
  let total = 0;
  for (const [key, group] of byStage) {
    total += group.length;
    const pivot = firstError?.timestampMs;
    const index = pivot == null ? -1 : group.findIndex(event => (event.timestampMs ?? Infinity) >= pivot);
    const nearby = index < 0 ? [] : group.slice(Math.max(0, index - 2), index + 2);
    const window = group.length <= 12 ? group : [...group.slice(0, 2), ...nearby, ...group.slice(-6)];
    for (const event of window) selected.set(event, key);
  }

  const lines = ['## Lifecycle Timeline', ''];
  if (!total) return [...lines, 'No recorded lifecycle transitions at this log level.', ''];
  if (selected.size < total) {
    lines.push(`Showing ${selected.size} of ${total} transitions, including startup, first-error context and recent changes.`, '');
  }
  lines.push('| Local time | Stage | Event | Context | Evidence |', '| --- | --- | --- | --- | --- |');
  for (const event of events) {
    const key = selected.get(event);
    if (!key) continue;
    const severity = event.fatal ? '**FATAL** ' : isError(event) ? '**ERROR** ' : event.level === 'Warn' ? '**WARN** ' : '';
    const message = escapeMdCell(truncateText(event.message.split('\n', 1)[0], 180));
    const context = escapeMdCell(truncateText(event.contextJson ?? '', 280));
    lines.push(`| ${eventTime(event)} | ${key} | ${severity}${message} | ${context} | \`${evidence(event)}\` |`);
  }
  return [...lines, ''];
}
