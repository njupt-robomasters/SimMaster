export interface GitBuildVersionOptions {
  /** Exact annotated/lightweight tag on HEAD (`git describe --tags --exact-match`) */
  exactTag?: string | null;
  /** Short commit SHA (`git rev-parse --short HEAD`) */
  shortCommit?: string | null;
  /** Whether `git status --porcelain` reports uncommitted changes */
  dirty?: boolean;
  /** Fallback package.json version used when built outside a Git worktree */
  fallbackPackageVersion?: string | null;
}

export const FALLBACK_PACKAGE_VERSION = '0.1.0';

/**
 * Formats the software build version string from Git metadata:
 * 1. Exact Git tag on HEAD -> `<tag>` (plus `-dirty` when worktree has uncommitted changes)
 * 2. Otherwise short Git commit hash -> `<short-sha>` (plus `-dirty` when dirty)
 * 3. Outside a Git repository (static source tarball) -> `v<package.json version>`
 */
export function formatGitBuildVersion(opts: GitBuildVersionOptions): string {
  const exactTag = opts.exactTag?.trim() ?? '';
  const shortCommit = opts.shortCommit?.trim() ?? '';
  const dirtySuffix = opts.dirty ? '-dirty' : '';

  if (exactTag.length > 0) {
    return `${exactTag}${dirtySuffix}`;
  }
  if (shortCommit.length > 0) {
    return `${shortCommit}${dirtySuffix}`;
  }

  const fallback = opts.fallbackPackageVersion?.trim() || FALLBACK_PACKAGE_VERSION;
  return fallback.startsWith('v') ? fallback : `v${fallback}`;
}

declare const __SIMMASTER_GIT_SHA__: string | undefined;
export const GIT_SHA = typeof __SIMMASTER_GIT_SHA__ === 'string' ? __SIMMASTER_GIT_SHA__ : 'n/a';

declare const __SIMMASTER_BUILD_DATE__: string | undefined;
declare const __SIMMASTER_BUILD_ID__: string | undefined;

export const APP_BUILD_VERSION: string =
  typeof __SIMMASTER_BUILD_VERSION__ === 'string' && __SIMMASTER_BUILD_VERSION__.trim().length > 0
    ? __SIMMASTER_BUILD_VERSION__.trim()
    : formatGitBuildVersion({ fallbackPackageVersion: FALLBACK_PACKAGE_VERSION });

/**
 * Formats an ISO-8601 build timestamp into the user's local computer timezone
 * with an explicit UTC offset suffix, e.g. `2026-12-27 01:55 UTC+8` or `2026-12-26 23:25 UTC+5:30`.
 * Falls back to returning the trimmed input when given a non-ISO string.
 */
export function formatBuildTimestampLocal(
  raw: string | null | undefined,
  utcOffsetMinutesOverride?: number,
): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return '';

  // Only convert strings carrying an explicit ISO timestamp/timezone (e.g. `2026-12-26T17:55:00.000Z`).
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(trimmed)) {
    return trimmed;
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return trimmed;
  }

  const offsetMin =
    typeof utcOffsetMinutesOverride === 'number' && Number.isFinite(utcOffsetMinutesOverride)
      ? Math.trunc(utcOffsetMinutesOverride)
      : -parsed.getTimezoneOffset();

  const shifted = new Date(parsed.getTime() + offsetMin * 60_000);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const y = shifted.getUTCFullYear();
  const mo = pad2(shifted.getUTCMonth() + 1);
  const d = pad2(shifted.getUTCDate());
  const h = pad2(shifted.getUTCHours());
  const mi = pad2(shifted.getUTCMinutes());

  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const offH = Math.floor(absMin / 60);
  const offM = absMin % 60;
  const tzTag = offM === 0 ? `UTC${sign}${offH}` : `UTC${sign}${offH}:${pad2(offM)}`;

  return `${y}-${mo}-${d} ${h}:${mi} ${tzTag}`;
}

export const APP_BUILD_DATE_ISO: string =
  typeof __SIMMASTER_BUILD_DATE__ === 'string' && __SIMMASTER_BUILD_DATE__.trim().length > 0
    ? __SIMMASTER_BUILD_DATE__.trim()
    : '';

export const APP_BUILD_DATE: string = formatBuildTimestampLocal(APP_BUILD_DATE_ISO);

/**
 * Unique per-build fingerprint injected at build time (`<version>#<timestamp36>`),
 * changing on every fresh build even on the same dirty commit so clean-slate cache reset
 * triggers deterministically.
 */
export const APP_BUILD_ID: string =
  typeof __SIMMASTER_BUILD_ID__ === 'string' && __SIMMASTER_BUILD_ID__.trim().length > 0
    ? __SIMMASTER_BUILD_ID__.trim()
    : APP_BUILD_VERSION;

/**
 * Returns a concise human-readable browser/runtime version string for diagnostics
 * (e.g. "Chrome 134", "Edge 134", "Firefox 136", "Safari 18.2", "Electron 35").
 */
export function formatCompactBrowserVersion(ua?: string): string {
  const raw = ua ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  if (!raw) return 'Browser';
  const electron = raw.match(/Electron\/(\d+(?:\.\d+)?)/i);
  if (electron) return `Electron ${electron[1]}`;
  const edge = raw.match(/Edg(?:A|iOS)?\/(\d+(?:\.\d+)?)/i);
  if (edge) return `Edge ${edge[1]}`;
  const opr = raw.match(/OPR\/(\d+(?:\.\d+)?)/i);
  if (opr) return `Opera ${opr[1]}`;
  const chrome = raw.match(/Chrome\/(\d+(?:\.\d+)?)/i);
  if (chrome) return `Chrome ${chrome[1]}`;
  const firefox = raw.match(/Firefox\/(\d+(?:\.\d+)?)/i);
  if (firefox) return `Firefox ${firefox[1]}`;
  const safari = raw.match(/Version\/(\d+(?:\.\d+)?).*Safari/i);
  if (safari) return `Safari ${safari[1]}`;
  return 'Browser';
}
