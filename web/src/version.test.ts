import { describe, expect, it } from 'vitest';
import {
  APP_BUILD_DATE,
  APP_BUILD_ID,
  APP_BUILD_VERSION,
  FALLBACK_PACKAGE_VERSION,
  formatBuildTimestampLocal,
  formatGitBuildVersion,
} from './version';

describe('formatGitBuildVersion', () => {
  it('returns exact Git tag when HEAD is tagged and worktree is clean', () => {
    expect(
      formatGitBuildVersion({
        exactTag: 'v0.13.0',
        shortCommit: '8f3c1a2',
        dirty: false,
        fallbackPackageVersion: '0.13.0',
      }),
    ).toBe('v0.13.0');
  });

  it('appends -dirty to exact Git tag when worktree has uncommitted changes', () => {
    expect(
      formatGitBuildVersion({
        exactTag: 'v0.13.0',
        shortCommit: '8f3c1a2',
        dirty: true,
        fallbackPackageVersion: '0.13.0',
      }),
    ).toBe('v0.13.0-dirty');
  });

  it('returns short commit hash when HEAD has no exact tag and worktree is clean', () => {
    expect(
      formatGitBuildVersion({
        exactTag: null,
        shortCommit: '8f3c1a2',
        dirty: false,
        fallbackPackageVersion: '0.13.0',
      }),
    ).toBe('8f3c1a2');
  });

  it('appends -dirty to short commit hash when HEAD has no exact tag and worktree is dirty', () => {
    expect(
      formatGitBuildVersion({
        exactTag: '',
        shortCommit: '8f3c1a2',
        dirty: true,
        fallbackPackageVersion: '0.13.0',
      }),
    ).toBe('8f3c1a2-dirty');
  });

  it('falls back to package.json version when no Git metadata is available', () => {
    expect(
      formatGitBuildVersion({
        exactTag: null,
        shortCommit: null,
        dirty: false,
        fallbackPackageVersion: '0.13.0',
      }),
    ).toBe('v0.13.0');

    expect(
      formatGitBuildVersion({
        exactTag: '',
        shortCommit: '',
        dirty: false,
        fallbackPackageVersion: 'v0.14.2',
      }),
    ).toBe('v0.14.2');

    expect(formatGitBuildVersion({})).toBe(`v${FALLBACK_PACKAGE_VERSION}`);
  });

  it('trims surrounding whitespace and newlines from Git stdout values', () => {
    expect(
      formatGitBuildVersion({
        exactTag: '  v0.13.1\n',
        dirty: true,
      }),
    ).toBe('v0.13.1-dirty');

    expect(
      formatGitBuildVersion({
        exactTag: '   \n',
        shortCommit: ' 498f4bc\r\n',
        dirty: false,
      }),
    ).toBe('498f4bc');
  });

  it('exposes a non-empty Vite-injected APP_BUILD_VERSION and per-build APP_BUILD_ID constant', () => {
    expect(APP_BUILD_VERSION.length).toBeGreaterThan(0);
    expect(APP_BUILD_VERSION).toMatch(/^(v?\d+\.\d+\.\d+[^\s]*|[0-9a-f]{6,40})(-dirty)?$/);
    expect(APP_BUILD_ID.length).toBeGreaterThan(0);
    expect(APP_BUILD_ID.startsWith(APP_BUILD_VERSION)).toBe(true);
    expect(APP_BUILD_DATE).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC[+-]\d+(?::\d{2})?$/);
  });
});

describe('formatBuildTimestampLocal', () => {
  it('converts UTC ISO-8601 build timestamps into local time with UTC offset label', () => {
    expect(formatBuildTimestampLocal('2026-12-26T17:55:12.345Z', 480)).toBe('2026-12-27 01:55 UTC+8');
    expect(formatBuildTimestampLocal('2026-12-26T17:55:12.345Z', 0)).toBe('2026-12-26 17:55 UTC+0');
    expect(formatBuildTimestampLocal('2026-12-26T17:55:12.345Z', -300)).toBe('2026-12-26 12:55 UTC-5');
    expect(formatBuildTimestampLocal('2026-12-26T17:55:12.345Z', 330)).toBe('2026-12-26 23:25 UTC+5:30');
  });

  it('returns empty string for blank inputs and preserves non-ISO fallback strings', () => {
    expect(formatBuildTimestampLocal('')).toBe('');
    expect(formatBuildTimestampLocal(null)).toBe('');
    expect(formatBuildTimestampLocal('2026-12-27 01:55')).toBe('2026-12-27 01:55');
  });
});
