import type { I18nContextValue } from '@/i18n';

export const DEFAULT_DESKTOP_RELEASES_URL =
  'https://github.com/njupt-robomasters/SimMaster/releases';
export const DESKTOP_LAUNCH_URI = 'simmaster://launch';

export type VersionComparisonResult = 'match' | 'local-outdated' | 'remote-outdated';

export type DesktopHandoffStatus =
  | 'idle'
  | 'engine-status'
  | 'requesting'
  | 'parked-in-desktop'
  | 'not-installed-fallback';

export interface DesktopHandoffState {
  status: DesktopHandoffStatus;
  launchUrl: string | null;
  startedAtMs: number | null;
  parkedAtMs: number | null;
  reason: string | null;
}

export type DesktopHandoffEvent =
  | { type: 'engine-status' }
  | { type: 'request'; nowMs?: number }
  | { type: 'parked'; nowMs?: number }
  | { type: 'not-installed'; reason?: string }
  | { type: 'reset' };

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  extra: number;
  prerelease: Array<number | string>;
}

function parseSemverString(raw: string): ParsedSemver | null {
  let s = raw.trim();
  if (!s) return null;
  if (s[0] === 'v' || s[0] === 'V') {
    s = s.slice(1);
  }
  const plusIdx = s.indexOf('+');
  if (plusIdx !== -1) {
    s = s.slice(0, plusIdx);
  }
  let prerelease: Array<number | string> = [];
  const dashIdx = s.indexOf('-');
  if (dashIdx !== -1) {
    const preRaw = s.slice(dashIdx + 1).trim();
    s = s.slice(0, dashIdx);
    if (preRaw.length > 0) {
      prerelease = preRaw.split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p));
    }
  }
  const parts = s.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    nums.push(Number(part));
  }
  while (nums.length < 3) {
    nums.push(0);
  }
  return {
    major: nums[0],
    minor: nums[1],
    patch: nums[2],
    extra: nums[3] ?? 0,
    prerelease,
  };
}

function formatNormalizedVersionTag(raw: string): string {
  const cleaned = String(raw || '').trim().replace(/^v/i, '');
  return cleaned ? `v${cleaned}` : 'v0.0.0';
}

/**
 * Compares two SemVer / protocol version strings cleanly (ignoring `+build` metadata,
 * handling `v` prefix and `-prerelease` precedence).
 */
export function compareProtocolOrAppVersion(
  localVersion: string,
  remoteVersion: string,
): VersionComparisonResult {
  const a = parseSemverString(String(localVersion ?? ''));
  const b = parseSemverString(String(remoteVersion ?? ''));

  if (!a || !b) {
    const sa = String(localVersion ?? '').trim().replace(/^v/i, '');
    const sb = String(remoteVersion ?? '').trim().replace(/^v/i, '');
    if (sa === sb) return 'match';
    return sa < sb ? 'local-outdated' : 'remote-outdated';
  }

  const coreDiff =
    a.major - b.major ||
    a.minor - b.minor ||
    a.patch - b.patch ||
    a.extra - b.extra;
  if (coreDiff !== 0) {
    return coreDiff < 0 ? 'local-outdated' : 'remote-outdated';
  }

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 'match';
  if (aPre.length > 0 && bPre.length === 0) return 'local-outdated';
  if (aPre.length === 0 && bPre.length > 0) return 'remote-outdated';

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return 'local-outdated';
    if (i >= bPre.length) return 'remote-outdated';
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aNum = typeof ai === 'number';
    const bNum = typeof bi === 'number';
    if (aNum && bNum) return (ai as number) < (bi as number) ? 'local-outdated' : 'remote-outdated';
    if (aNum && !bNum) return 'local-outdated';
    if (!aNum && bNum) return 'remote-outdated';
    return String(ai) < String(bi) ? 'local-outdated' : 'remote-outdated';
  }
  return 'match';
}

/**
 * Formats an objective Chinese version mismatch message for client/engine or multiplayer comparisons.
 */
export function formatVersionMismatchMessageZh(
  localVersion: string,
  remoteVersion: string,
  labels?: { localLabel?: string; remoteLabel?: string },
): string {
  const localTag = formatNormalizedVersionTag(localVersion);
  const remoteTag = formatNormalizedVersionTag(remoteVersion);
  const localLabel = labels?.localLabel ?? '当前客户端';
  const remoteLabel = labels?.remoteLabel ?? '目标端';
  const cmp = compareProtocolOrAppVersion(localVersion, remoteVersion);

  if (cmp === 'match') {
    return `${localLabel}与${remoteLabel}版本一致（${localTag}）。`;
  }
  if (cmp === 'local-outdated') {
    return `${localLabel}版本（${localTag}）低于${remoteLabel}版本（${remoteTag}），请更新至 ${remoteTag} 后再继续。`;
  }
  return `${localLabel}版本（${localTag}）高于${remoteLabel}版本（${remoteTag}），请将${remoteLabel}更新至 ${localTag}。`;
}

export function formatDesktopOutdatedNotice(
  desktopVersion: string,
  latestVersion: string,
  t: I18nContextValue['t'],
): string {
  const desktopTag = formatNormalizedVersionTag(desktopVersion);
  return compareProtocolOrAppVersion(desktopVersion, latestVersion) === 'local-outdated'
    ? t('web.desktopUpdate.outdated', desktopTag, formatNormalizedVersionTag(latestVersion))
    : t('web.desktopUpdate.current', desktopTag);
}

export function createInitialDesktopHandoffState(): DesktopHandoffState {
  return {
    status: 'idle',
    launchUrl: null,
    startedAtMs: null,
    parkedAtMs: null,
    reason: null,
  };
}

export function beginDesktopHandoff(
  _state: DesktopHandoffState,
  nowMs: number = Date.now(),
): DesktopHandoffState {
  return {
    status: 'requesting',
    launchUrl: DESKTOP_LAUNCH_URI,
    startedAtMs: nowMs,
    parkedAtMs: null,
    reason: null,
  };
}

export function markDesktopHandoffParked(
  state: DesktopHandoffState,
  nowMs: number = Date.now(),
): DesktopHandoffState {
  if (state.status !== 'requesting') {
    return state;
  }
  return {
    ...state,
    status: 'parked-in-desktop',
    parkedAtMs: nowMs,
    reason: null,
  };
}

export function markDesktopHandoffNotInstalled(
  state: DesktopHandoffState,
  reason: string = 'desktop-not-detected',
): DesktopHandoffState {
  if (state.status !== 'requesting') {
    return state;
  }
  return {
    ...state,
    status: 'not-installed-fallback',
    parkedAtMs: null,
    reason,
  };
}

export function cancelOrResumeWebHandoff(_state: DesktopHandoffState): DesktopHandoffState {
  return createInitialDesktopHandoffState();
}

export function transitionDesktopHandoffState(
  state: DesktopHandoffState,
  event: DesktopHandoffEvent,
): DesktopHandoffState {
  switch (event.type) {
    case 'engine-status':
      return state.status === 'idle' ? { ...state, status: 'engine-status' } : state;
    case 'request':
      return beginDesktopHandoff(state, event.nowMs);
    case 'parked':
      return markDesktopHandoffParked(state, event.nowMs);
    case 'not-installed':
      return markDesktopHandoffNotInstalled(state, event.reason);
    case 'reset':
      return cancelOrResumeWebHandoff(state);
    default:
      return state;
  }
}
