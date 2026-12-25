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

export const FALLBACK_PACKAGE_VERSION = '0.13.0';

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

export const APP_BUILD_VERSION: string =
  typeof __SIMMASTER_BUILD_VERSION__ === 'string' && __SIMMASTER_BUILD_VERSION__.trim().length > 0
    ? __SIMMASTER_BUILD_VERSION__.trim()
    : formatGitBuildVersion({ fallbackPackageVersion: FALLBACK_PACKAGE_VERSION });
