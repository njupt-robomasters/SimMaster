import crypto from 'node:crypto';
import { writePackageZip } from './package-zip.mjs';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const exists = fsSync.existsSync;
const ZIP_LOCAL_FILE_HEADER_MAGIC = [0x50, 0x4b, 0x03, 0x04]; // PK\x03\x04
const LOCK_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

function warnYellow(message) {
  console.warn(`\x1b[33m${message}\x1b[0m`);
}

function isLockError(err) {
  return Boolean(err && typeof err === 'object' && LOCK_ERROR_CODES.has(err.code));
}

// The same stem identifies a ZIP, its unpacked directory and its Actions artifact.
export function archiveStem(component, version, rid) {
  if (typeof version !== 'string' || !/^\w[\w.+-]*$/.test(version)) throw Error('Invalid package version');
  if (component === 'Web' && !rid) return 'SimMaster-Web-' + version;
  if (!['Desktop', 'Engine', 'QEMU-Source'].includes(component) ||
      !['windows-x64', 'linux-x64', 'macos-arm64'].includes(rid)) {
    throw Error('Invalid package component or platform');
  }
  return 'SimMaster-' + component + '-' + version + '-' + rid;
}

export function formatLocalBuildTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

export function isReleaseTagString(value) {
  return typeof value === 'string' && /^v\S+/.test(value.trim());
}

