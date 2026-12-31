'use strict';

const { DEFAULT_REQUEST_TIMEOUT_MS, DEFAULT_USER_AGENT, fetchWithTimeout } = require('./update-transfer.cjs');

const DEFAULT_GITHUB_REPO = 'njupt-robomasters/SimMaster';

/**
 * Resolves the GitHub `owner/repo` slug from explicit option, `SIMMASTER_UPDATE_REPO`
 * environment variable, or `DEFAULT_GITHUB_REPO`.
 */
function resolveUpdateRepo(repoOverride) {
  const candidates = [repoOverride, process.env.SIMMASTER_UPDATE_REPO, DEFAULT_GITHUB_REPO];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '');
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) {
      return trimmed;
    }
  }
  return DEFAULT_GITHUB_REPO;
}

/**
 * Parses a SemVer string (tolerating optional leading `v`, build metadata `+...`,
 * and optional prerelease `-...`).
 */
function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;
  if (s[0] === 'v' || s[0] === 'V') {
    s = s.slice(1);
  }
  // Strip build metadata (+...) which MUST be ignored for precedence per SemVer 2.0.0
  const plusIdx = s.indexOf('+');
  if (plusIdx !== -1) {
    s = s.slice(0, plusIdx);
  }
  let prerelease = [];
  const dashIdx = s.indexOf('-');
  if (dashIdx !== -1) {
    const preRaw = s.slice(dashIdx + 1).trim();
    s = s.slice(0, dashIdx);
    if (preRaw.length > 0) {
      prerelease = preRaw.split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part));
    }
  }
  const coreParts = s.split('.');
  if (coreParts.length < 1 || coreParts.length > 4) return null;
  const nums = [];
  for (const p of coreParts) {
    if (!/^\d+$/.test(p)) return null;
    nums.push(Number(p));
  }
  while (nums.length < 3) {
    nums.push(0);
  }
  return {
    major: nums[0],
    minor: nums[1],
    patch: nums[2],
    extra: nums[3] || 0,
    prerelease,
  };
}

/**
 * Compares two SemVer strings.
 * Returns `-1` when `localVer < remoteVer` (local outdated),
 * `0` when equal, or `1` when `localVer > remoteVer` (local newer).
 */
function compareSemver(localVer, remoteVer) {
  const a = parseSemver(localVer);
  const b = parseSemver(remoteVer);
  if (!a || !b) {
    const sa = String(localVer || '').trim().replace(/^v/i, '');
    const sb = String(remoteVer || '').trim().replace(/^v/i, '');
    if (sa === sb) return 0;
    return sa < sb ? -1 : 1;
  }

  for (const field of ['major', 'minor', 'patch', 'extra']) {
    if (a[field] !== b[field]) {
      return a[field] < b[field] ? -1 : 1;
    }
  }

  // Per SemVer 2.0.0: a normal release has higher precedence than a pre-release
  const aHasPre = a.prerelease.length > 0;
  const bHasPre = b.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (aHasPre && !bHasPre) return -1;
  if (!aHasPre && bHasPre) return 1;

  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    if (i >= a.prerelease.length) return -1;
    if (i >= b.prerelease.length) return 1;
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === bi) continue;
    const aIsNum = typeof ai === 'number';
    const bIsNum = typeof bi === 'number';
    if (aIsNum && bIsNum) return ai < bi ? -1 : 1;
    // Numeric identifiers always have lower precedence than non-numeric identifiers
    if (aIsNum && !bIsNum) return -1;
    if (!aIsNum && bIsNum) return 1;
    return String(ai) < String(bi) ? -1 : 1;
  }
  return 0;
}

function resolvePlatformAssetTokens(platform = process.platform, arch = process.arch) {
  const normalizedArch = arch === 'arm64' ? 'arm64' : 'x64';
  if (platform === 'win32') {
    return [`windows-${normalizedArch}`];
  }
  if (platform === 'linux') {
    return [`linux-${normalizedArch}`];
  }
  if (platform === 'darwin') {
    return [`macos-${normalizedArch}`];
  }
  return [`${platform}-${normalizedArch}`];
}

function matchPlatformZipAsset(assets, platform = process.platform, arch = process.arch, tagName) {
  if (!Array.isArray(assets)) return null;
  const tokens = resolvePlatformAssetTokens(platform, arch);
  for (const token of tokens) {
    const suffix = `-${token}.zip`;
    const found = assets.find((asset) => {
      if (!asset || typeof asset.name !== 'string') return false;
      const stem = asset.name.slice(0, -suffix.length);
      return (
        asset.name.endsWith(suffix) &&
        (!tagName || stem === 'SimMaster-Desktop-' + tagName) &&
        /^SimMaster-Desktop-[\w][\w.+-]*$/.test(stem) &&
        typeof asset.browser_download_url === 'string' &&
        asset.browser_download_url.length > 0
      );
    });
    if (found) return found;
  }
  return null;
}

