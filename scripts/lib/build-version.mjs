import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

export function isReleaseTagString(value) {
  return typeof value === 'string' && /^v\S+/.test(value.trim());
}

function resolveGitBaseArgs(root) {
  const marker = path.join(root, '.git');
  const args = ['--no-optional-locks'];
  try {
    if (fs.statSync(marker).isFile()) {
      const dir = fs.readFileSync(marker, 'utf8').replace(/^gitdir:\s*/, '').trim();
      // WSL may see a linked worktree created by Git for Windows whose gitdir
      // points to a Windows drive path not mounted directly under the same path.
      if (dir && !fs.existsSync(path.resolve(root, dir))) {
        const parts = dir.split(/[\\/]/).slice(-4);
        if (parts.length !== 4 || parts[1] !== '.git' || parts[2] !== 'worktrees') return null;
        const sibling = path.join(path.dirname(root), ...parts);
        if (!fs.existsSync(path.join(sibling, 'HEAD'))) return null;
        args.push('--git-dir=' + sibling, '--work-tree=' + root, '-c', 'core.filemode=false');
      }
    }
  } catch {
    // Not a git checkout or .git is a parent directory; let git probe normally.
  }
  return args;
}

export function queryGitBuildInfo(repoRoot = REPO_ROOT, { ignorePaths = [] } = {}) {
  const baseArgs = resolveGitBaseArgs(repoRoot);
  if (!baseArgs) return { isDirty: false, exactVTag: null, shortSha: null, fullSha: null };

  const runGit = (...command) => {
    try {
      return execFileSync('git', [...baseArgs, ...command], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      }).trim();
    } catch {
      return null;
    }
  };

  const fullSha = runGit('rev-parse', 'HEAD');
  const shortSha = runGit('rev-parse', '--short', 'HEAD') ||
    (fullSha && /^[0-9a-f]{7,}$/i.test(fullSha) ? fullSha.slice(0, 7) : null);
  const exactVTag = runGit('describe', '--exact-match', '--tags', '--match', 'v*') || null;
  const statusArgs = ignorePaths.length > 0
    ? ['status', '--porcelain', '--', '.', ...ignorePaths.map((p) => ':!' + p)]
    : ['status', '--porcelain'];
  const porcelain = fullSha ? runGit(...statusArgs) : null;
  const isDirty = Boolean(porcelain && porcelain.length > 0);

  return { isDirty, exactVTag, shortSha, fullSha: fullSha || null };
}

export function resolveBuildVersionInfo(
  appVersion = '0.1.0',
  {
    versionOverride = null,
    env = process.env,
    gitInfo = null,
    repoRoot = REPO_ROOT,
    ignorePaths = [],
  } = {},
) {
  const cliVersion = typeof versionOverride === 'string' ? versionOverride.trim() : '';
  const envBuildVersion =
    typeof env?.SIMMASTER_BUILD_VERSION === 'string' ? env.SIMMASTER_BUILD_VERSION.trim() : '';
  const envTag = typeof env?.SIMMASTER_RELEASE_TAG === 'string' ? env.SIMMASTER_RELEASE_TAG.trim() : '';
  const ghRefType = typeof env?.GITHUB_REF_TYPE === 'string' ? env.GITHUB_REF_TYPE.trim().toLowerCase() : '';
  const ghRefName =
    ghRefType !== 'branch' && typeof env?.GITHUB_REF_NAME === 'string' ? env.GITHUB_REF_NAME.trim() : '';

  // 1. Explicit release tag override (--version / SIMMASTER_BUILD_VERSION / SIMMASTER_RELEASE_TAG / tag ref)
  const explicitTag = [cliVersion, envBuildVersion, envTag, ghRefName].find((cand) => isReleaseTagString(cand));
  if (explicitTag) {
    return {
      releaseVersion: explicitTag,
      webBuildVersion: explicitTag,
      expectedWebStampVersion: explicitTag,
      isTagBuild: true,
      isDirty: false,
      shortSha: null,
    };
  }

  const git = gitInfo || queryGitBuildInfo(repoRoot, { ignorePaths });
  const isDirty = Boolean(git.isDirty);
  const dirtySuffix = isDirty ? '-dirty' : '';
  const exactVTag = typeof git.exactVTag === 'string' && git.exactVTag.trim() ? git.exactVTag.trim() : null;
  const shortSha = typeof git.shortSha === 'string' && git.shortSha.trim() ? git.shortSha.trim() : null;

  // 2. Clean HEAD exactly matching a `v*` git tag -> clean release tag
  if (!cliVersion && !envBuildVersion && !envTag && exactVTag && isReleaseTagString(exactVTag) && !isDirty) {
    return {
      releaseVersion: exactVTag,
      webBuildVersion: exactVTag,
      expectedWebStampVersion: exactVTag,
      isTagBuild: true,
      isDirty: false,
      shortSha,
    };
  }

  const fallbackStamp = appVersion.startsWith('v') ? appVersion : `v${appVersion}`;

  // 3. Explicit non-tag override -> use verbatim without timestamp prefix
  const explicitNonTag = cliVersion || envBuildVersion || envTag;
  if (explicitNonTag) {
    const webStamp = shortSha
      ? `${exactVTag || shortSha}${dirtySuffix}`
      : (/^[0-9a-f]{6,40}(?:-dirty)?$/i.test(explicitNonTag) ? explicitNonTag : null);
    return {
      releaseVersion: explicitNonTag,
      webBuildVersion: webStamp || fallbackStamp,
      expectedWebStampVersion: webStamp,
      isTagBuild: false,
      isDirty,
      shortSha,
    };
  }

  // 4. Non-tag / dirty rolling build -> short commit hash (+ `-dirty` when worktree has changes)
  if (shortSha) {
    const webStampBase = exactVTag || shortSha;
    const webStamp = `${webStampBase}${dirtySuffix}`;
    return {
      releaseVersion: `${shortSha}${dirtySuffix}`,
      webBuildVersion: webStamp,
      expectedWebStampVersion: webStamp,
      isTagBuild: false,
      isDirty,
      shortSha,
    };
  }

  return {
    releaseVersion: `${appVersion}-local`,
    webBuildVersion: fallbackStamp,
    expectedWebStampVersion: fallbackStamp,
    isTagBuild: false,
    isDirty,
    shortSha: null,
  };
}

export function readPackageSemver(repoRoot = REPO_ROOT) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(pkg.version || ''));
    if (m) return [...m.slice(1).map(Number), 0];
  } catch {
    // Missing package.json in exported source tree.
  }
  return [0, 0, 0, 0];
}

/**
 * Windows VERSIONINFO uses four unsigned 16-bit integers.
 * Supports SemVer tags (`vX.Y.Z`) and short-SHA rolling builds (`<sha>[-dirty]`).
 */
export function numericVersionTuple(version, repoRoot = REPO_ROOT) {
  const tag = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
  const parts = tag
    ? [...tag.slice(1).map(Number), 0]
    : /^[0-9a-f]{6,40}(?:-dirty)?$/i.test(version)
      ? readPackageSemver(repoRoot)
      : [0, 0, 0, 0];
  if (parts.some((value) => !Number.isSafeInteger(value) || value < 0 || value > 65535)) {
    throw Error('Version component exceeds VERSIONINFO limit: ' + version);
  }
  return parts;
}