function queryGitReleaseInfo(repoRoot = REPO_ROOT) {
  const statusRes = spawnSync('git', ['status', '--porcelain'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const isDirty = statusRes.status === 0 && statusRes.stdout.trim().length > 0;

  const tagRes = spawnSync('git', ['describe', '--exact-match', '--tags', '--match', 'v*'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const exactVTag = tagRes.status === 0 && tagRes.stdout.trim() ? tagRes.stdout.trim() : null;

  const shaRes = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const shortSha = shaRes.status === 0 && shaRes.stdout.trim() ? shaRes.stdout.trim() : null;

  return { isDirty, exactVTag, shortSha };
}

export function resolveReleaseVersionInfo(
  appVersion,
  { versionOverride = null, env = process.env, now = new Date(), gitInfo = null, repoRoot = REPO_ROOT } = {},
) {
  const cliVersion = typeof versionOverride === 'string' ? versionOverride.trim() : '';
  const envTag = typeof env?.SIMMASTER_RELEASE_TAG === 'string' ? env.SIMMASTER_RELEASE_TAG.trim() : '';
  const ghRefType = typeof env?.GITHUB_REF_TYPE === 'string' ? env.GITHUB_REF_TYPE.trim().toLowerCase() : '';
  const ghRefName =
    ghRefType !== 'branch' && typeof env?.GITHUB_REF_NAME === 'string' ? env.GITHUB_REF_NAME.trim() : '';

  // 1. Explicit release tag override (--version / SIMMASTER_RELEASE_TAG / GITHUB_REF_NAME starting with `v`)
  const explicitTag = [cliVersion, envTag, ghRefName].find((cand) => isReleaseTagString(cand));
  if (explicitTag) {
    return {
      releaseVersion: explicitTag,
      expectedWebStampVersion: explicitTag,
      isTagBuild: true,
      isDirty: false,
      shortSha: null,
    };
  }

  const git = gitInfo || queryGitReleaseInfo(repoRoot);
  const isDirty = Boolean(git.isDirty);
  const dirtySuffix = isDirty ? '-dirty' : '';
  const exactVTag = typeof git.exactVTag === 'string' && git.exactVTag.trim() ? git.exactVTag.trim() : null;
  const shortSha = typeof git.shortSha === 'string' && git.shortSha.trim() ? git.shortSha.trim() : null;

  // 2. Clean HEAD exactly matching a `v*` git tag -> clean release tag without timestamp
  if (!cliVersion && !envTag && exactVTag && isReleaseTagString(exactVTag) && !isDirty) {
    return {
      releaseVersion: exactVTag,
      expectedWebStampVersion: exactVTag,
      isTagBuild: true,
      isDirty: false,
      shortSha,
    };
  }

  // 3. Non-tag rolling dev/temp build -> prefix local compile timestamp YYYYMMDD-HHmm before short hash
  const timestamp = formatLocalBuildTimestamp(now);
  const explicitNonTag = cliVersion || envTag;
  if (explicitNonTag) {
    const releaseVersion = /^\d{8}-\d{4}-/.test(explicitNonTag)
      ? explicitNonTag
      : `${timestamp}-${explicitNonTag}`;
    return {
      releaseVersion,
      expectedWebStampVersion: shortSha ? `${shortSha}${dirtySuffix}` : null,
      isTagBuild: false,
      isDirty,
      shortSha,
    };
  }

  if (shortSha) {
    const webStampBase = exactVTag || shortSha;
    return {
      releaseVersion: `${timestamp}-${shortSha}${dirtySuffix}`,
      expectedWebStampVersion: `${webStampBase}${dirtySuffix}`,
      isTagBuild: false,
      isDirty,
      shortSha,
    };
  }

  const fallbackStamp = appVersion.startsWith('v') ? appVersion : `v${appVersion}`;
  return {
    releaseVersion: `${timestamp}-${appVersion}-local`,
    expectedWebStampVersion: fallbackStamp,
    isTagBuild: false,
    isDirty,
    shortSha: null,
  };
}

export function resolveReleaseVersion(appVersion, options = {}) {
  return resolveReleaseVersionInfo(appVersion, options).releaseVersion;
}

export function resolveEffectiveAppVersion(appVersion, versionInfo) {
  if (versionInfo?.isTagBuild && typeof versionInfo.releaseVersion === 'string') {
    const stripped = versionInfo.releaseVersion.trim().replace(/^v/i, '');
    if (stripped) return stripped;
  }
  return appVersion;
}

async function assertTrueZipMagic(zipPath) {
  const fh = await fs.open(zipPath, 'r');
  try {
    const header = Buffer.alloc(4);
    const { bytesRead } = await fh.read(header, 0, 4, 0);
    const matches =
      bytesRead === 4 &&
      header[0] === ZIP_LOCAL_FILE_HEADER_MAGIC[0] &&
      header[1] === ZIP_LOCAL_FILE_HEADER_MAGIC[1] &&
      header[2] === ZIP_LOCAL_FILE_HEADER_MAGIC[2] &&
      header[3] === ZIP_LOCAL_FILE_HEADER_MAGIC[3];
    if (!matches) {
      const gotHex = Array.from(header.subarray(0, bytesRead))
        .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
        .join(' ');
      throw new Error(
        `ZIP magic check failed for ${zipPath}: expected PK\\x03\\x04 (50 4B 03 04), got [${gotHex || 'empty'}]`,
      );
    }
  } finally {
    await fh.close();
  }
}

export async function createZipArchive(srcDir, destZip, { posixExec = false } = {}) {
  await fs.mkdir(path.dirname(destZip), { recursive: true });
  const tmpZip = path.join(path.dirname(destZip), `.${path.basename(destZip)}.tmp-${crypto.randomUUID()}`);

  try {
    await writePackageZip(srcDir, tmpZip, posixExec);
    // Hard post-check gate: verify PK\x03\x04 local file header before publishing
    await assertTrueZipMagic(tmpZip);

    await fs.rename(tmpZip, destZip);

    // Re-verify published destination archive magic header
    await assertTrueZipMagic(destZip);
  } finally {
    await fs.rm(tmpZip, { force: true }).catch(() => {});
  }
}

export async function publishUnpackedArtifact(stageDir, unpackedRoot, baseName, label = 'unpacked artifact') {
  await fs.mkdir(unpackedRoot, { recursive: true });
  const maxAttempts = 99;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const dirName = attempt === 1 ? baseName : `${baseName}-${attempt}`;
    const targetDir = path.join(unpackedRoot, dirName);

    if (exists(targetDir)) {
      // Preserve historical or active unpacked directories; resolve same-minute collisions with -2/-3 suffix.
      continue;
    }

    const tmpSyncDir = path.join(unpackedRoot, `.sync-tmp-${dirName}-${Date.now()}`);
    try {
      try {
        await fs.rename(stageDir, targetDir);
      } catch (err) {
        if (err && err.code === 'EXDEV') {
          await fs.cp(stageDir, tmpSyncDir, { recursive: true, verbatimSymlinks: true });
          await fs.rename(tmpSyncDir, targetDir);
          await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
        } else {
          throw err;
        }
      }
    } catch (err) {
      await fs.rm(tmpSyncDir, { recursive: true, force: true }).catch(() => {});
      if (isLockError(err) || (err && err.code === 'EEXIST')) {
        warnYellow(
          `[release-archive] WARNING: ${targetDir} is currently unavailable (${err.code}); falling back to next suffix.`,
        );
        continue;
      }
      throw err;
    }

    const now = new Date();
    await fs.utimes(targetDir, now, now).catch(() => {});

    console.log(`[release-archive] Published ${label} -> ${targetDir}`);
    return { targetDir, suffixIndex: attempt };
  }

  throw new Error(
    `Failed to publish ${label} under ${unpackedRoot}: all ${maxAttempts} suffixes for ${baseName} were occupied.`,
  );
}

export async function pruneOldDistArchives(distDir, matchRegex, keepFileName) {
  if (!exists(distDir)) return;
  const entries = await fs.readdir(distDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name === keepFileName) continue;
    if (matchRegex.test(entry.name)) {
      const oldPath = path.join(distDir, entry.name);
      try {
        await fs.rm(oldPath, { force: true });
        console.log(`[release-archive] Removed older archive -> ${oldPath}`);
      } catch (err) {
        if (isLockError(err)) {
          warnYellow(`[release-archive] WARNING: Could not remove older archive ${oldPath} (${err.code}); skipped.`);
        } else {
          throw err;
        }
      }
    }
  }
}

async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fsSync.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export async function writeSha256Sums(distDir) {
  await fs.mkdir(distDir, { recursive: true });
  const entries = await fs.readdir(distDir, { withFileTypes: true });
  const zipFiles = entries
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.zip'))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  const lines = [];
  for (const name of zipFiles) {
    const full = path.join(distDir, name);
    await assertTrueZipMagic(full);
    const digest = await sha256File(full);
    lines.push(`${digest}  ${name}`);
  }

  const outPath = path.join(distDir, 'SHA256SUMS.txt');
  const tmpPath = path.join(distDir, `.SHA256SUMS.txt.tmp-${Date.now()}`);
  await fs.writeFile(tmpPath, lines.length > 0 ? `${lines.join('\n')}\n` : '', 'utf8');
  await fs.rename(tmpPath, outPath);
  return lines;
}