function matchSha256SumsAsset(assets) {
  if (!Array.isArray(assets)) return null;
  return (
    assets.find(
      (asset) =>
        asset &&
        typeof asset.name === 'string' &&
        asset.name.toLowerCase() === 'sha256sums.txt' &&
        typeof asset.browser_download_url === 'string' &&
        asset.browser_download_url.length > 0,
    ) || null
  );
}

/**
 * Checks GitHub Releases `/releases/latest` for a newer SimMaster portable ZIP build.
 * A missing stable release is distinct from an unreachable repository.
 */
async function checkForReleaseUpdate({
  currentVersion,
  platform = process.platform,
  arch = process.arch,
  repo,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
} = {}) {
  const resolvedRepo = resolveUpdateRepo(repo);
  const cleanCurrent = String(currentVersion || '0.0.0').trim().replace(/^v/i, '');
  if (typeof fetchImpl !== 'function') {
    return {
      status: 'offline',
      currentVersion: cleanCurrent,
      repo: resolvedRepo,
      reason: 'fetch-unavailable',
    };
  }

  const apiUrl = `https://api.github.com/repos/${resolvedRepo}/releases/latest`;
  let response;
  try {
    const get = (url) => fetchWithTimeout(fetchImpl, url, {
      headers: { 'User-Agent': DEFAULT_USER_AGENT, Accept: 'application/vnd.github+json' },
      method: 'GET',
    }, timeoutMs, async (res) => res?.ok ? { ok: true, body: await res.json() } : res);
    response = await get(apiUrl);
    if (response?.status === 404) {
      response = await get(apiUrl.replace('/latest', '?per_page=1'));
      if (response?.ok) {
        const releases = response.body;
        return {
          status: Array.isArray(releases) ? 'no-stable-release' : 'offline',
          currentVersion: cleanCurrent,
          repo: resolvedRepo,
        };
      }
    }
  } catch (err) {
    return {
      status: 'offline',
      currentVersion: cleanCurrent,
      repo: resolvedRepo,
      reason: err?.name === 'AbortError' ? 'timeout' : err instanceof SyntaxError ? 'invalid-json' : 'network-error',
      error: err ? String(err.message || err) : 'network error',
    };
  }

  if (!response || !response.ok) {
    return {
      status: [403, 429].includes(response?.status) ? 'rate-limited' : 'offline',
      currentVersion: cleanCurrent,
      repo: resolvedRepo,
      reason: `http-${response ? response.status : 'unknown'}`,
    };
  }

  const release = response.body;
  const tagName = typeof release?.tag_name === 'string' ? release.tag_name.trim() : '';
  if (release?.draft || release?.prerelease) {
    return { status: 'no-stable-release', currentVersion: cleanCurrent, repo: resolvedRepo };
  }
  if (!tagName) {
    return {
      status: 'offline',
      currentVersion: cleanCurrent,
      repo: resolvedRepo,
      reason: 'missing-tag',
    };
  }

  const latestVersion = tagName.replace(/^v/i, '');
  const releaseUrl =
    typeof release.html_url === 'string' && release.html_url.trim()
      ? release.html_url.trim()
      : `https://github.com/${resolvedRepo}/releases/tag/${encodeURIComponent(tagName)}`;
  const releaseNotes = typeof release.body === 'string' ? release.body : '';
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const matchedAsset = matchPlatformZipAsset(assets, platform, arch, tagName);
  const sha256Asset = matchSha256SumsAsset(assets);

  const outdated = compareSemver(cleanCurrent, latestVersion) < 0;
  const available = matchedAsset ? 'update-available' : 'missing-platform';
  return {
    status: outdated ? available : 'up-to-date',
    currentVersion: cleanCurrent,
    latestVersion,
    tagName,
    releaseUrl,
    releaseNotes,
    assetName: matchedAsset ? matchedAsset.name : null,
    assetUrl: matchedAsset ? matchedAsset.browser_download_url : null,
    assetSizeBytes:
      matchedAsset && typeof matchedAsset.size === 'number' && Number.isFinite(matchedAsset.size)
        ? matchedAsset.size
        : null,
    sha256Url: sha256Asset ? sha256Asset.browser_download_url : null,
  };
}

module.exports = {
  DEFAULT_GITHUB_REPO,
  resolveUpdateRepo,
  parseSemver,
  compareSemver,
  resolvePlatformAssetTokens,
  matchPlatformZipAsset,
  matchSha256SumsAsset,
  checkForReleaseUpdate,
};
