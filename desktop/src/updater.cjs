'use strict';

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const zlib = require('node:zlib');

const DEFAULT_GITHUB_REPO = 'njupt-robomasters/SimMaster';
const DEFAULT_REQUEST_TIMEOUT_MS = 8000;
const DEFAULT_USER_AGENT = 'SimMaster-Desktop';
const UPDATE_STAGING_DIRNAME = '.update';
const UPDATE_BACKUP_DIRNAME = '.prev-backup';
const STAGED_SUBDIR_NAME = 'staged';

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LFH_SIG = 0x04034b50;

let cachedCrcTable = null;

function getCrc32Table() {
  if (cachedCrcTable) return cachedCrcTable;
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  cachedCrcTable = table;
  return table;
}

function updateCrc32(currentCrc, chunk) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(chunk, currentCrc) >>> 0;
  }
  const table = getCrc32Table();
  let crc = (currentCrc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < chunk.length; i++) {
    crc = table[(crc ^ chunk[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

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

async function fetchWithTimeout(fetchImpl, url, options = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, consume) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
  try {
    const response = await fetchImpl(url, {
      ...options,
      signal: controller.signal,
    });
    return consume ? await consume(response) : response;
  } finally {
    clearTimeout(timer);
  }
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

  const cmp = compareSemver(cleanCurrent, latestVersion);
  if (cmp < 0) {
    return {
      status: matchedAsset ? 'update-available' : 'missing-platform',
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

  return {
    status: 'up-to-date',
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

/**
 * Parses a standard `SHA256SUMS.txt` file and returns the expected lowercase
 * 64-character hex SHA-256 digest for `assetName`, or `null` if not found.
 */
function parseSha256Sums(text, assetName) {
  if (typeof text !== 'string' || typeof assetName !== 'string') return null;
  const target = path.posix.basename(assetName.replace(/\\/g, '/').trim());
  if (!target) return null;
  const targetLower = target.toLowerCase();

  let caseInsensitiveMatch = null;
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([0-9a-fA-F]{64})\s+[*]?(.+)$/);
    if (!match) continue;
    const hex = match[1].toLowerCase();
    const rawFile = match[2].trim().replace(/\\/g, '/').replace(/^\.\//, '');
    const base = path.posix.basename(rawFile);
    if (base === target || rawFile === target) {
      return hex;
    }
    if (!caseInsensitiveMatch && base.toLowerCase() === targetLower) {
      caseInsensitiveMatch = hex;
    }
  }
  return caseInsensitiveMatch;
}

/**
 * Streams a file from disk and returns its lowercase SHA-256 hex digest.
 */
async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

/**
 * Verifies that `filePath` matches `expectedHex` using constant-time digest comparison.
 */
async function verifyFileSha256(filePath, expectedHex) {
  if (typeof expectedHex !== 'string') return false;
  const normalizedExpected = expectedHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalizedExpected)) return false;

  const actualHex = await computeFileSha256(filePath);
  const expectedBuf = Buffer.from(normalizedExpected, 'hex');
  const actualBuf = Buffer.from(actualHex, 'hex');
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

function readUInt64LEAsNumber(buf, offset) {
  const val = buf.readBigUInt64LE(offset);
  if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('ZIP64 offset/size exceeds safe integer range');
  }
  return Number(val);
}

function parseZip64Extra(extraBuf, uncompressedSize, compressedSize, localHeaderOffset) {
  let uSize = uncompressedSize;
  let cSize = compressedSize;
  let lOff = localHeaderOffset;
  let pos = 0;
  while (pos + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(pos);
    const dataSize = extraBuf.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + dataSize > extraBuf.length) break;
    if (headerId === 0x0001) {
      let cur = pos;
      if (uSize === 0xffffffff && cur + 8 <= pos + dataSize) {
        uSize = readUInt64LEAsNumber(extraBuf, cur);
        cur += 8;
      }
      if (cSize === 0xffffffff && cur + 8 <= pos + dataSize) {
        cSize = readUInt64LEAsNumber(extraBuf, cur);
        cur += 8;
      }
      if (lOff === 0xffffffff && cur + 8 <= pos + dataSize) {
        lOff = readUInt64LEAsNumber(extraBuf, cur);
      }
      break;
    }
    pos += dataSize;
  }
  return { uncompressedSize: uSize, compressedSize: cSize, localHeaderOffset: lOff };
}

function normalizeZipEntryName(rawName) {
  const normalized = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalized.split('/').filter((seg) => seg.length > 0 && seg !== '.');
  for (const part of parts) {
    if (part === '..' || /^[A-Za-z]:$/.test(part)) {
      throw new Error(`Unsafe ZIP entry path rejected: ${rawName}`);
    }
  }
  const isDir = rawName.endsWith('/') || rawName.endsWith('\\');
  const joined = parts.join('/');
  return { normalized: isDir && joined ? `${joined}/` : joined, parts, isDir };
}

function detectSingleTopLevelDir(entries) {
  const relevant = entries.filter((e) => e.parts.length > 0 && e.parts[0] !== '__MACOSX');
  if (relevant.length === 0) return null;

  const firstSegment = relevant[0].parts[0];
  let hasChildInside = false;
  for (const entry of relevant) {
    if (entry.parts[0] !== firstSegment) {
      return null;
    }
    if (entry.parts.length > 1) {
      hasChildInside = true;
    } else if (!entry.isDir) {
      // A lone file at the archive root must not be stripped
      return null;
    }
  }
  return hasChildInside ? firstSegment : null;
}

async function readZipEntries(fh, fileSize) {
  if (fileSize < 22) {
    throw new Error('Invalid ZIP archive: file too small');
  }
  const tailSize = Math.min(fileSize, 65557);
  const tailOffset = fileSize - tailSize;
  const tailBuf = Buffer.alloc(tailSize);
  await fh.read(tailBuf, 0, tailSize, tailOffset);

  let eocdPos = -1;
  for (let i = tailSize - 22; i >= 0; i--) {
    if (tailBuf.readUInt32LE(i) === ZIP_EOCD_SIG) {
      const commentLen = tailBuf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === tailSize) {
        eocdPos = i;
        break;
      }
    }
  }
  if (eocdPos === -1) {
    throw new Error('Invalid ZIP archive: End of Central Directory record not found');
  }

  let totalEntries = tailBuf.readUInt16LE(eocdPos + 10);
  let cdSize = tailBuf.readUInt32LE(eocdPos + 12);
  let cdOffset = tailBuf.readUInt32LE(eocdPos + 16);

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const eocdAbs = tailOffset + eocdPos;
    if (eocdAbs < 20) {
      throw new Error('Invalid ZIP64 archive: missing locator');
    }
    const locBuf = Buffer.alloc(20);
    await fh.read(locBuf, 0, 20, eocdAbs - 20);
    if (locBuf.readUInt32LE(0) !== ZIP64_LOCATOR_SIG) {
      throw new Error('Invalid ZIP64 archive: bad locator signature');
    }
    const zip64EocdOffset = readUInt64LEAsNumber(locBuf, 8);
    const z64Buf = Buffer.alloc(56);
    await fh.read(z64Buf, 0, 56, zip64EocdOffset);
    if (z64Buf.readUInt32LE(0) !== ZIP64_EOCD_SIG) {
      throw new Error('Invalid ZIP64 archive: bad EOCD signature');
    }
    totalEntries = readUInt64LEAsNumber(z64Buf, 32);
    cdSize = readUInt64LEAsNumber(z64Buf, 40);
    cdOffset = readUInt64LEAsNumber(z64Buf, 48);
  }

  if (cdOffset + cdSize > fileSize) {
    throw new Error('Invalid ZIP archive: Central Directory extends past end of file');
  }

  const cdBuf = Buffer.alloc(cdSize);
  await fh.read(cdBuf, 0, cdSize, cdOffset);

  const entries = [];
  let pos = 0;
  for (let i = 0; i < totalEntries && pos < cdSize; i++) {
    if (pos + 46 > cdSize || cdBuf.readUInt32LE(pos) !== ZIP_CD_SIG) {
      throw new Error(`Invalid ZIP archive: corrupt Central Directory entry #${i}`);
    }
    const versionMadeBy = cdBuf.readUInt16LE(pos + 4);
    const compressionMethod = cdBuf.readUInt16LE(pos + 10);
    const crc32 = cdBuf.readUInt32LE(pos + 16);
    let compressedSize = cdBuf.readUInt32LE(pos + 20);
    let uncompressedSize = cdBuf.readUInt32LE(pos + 24);
    const nameLen = cdBuf.readUInt16LE(pos + 28);
    const extraLen = cdBuf.readUInt16LE(pos + 30);
    const commentLen = cdBuf.readUInt16LE(pos + 32);
    const externalAttr = cdBuf.readUInt32LE(pos + 38);
    let localHeaderOffset = cdBuf.readUInt32LE(pos + 42);

    const nameStart = pos + 46;
    const extraStart = nameStart + nameLen;
    const rawName = cdBuf.subarray(nameStart, extraStart).toString('utf8');
    const extraBuf = cdBuf.subarray(extraStart, extraStart + extraLen);

    if (
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      const z64 = parseZip64Extra(extraBuf, uncompressedSize, compressedSize, localHeaderOffset);
      uncompressedSize = z64.uncompressedSize;
      compressedSize = z64.compressedSize;
      localHeaderOffset = z64.localHeaderOffset;
    }

    const norm = normalizeZipEntryName(rawName);
    const isUnix = (versionMadeBy >> 8) === 3;
    const unixMode = isUnix ? (externalAttr >>> 16) & 0o177777 : 0;
    const isSymlink = isUnix && (unixMode & 0o170000) === 0o120000;

    entries.push({
      rawName,
      normalized: norm.normalized,
      parts: norm.parts,
      isDir: norm.isDir || (isUnix && (unixMode & 0o170000) === 0o040000),
      isSymlink,
      unixPerm: isUnix ? unixMode & 0o777 : 0,
      compressionMethod,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    pos = extraStart + extraLen + commentLen;
  }

  return entries;
}

async function extractEntryStreamToFile(zipPath, dataStart, compressedSize, compressionMethod, targetPath, expectedCrc) {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });

  if (compressedSize === 0) {
    await fsp.writeFile(targetPath, Buffer.alloc(0));
    if (expectedCrc !== 0) {
      throw new Error(`ZIP CRC-32 mismatch for ${path.basename(targetPath)}`);
    }
    return;
  }

  await new Promise((resolve, reject) => {
    const readStream = fs.createReadStream(zipPath, {
      start: dataStart,
      end: dataStart + compressedSize - 1,
    });
    const writeStream = fs.createWriteStream(targetPath);
    let source = readStream;

    if (compressionMethod === 8) {
      const inflater = zlib.createInflateRaw();
      readStream.on('error', (err) => {
        inflater.destroy(err);
      });
      source = readStream.pipe(inflater);
    } else if (compressionMethod !== 0) {
      readStream.destroy();
      writeStream.destroy();
      reject(new Error(`Unsupported ZIP compression method: ${compressionMethod}`));
      return;
    }

    let crc = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      readStream.destroy();
      writeStream.destroy();
      reject(err);
    };

    source.on('data', (chunk) => {
      crc = updateCrc32(crc, chunk);
      if (!writeStream.write(chunk)) {
        source.pause();
        writeStream.once('drain', () => source.resume());
      }
    });
    source.on('error', fail);
    writeStream.on('error', fail);
    source.on('end', () => {
      writeStream.end();
    });
    writeStream.on('finish', () => {
      if (settled) return;
      if ((crc >>> 0) !== (expectedCrc >>> 0)) {
        fail(
          new Error(
            `ZIP CRC-32 mismatch for ${path.basename(targetPath)}: expected ${expectedCrc.toString(16)}, got ${crc.toString(16)}`,
          ),
        );
        return;
      }
      settled = true;
      resolve();
    });
  });
}

async function readEntryBuffer(fh, dataStart, compressedSize, compressionMethod) {
  if (compressedSize === 0) return Buffer.alloc(0);
  const raw = Buffer.alloc(compressedSize);
  await fh.read(raw, 0, compressedSize, dataStart);
  if (compressionMethod === 0) return raw;
  if (compressionMethod === 8) return zlib.inflateRawSync(raw);
  throw new Error(`Unsupported ZIP compression method: ${compressionMethod}`);
}

/**
 * Pure-Node streaming ZIP extractor with CRC-32 verification, Zip-Slip protection,
 * POSIX mode restoration, and optional single top-level directory flattening.
 */
async function extractZipArchive(zipPath, destDir, { flattenSingleRoot = true } = {}) {
  const resolvedDest = path.resolve(destDir);
  await fsp.mkdir(resolvedDest, { recursive: true });

  const fh = await fsp.open(zipPath, 'r');
  let extractedFiles = 0;
  let flattenedRoot = null;
  try {
    const stat = await fh.stat();
    const entries = await readZipEntries(fh, stat.size);
    flattenedRoot = flattenSingleRoot ? detectSingleTopLevelDir(entries) : null;

    const lfhHeader = Buffer.alloc(30);
    for (const entry of entries) {
      if (entry.parts.length === 0 || entry.parts[0] === '__MACOSX') continue;
      const effectiveParts =
        flattenedRoot && entry.parts[0] === flattenedRoot ? entry.parts.slice(1) : entry.parts;
      if (effectiveParts.length === 0) continue;

      const targetPath = path.resolve(resolvedDest, ...effectiveParts);
      if (targetPath !== resolvedDest && !targetPath.startsWith(`${resolvedDest}${path.sep}`)) {
        throw new Error(`ZIP entry escapes extraction root: ${entry.rawName}`);
      }

      if (entry.isDir) {
        await fsp.mkdir(targetPath, { recursive: true });
        continue;
      }

      await fh.read(lfhHeader, 0, 30, entry.localHeaderOffset);
      if (lfhHeader.readUInt32LE(0) !== ZIP_LFH_SIG) {
        throw new Error(`Invalid ZIP local file header for ${entry.rawName}`);
      }
      const localNameLen = lfhHeader.readUInt16LE(26);
      const localExtraLen = lfhHeader.readUInt16LE(28);
      const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;

      if (entry.isSymlink && process.platform !== 'win32') {
        const targetBuf = await readEntryBuffer(
          fh,
          dataStart,
          entry.compressedSize,
          entry.compressionMethod,
        );
        const linkTarget = targetBuf.toString('utf8');
        const resolvedLink = path.resolve(path.dirname(targetPath), linkTarget);
        if (
          resolvedLink !== resolvedDest &&
          !resolvedLink.startsWith(`${resolvedDest}${path.sep}`)
        ) {
          throw new Error(`ZIP symlink escapes extraction root: ${entry.rawName} -> ${linkTarget}`);
        }
        await fsp.mkdir(path.dirname(targetPath), { recursive: true });
        await fsp.rm(targetPath, { force: true }).catch(() => {});
        await fsp.symlink(linkTarget, targetPath);
        extractedFiles += 1;
        continue;
      }

      await extractEntryStreamToFile(
        zipPath,
        dataStart,
        entry.compressedSize,
        entry.compressionMethod,
        targetPath,
        entry.crc32,
      );

      if (process.platform !== 'win32' && entry.unixPerm > 0) {
        await fsp.chmod(targetPath, entry.unixPerm).catch(() => {});
      }
      extractedFiles += 1;
    }
  } finally {
    await fh.close();
  }

  return { destDir: resolvedDest, extractedFiles, flattenedRoot };
}

function resolveManualFallbackPath(assetName, fallbackDir) {
  const safeName = path.basename(String(assetName || 'SimMaster-update.zip'));
  if (fallbackDir) {
    return path.join(path.resolve(fallbackDir), safeName);
  }
  const downloadsDir = path.join(os.homedir(), 'Downloads');
  try {
    if (fs.existsSync(downloadsDir) && fs.statSync(downloadsDir).isDirectory()) {
      return path.join(downloadsDir, safeName);
    }
  } catch {
    // Fall back to os.tmpdir()
  }
  return path.join(os.tmpdir(), safeName);
}

/**
 * Checks whether `installDir` is writable using `fs.access(..., W_OK)` and (when using
 * the default filesystem check) a harmless probe file to accurately catch Windows ACLs
 * such as read-only `Program Files`.
 */
async function checkInstallDirWritable(installDir, { accessImpl = null } = {}) {
  const resolved = path.resolve(installDir);
  const accessFn = accessImpl || ((p, mode) => fsp.access(p, mode));
  try {
    await accessFn(resolved, fs.constants.W_OK);
  } catch (err) {
    return { writable: false, error: err ? String(err.message || err) : 'not writable' };
  }

  if (accessImpl) {
    return { writable: true, error: null };
  }

  // On Windows, fs.access(dir, W_OK) does not evaluate full NTFS ACLs on Program Files;
  // verify with an atomic probe file that is immediately deleted.
  const probeFile = path.join(resolved, `.simmaster-write-probe-${process.pid}-${Date.now()}`);
  try {
    const handle = await fsp.open(probeFile, 'wx');
    await handle.close();
    await fsp.unlink(probeFile);
    return { writable: true, error: null };
  } catch (err) {
    await fsp.unlink(probeFile).catch(() => {});
    return { writable: false, error: err ? String(err.message || err) : 'probe write failed' };
  }
}

async function streamResponseToFile(response, targetPath, onProgress) {
  const contentLengthRaw =
    response.headers && typeof response.headers.get === 'function'
      ? response.headers.get('content-length')
      : null;
  const parsedTotal = contentLengthRaw ? Number(contentLengthRaw) : NaN;
  const totalBytes = Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : null;

  const startMs = Date.now();
  let downloadedBytes = 0;

  const emitProgress = (force = false) => {
    if (typeof onProgress !== 'function') return;
    const elapsedSec = Math.max((Date.now() - startMs) / 1000, 0.001);
    const bytesPerSec = Math.round(downloadedBytes / elapsedSec);
    const percent =
      totalBytes !== null
        ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 1000) / 10)
        : force
          ? 100
          : null;
    onProgress({
      phase: 'downloading',
      downloadedBytes,
      totalBytes,
      percent,
      bytesPerSec,
    });
  };

  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  const writeStream = fs.createWriteStream(targetPath);

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        downloadedBytes += buf.length;
        if (!writeStream.write(buf)) {
          await new Promise((res, rej) => {
            writeStream.once('drain', res);
            writeStream.once('error', rej);
          });
        }
        emitProgress(false);
      }
    } catch (err) {
      writeStream.destroy();
      throw err;
    }
    await new Promise((res, rej) => {
      writeStream.once('finish', res);
      writeStream.once('error', rej);
      writeStream.end();
    });
  } else if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
    try {
      for await (const chunk of Readable.from(response.body)) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        downloadedBytes += buf.length;
        if (!writeStream.write(buf)) {
          await new Promise((res, rej) => {
            writeStream.once('drain', res);
            writeStream.once('error', rej);
          });
        }
        emitProgress(false);
      }
    } catch (err) {
      writeStream.destroy();
      throw err;
    }
    await new Promise((res, rej) => {
      writeStream.once('finish', res);
      writeStream.once('error', rej);
      writeStream.end();
    });
  } else {
    const arrBuf = await response.arrayBuffer();
    const buf = Buffer.from(arrBuf);
    downloadedBytes = buf.length;
    await new Promise((res, rej) => {
      writeStream.once('finish', res);
      writeStream.once('error', rej);
      writeStream.end(buf);
    });
  }

  emitProgress(true);
  return { downloadedBytes, totalBytes: totalBytes ?? downloadedBytes };
}

/**
 * Downloads the portable ZIP asset into `<installDir>/.update/<assetName>`,
 * strictly verifies SHA-256 against `SHA256SUMS.txt` (failing closed when
 * `SHA256SUMS.txt` is absent unless `allowUnverifiedForTest: true` is passed),
 * and extracts into `<installDir>/.update/staged/` (flattening single root dir if present).
 *
 * Returns `{ ok: false, writable: false, fallbackManualPath }` without throwing
 * when `installDir` is read-only, and `{ ok: false, sha256Verified: false, fallbackManualUrl, error }`
 * when `SHA256SUMS.txt` is absent.
 */
async function downloadAndStageUpdate({
  assetUrl,
  sha256Url = null,
  assetName,
  installDir,
  releaseUrl = null,
  fallbackDir = null,
  onProgress = null,
  fetchImpl = globalThis.fetch,
  accessImpl = null,
  timeoutMs = 120000,
  allowUnverifiedForTest = false,
} = {}) {
  if (!assetUrl || typeof assetUrl !== 'string') {
    throw new Error('downloadAndStageUpdate requires a valid assetUrl');
  }
  if (!installDir || typeof installDir !== 'string') {
    throw new Error('downloadAndStageUpdate requires a valid installDir');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('downloadAndStageUpdate requires a fetch implementation');
  }

  const resolvedInstallDir = path.resolve(installDir);
  const safeAssetName = path.basename(
    String(assetName || new URL(assetUrl).pathname.split('/').pop() || 'SimMaster-update.zip'),
  );

  // 1. Up-front write permission check (handles read-only Program Files gracefully)
  const writeCheck = await checkInstallDirWritable(resolvedInstallDir, { accessImpl });
  if (!writeCheck.writable) {
    return {
      ok: false,
      writable: false,
      installDir: resolvedInstallDir,
      fallbackManualPath: resolveManualFallbackPath(safeAssetName, fallbackDir),
      manualDownloadUrl: releaseUrl || assetUrl,
      reason: 'install-dir-not-writable',
      error: writeCheck.error,
    };
  }

  // 1b. Fail CLOSED when SHA256SUMS.txt is absent on a release unless explicitly bypassed for tests
  const hasSha256Url = typeof sha256Url === 'string' && sha256Url.trim().length > 0;
  if (!hasSha256Url && allowUnverifiedForTest !== true) {
    const manualUrl = releaseUrl || assetUrl;
    return {
      ok: false,
      writable: true,
      sha256Verified: false,
      installDir: resolvedInstallDir,
      fallbackManualUrl: manualUrl,
      manualDownloadUrl: manualUrl,
      reason: 'missing-sha256sums',
      error: `Release is missing SHA256SUMS.txt; refusing unverified automatic update for ${safeAssetName}.`,
    };
  }

  const updateDir = path.join(resolvedInstallDir, UPDATE_STAGING_DIRNAME);
  const zipPath = path.join(updateDir, safeAssetName);
  const partPath = `${zipPath}.part`;
  const stagedDir = path.join(updateDir, STAGED_SUBDIR_NAME);

  await fsp.mkdir(updateDir, { recursive: true });
  await fsp.rm(stagedDir, { recursive: true, force: true }).catch(() => {});
  await fsp.rm(partPath, { force: true }).catch(() => {});

  try {
    // 2. Streaming download to .part then atomic rename
    const assetRes = await fetchWithTimeout(
      fetchImpl,
      assetUrl,
      {
        method: 'GET',
        headers: { 'User-Agent': DEFAULT_USER_AGENT },
      },
      timeoutMs,
    );
    if (!assetRes || !assetRes.ok) {
      throw new Error(`Failed to download update archive (HTTP ${assetRes ? assetRes.status : 'unknown'})`);
    }

    const dlStats = await streamResponseToFile(assetRes, partPath, onProgress);
    await fsp.rm(zipPath, { force: true }).catch(() => {});
    await fsp.rename(partPath, zipPath);

    // 3. Strict SHA-256 verification (required unless allowUnverifiedForTest is explicitly true)
    let sha256Verified = false;
    let sha256Hex = null;
    if (hasSha256Url) {
      if (typeof onProgress === 'function') {
        onProgress({
          phase: 'verifying',
          downloadedBytes: dlStats.downloadedBytes,
          totalBytes: dlStats.totalBytes,
          percent: 100,
          bytesPerSec: 0,
        });
      }
      const sumRes = await fetchWithTimeout(
        fetchImpl,
        sha256Url.trim(),
        {
          method: 'GET',
          headers: { 'User-Agent': DEFAULT_USER_AGENT },
        },
        DEFAULT_REQUEST_TIMEOUT_MS,
      );
      if (!sumRes || !sumRes.ok) {
        if (sumRes && sumRes.status === 404) {
          await fsp.rm(partPath, { force: true }).catch(() => {});
          await fsp.rm(zipPath, { force: true }).catch(() => {});
          await fsp.rm(stagedDir, { recursive: true, force: true }).catch(() => {});
          const manualUrl = releaseUrl || assetUrl;
          return {
            ok: false,
            writable: true,
            sha256Verified: false,
            installDir: resolvedInstallDir,
            fallbackManualUrl: manualUrl,
            manualDownloadUrl: manualUrl,
            reason: 'missing-sha256sums',
            error: `SHA256SUMS.txt not found on release (HTTP 404); refusing unverified automatic update for ${safeAssetName}.`,
          };
        }
        throw new Error(`Failed to download SHA256SUMS.txt (HTTP ${sumRes ? sumRes.status : 'unknown'})`);
      }
      const sumsText = await sumRes.text();
      const expectedHex = parseSha256Sums(sumsText, safeAssetName);
      if (!expectedHex) {
        throw new Error(`SHA256SUMS.txt does not contain a checksum entry for ${safeAssetName}`);
      }
      const actualHex = await computeFileSha256(zipPath);
      const valid = await verifyFileSha256(zipPath, expectedHex);
      if (!valid) {
        throw new Error(
          `SHA-256 verification failed for ${safeAssetName}: expected ${expectedHex}, got ${actualHex}`,
        );
      }
      sha256Verified = true;
      sha256Hex = actualHex;
    } else if (allowUnverifiedForTest !== true) {
      await fsp.rm(partPath, { force: true }).catch(() => {});
      await fsp.rm(zipPath, { force: true }).catch(() => {});
      await fsp.rm(stagedDir, { recursive: true, force: true }).catch(() => {});
      const manualUrl = releaseUrl || assetUrl;
      return {
        ok: false,
        writable: true,
        sha256Verified: false,
        installDir: resolvedInstallDir,
        fallbackManualUrl: manualUrl,
        manualDownloadUrl: manualUrl,
        reason: 'missing-sha256sums',
        error: `Release is missing SHA256SUMS.txt; refusing unverified automatic update for ${safeAssetName}.`,
      };
    }

    // 4. Extract ZIP into <installDir>/.update/staged/ (flattening single top-level folder)
    if (typeof onProgress === 'function') {
      onProgress({
        phase: 'extracting',
        downloadedBytes: dlStats.downloadedBytes,
        totalBytes: dlStats.totalBytes,
        percent: 100,
        bytesPerSec: 0,
      });
    }

    const extractStats = await extractZipArchive(zipPath, stagedDir, { flattenSingleRoot: true });
    if (extractStats.extractedFiles <= 0) {
      throw new Error(`Update archive ${safeAssetName} extracted zero files`);
    }

    return {
      ok: true,
      writable: true,
      installDir: resolvedInstallDir,
      updateDir,
      zipPath,
      stagedDir,
      downloadedBytes: dlStats.downloadedBytes,
      sha256Verified,
      sha256Hex,
      extractedFiles: extractStats.extractedFiles,
      flattenedRoot: extractStats.flattenedRoot,
    };
  } catch (err) {
    // Clean up corrupted / partial download & staged directory on any error
    await fsp.rm(partPath, { force: true }).catch(() => {});
    await fsp.rm(zipPath, { force: true }).catch(() => {});
    await fsp.rm(stagedDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

function escapePowerShellSingleQuoted(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Quotes a single CLI argument for Windows CreateProcess / PowerShell 5.1
 * `Start-Process -ArgumentList`, which joins array elements with spaces
 * without quoting elements that contain whitespace or double quotes.
 */
function quoteWindowsArg(value) {
  const s = String(value);
  if (s.length === 0) {
    return '""';
  }
  if (!/[\s"]/.test(s)) {
    return s;
  }
  const escaped = s
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/g, '$1$1');
  return `"${escaped}"`;
}

function escapePosixSingleQuoted(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * Generates the detached swap updater script content for Windows (`.ps1`) or Linux/POSIX (`.sh`).
 * The script:
 *   1. Waits up to 15 seconds for `parentPid` to exit so DLL/EXE locks release;
 *   2. Moves existing files in `installDir` (excluding `user_data`, `.update` and `.prev-backup`) into `.prev-backup`;
 *   3. Moves/copies staged files into `installDir` and cleans `.update`;
 *   4. Relaunches `exePath` with `--updated-from=<currentVersion>`, or restores `.prev-backup` on failure.
 */
function buildSwapScript({
  installDir,
  stagedDir,
  exePath,
  parentPid,
  platform = process.platform,
  currentVersion = '0.0.0',
  waitTimeoutSeconds = 15,
  moveRetrySeconds = 10,
  relaunchArgs = [],
} = {}) {
  const resolvedInstall = path.resolve(installDir);
  const resolvedStaged = path.resolve(stagedDir);
  const resolvedExe = path.resolve(exePath);
  const safePid = Number.isInteger(parentPid) && parentPid > 0 ? parentPid : 0;
  const safeOldVer = String(currentVersion || '0.0.0').replace(/[^A-Za-z0-9._+-]/g, '');
  const safeWaitSec = Math.max(1, Math.min(60, Math.round(waitTimeoutSeconds || 15)));
  const safeMoveRetrySec = Math.max(0, Math.min(30, Math.round(moveRetrySeconds ?? 10)));
  const extraArgs = Array.isArray(relaunchArgs) ? relaunchArgs.map((a) => String(a)) : [];
  const allRelaunchArgs = [`--updated-from=${safeOldVer}`, ...extraArgs];

  if (platform === 'win32') {
    const psArgArray = allRelaunchArgs
      .map((arg) => escapePowerShellSingleQuoted(quoteWindowsArg(arg)))
      .join(', ');
    const scriptContent = [
      '$ErrorActionPreference = "Stop"',
      `$InstallDir = ${escapePowerShellSingleQuoted(resolvedInstall)}`,
      `$StagedDir = ${escapePowerShellSingleQuoted(resolvedStaged)}`,
      `$ExePath = ${escapePowerShellSingleQuoted(resolvedExe)}`,
      `$ParentPid = ${safePid}`,
      `$UpdateDirName = ${escapePowerShellSingleQuoted(UPDATE_STAGING_DIRNAME)}`,
      `$BackupDirName = ${escapePowerShellSingleQuoted(UPDATE_BACKUP_DIRNAME)}`,
      '$BackupDir = Join-Path $InstallDir $BackupDirName',
      '$UpdateDir = Join-Path $InstallDir $UpdateDirName',
      `$RelaunchArgs = @(${psArgArray})`,
      '$LogPath = Join-Path $env:TEMP \'simmaster-updater.log\'',
      '',
      'function Write-UpdaterLog([string]$Message) {',
      '  try {',
      '    $ts = (Get-Date).ToString(\'yyyy-MM-dd HH:mm:ss.fff\')',
      '    Add-Content -LiteralPath $LogPath -Value "[$ts] $Message" -Encoding UTF8 -ErrorAction SilentlyContinue',
      '  } catch {}',
      '}',
      '',
      `function Move-ItemWithRetry([string]$Source, [string]$Destination, [int]$MaxSeconds = ${safeMoveRetrySec}) {`,
      '  $retryDeadline = (Get-Date).AddSeconds($MaxSeconds)',
      '  $delayMs = 150',
      '  $attempt = 0',
      '  while ($true) {',
      '    $attempt++',
      '    try {',
      '      Move-Item -LiteralPath $Source -Destination $Destination -Force -ErrorAction Stop',
      '      return',
      '    } catch {',
      '      if ((Get-Date) -ge $retryDeadline) {',
      '        Write-UpdaterLog "Move-Item failed after $attempt attempt(s): $Source -> $Destination : $($_.Exception.Message)"',
      '        throw',
      '      }',
      '      Write-UpdaterLog "Retrying Move-Item (attempt $attempt, wait ${delayMs}ms): $Source -> $Destination : $($_.Exception.Message)"',
      '      Start-Sleep -Milliseconds $delayMs',
      '      $delayMs = [Math]::Min(1000, [int]($delayMs * 1.6))',
      '    }',
      '  }',
      '}',
      '',
      'function Restore-DirectoryContents([string]$SrcDir, [string]$DstDir) {',
      '  if (-not (Test-Path -LiteralPath $DstDir -PathType Container)) {',
      '    New-Item -ItemType Directory -Path $DstDir -Force | Out-Null',
      '  }',
      '  foreach ($child in (Get-ChildItem -LiteralPath $SrcDir -Force)) {',
      '    $childDst = Join-Path $DstDir $child.Name',
      '    if ($child.PSIsContainer) {',
      '      Restore-DirectoryContents -SrcDir $child.FullName -DstDir $childDst',
      '    } else {',
      '      Copy-Item -LiteralPath $child.FullName -Destination $childDst -Force -ErrorAction Stop',
      '    }',
      '  }',
      '}',
      '',
      'Write-UpdaterLog "Starting update swap in $InstallDir (parentPid=$ParentPid)"',
      '',
      '# 1. Wait for parent process to exit (up to 15s) so all DLL/EXE locks release',
      'if ($ParentPid -gt 0) {',
      `  $deadline = (Get-Date).AddSeconds(${safeWaitSec})`,
      '  while ((Get-Date) -lt $deadline) {',
      '    $proc = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue',
      '    if (-not $proc) { break }',
      '    Start-Sleep -Milliseconds 250',
      '  }',
      '  Start-Sleep -Milliseconds 300',
      '}',
      '',
      '# Wait briefly for child processes running from inside $InstallDir to exit',
      '$installPrefix = $InstallDir.TrimEnd(\'\\\', \'/\') + \'\\\'',
      '$childDeadline = (Get-Date).AddSeconds(5)',
      'while ((Get-Date) -lt $childDeadline) {',
      '  $stragglers = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {',
      '    $_.ProcessId -ne $PID -and $_.ExecutablePath -and $_.ExecutablePath.StartsWith($installPrefix, [System.StringComparison]::OrdinalIgnoreCase)',
      '  })',
      '  if ($stragglers.Count -eq 0) { break }',
      '  Write-UpdaterLog "Waiting for $($stragglers.Count) child process(es) under $InstallDir to exit"',
      '  Start-Sleep -Milliseconds 250',
      '}',
      '',
      '$movedToBackup = New-Object System.Collections.Generic.List[string]',
      '$backupPrepared = $false',
      '$step3Started = $false',
      'try {',
      '  if (-not (Test-Path -LiteralPath $StagedDir)) {',
      '    throw "Staged update directory not found: $StagedDir"',
      '  }',
      '  if (Test-Path -LiteralPath $BackupDir) {',
      '    Remove-Item -LiteralPath $BackupDir -Recurse -Force',
      '  }',
      '  New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null',
      '  $backupPrepared = $true',
      '',
      '  # 2. Move existing install files (excluding user_data, .update and .prev-backup) to .prev-backup',
      '  Write-UpdaterLog "Step 2: moving existing installation entries into $BackupDir"',
      '  $existing = Get-ChildItem -LiteralPath $InstallDir -Force',
      '  foreach ($item in $existing) {',
      '    if ($item.Name -eq $UpdateDirName -or $item.Name -eq $BackupDirName -or $item.Name -eq "user_data") { continue }',
      '    $dst = Join-Path $BackupDir $item.Name',
      `    Move-ItemWithRetry -Source $item.FullName -Destination $dst -MaxSeconds ${safeMoveRetrySec}`,
      '    $movedToBackup.Add($item.Name)',
      '  }',
      '',
      '  # 3. Move staged update files into install directory',
      '  $step3Started = $true',
      '  Write-UpdaterLog "Step 3: moving staged update entries into $InstallDir"',
      '  $stagedItems = Get-ChildItem -LiteralPath $StagedDir -Force',
      '  foreach ($item in $stagedItems) {',
      '    if ($item.Name -eq "user_data") { throw "Invalid update content" }',
      '    $dst = Join-Path $InstallDir $item.Name',
      `    Move-ItemWithRetry -Source $item.FullName -Destination $dst -MaxSeconds ${safeMoveRetrySec}`,
      '  }',
      '',
      '  # Clean staging directory after successful swap',
      '  if (Test-Path -LiteralPath $UpdateDir) {',
      '    Remove-Item -LiteralPath $UpdateDir -Recurse -Force -ErrorAction SilentlyContinue',
      '  }',
      '',
      '  # 4. Relaunch updated executable with --updated-from so startup cleans .prev-backup',
      '  Write-UpdaterLog "Step 4: swap succeeded; relaunching $ExePath"',
      "  $RelaunchArgumentLine = $RelaunchArgs -join ' '",
      '  Start-Process -FilePath $ExePath -ArgumentList $RelaunchArgumentLine -WorkingDirectory $InstallDir',
      '} catch {',
      '  Write-UpdaterLog "Swap failed (backupPrepared=$backupPrepared, step3Started=$step3Started): $($_.Exception.Message)"',
      '  # Rollback: only clean $InstallDir when Step 3 has started (so a mid-Step-2 failure',
      '  # preserves untouched install items #k..#N), then restore everything from .prev-backup.',
      '  if ($step3Started) {',
      '    $currentItems = Get-ChildItem -LiteralPath $InstallDir -Force -ErrorAction SilentlyContinue',
      '    foreach ($item in $currentItems) {',
      '      if ($item.Name -eq $UpdateDirName -or $item.Name -eq $BackupDirName -or $item.Name -eq "user_data") { continue }',
      '      Remove-Item -LiteralPath $item.FullName -Recurse -Force -ErrorAction SilentlyContinue',
      '    }',
      '  }',
      '  $rollbackOk = $true',
      '  if ($backupPrepared -and (Test-Path -LiteralPath $BackupDir)) {',
      '    $backupItems = Get-ChildItem -LiteralPath $BackupDir -Force -ErrorAction SilentlyContinue',
      '    foreach ($item in $backupItems) {',
      '      $dst = Join-Path $InstallDir $item.Name',
      '      try {',
      '        if ($item.PSIsContainer -and (Test-Path -LiteralPath $dst -PathType Container)) {',
      '          Write-UpdaterLog "Rollback target directory still exists ($dst); copying contents recursively without nesting"',
      '          Restore-DirectoryContents -SrcDir $item.FullName -DstDir $dst',
      '          Remove-Item -LiteralPath $item.FullName -Recurse -Force -ErrorAction SilentlyContinue',
      '        } else {',
      '          Move-ItemWithRetry -Source $item.FullName -Destination $dst -MaxSeconds 3',
      '        }',
      '      } catch {',
      '        $rollbackOk = $false',
      '        Write-UpdaterLog "Rollback restore failed for $($item.Name): $($_.Exception.Message)"',
      '      }',
      '    }',
      '    if (-not (Get-ChildItem -LiteralPath $BackupDir -Force -ErrorAction SilentlyContinue)) {',
      '      Remove-Item -LiteralPath $BackupDir -Force -ErrorAction SilentlyContinue',
      '    }',
      '  }',
      '  if ($rollbackOk -and $backupPrepared -and (Test-Path -LiteralPath $ExePath -PathType Leaf)) {',
      '    Write-UpdaterLog "Rollback succeeded; relaunching previous executable $ExePath"',
      '    try {',
      '      Start-Process -FilePath $ExePath -WorkingDirectory $InstallDir',
      '    } catch {',
      '      Write-UpdaterLog "Failed to relaunch previous executable after rollback: $($_.Exception.Message)"',
      '    }',
      '  }',
      '  exit 1',
      '} finally {',
      '  if ($PSCommandPath) {',
      '    Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue',
      '  }',
      '}',
      '',
    ].join('\r\n');

    return {
      extension: '.ps1',
      scriptContent,
      relaunchArgs: allRelaunchArgs,
    };
  }

  // Linux / POSIX sh script
  const shArgsQuoted = allRelaunchArgs.map(escapePosixSingleQuoted).join(' ');
  const waitIterations = safeWaitSec * 4;
  const scriptContent = [
    '#!/usr/bin/env sh',
    'set -eu',
    `INSTALL_DIR=${escapePosixSingleQuoted(resolvedInstall)}`,
    `STAGED_DIR=${escapePosixSingleQuoted(resolvedStaged)}`,
    `EXE_PATH=${escapePosixSingleQuoted(resolvedExe)}`,
    `PARENT_PID=${safePid}`,
    `UPDATE_NAME=${escapePosixSingleQuoted(UPDATE_STAGING_DIRNAME)}`,
    `BACKUP_NAME=${escapePosixSingleQuoted(UPDATE_BACKUP_DIRNAME)}`,
    'BACKUP_DIR="$INSTALL_DIR/$BACKUP_NAME"',
    'UPDATE_DIR="$INSTALL_DIR/$UPDATE_NAME"',
    "LOG_FILE='/tmp/simmaster-updater.log'",
    'BACKUP_PREPARED=0',
    'STEP3_STARTED=0',
    '',
    'log_msg() {',
    '  printf \'[%s] %s\\n\' "$(date \'+%Y-%m-%d %H:%M:%S\' 2>/dev/null || echo \'time\')" "$1" >> "$LOG_FILE" 2>/dev/null || true',
    '}',
    '',
    'log_msg "Starting update swap in $INSTALL_DIR (parent_pid=$PARENT_PID)"',
    '',
    '# 1. Wait for parent PID to exit (up to 15s)',
    'if [ "$PARENT_PID" -gt 0 ] 2>/dev/null; then',
    '  i=0',
    `  while [ "$i" -lt ${waitIterations} ]; do`,
    '    if ! kill -0 "$PARENT_PID" 2>/dev/null; then',
    '      break',
    '    fi',
    '    sleep 0.25',
    '    i=$((i + 1))',
    '  done',
    '  sleep 0.25',
    'fi',
    '',
    'rollback() {',
    '  set +e',
    '  log_msg "Swap failed; starting rollback (backup_prepared=$BACKUP_PREPARED, step3_started=$STEP3_STARTED)"',
    '  if [ "$STEP3_STARTED" -eq 1 ]; then',
    '    for entry in "$INSTALL_DIR"/* "$INSTALL_DIR"/.[!.]* "$INSTALL_DIR"/..?*; do',
    '      [ -e "$entry" ] || [ -L "$entry" ] || continue',
    '      name=$(basename "$entry")',
    '      [ "$name" = "$UPDATE_NAME" ] && continue',
    '      [ "$name" = "$BACKUP_NAME" ] && continue',
    '      [ "$name" = "user_data" ] && continue',
    '      rm -rf "$entry"',
    '    done',
    '  fi',
    '  ROLLBACK_OK=1',
    '  if [ "$BACKUP_PREPARED" -eq 1 ] && [ -d "$BACKUP_DIR" ]; then',
    '    for entry in "$BACKUP_DIR"/* "$BACKUP_DIR"/.[!.]* "$BACKUP_DIR"/..?*; do',
    '      [ -e "$entry" ] || [ -L "$entry" ] || continue',
    '      name=$(basename "$entry")',
    '      target="$INSTALL_DIR/$name"',
    '      if [ -d "$entry" ] && [ ! -L "$entry" ] && [ -d "$target" ]; then',
    '        log_msg "Rollback target directory still exists ($target); copying contents without nesting"',
    '        if cp -a "$entry/." "$target/"; then',
    '          rm -rf "$entry"',
    '        else',
    '          ROLLBACK_OK=0',
    '          log_msg "Rollback copy failed for $name"',
    '        fi',
    '      else',
    '        if ! mv -f "$entry" "$target"; then',
    '          ROLLBACK_OK=0',
    '          log_msg "Rollback mv failed for $name"',
    '        fi',
    '      fi',
    '    done',
    '    rmdir "$BACKUP_DIR" 2>/dev/null || true',
    '  fi',
    '  if [ "$ROLLBACK_OK" -eq 1 ] && [ "$BACKUP_PREPARED" -eq 1 ] && [ -x "$EXE_PATH" ]; then',
    '    log_msg "Rollback succeeded; relaunching previous executable $EXE_PATH"',
    '    cd "$INSTALL_DIR" && nohup "$EXE_PATH" >/dev/null 2>&1 &',
    '  fi',
    '  rm -f "$0" 2>/dev/null || true',
    '  exit 1',
    '}',
    '',
    '[ -d "$STAGED_DIR" ] || rollback',
    'rm -rf "$BACKUP_DIR"',
    'mkdir -p "$BACKUP_DIR"',
    'BACKUP_PREPARED=1',
    '',
    '# 2. Move existing install files (excluding user_data, .update and .prev-backup) into .prev-backup',
    'log_msg "Step 2: moving existing installation entries into $BACKUP_DIR"',
    'for entry in "$INSTALL_DIR"/* "$INSTALL_DIR"/.[!.]* "$INSTALL_DIR"/..?*; do',
    '  [ -e "$entry" ] || [ -L "$entry" ] || continue',
    '  name=$(basename "$entry")',
    '  [ "$name" = "$UPDATE_NAME" ] && continue',
    '  [ "$name" = "$BACKUP_NAME" ] && continue',
    '  [ "$name" = "user_data" ] && continue',
    '  mv -f "$entry" "$BACKUP_DIR/" || rollback',
    'done',
    '',
    '# 3. Move staged update files into install directory',
    'STEP3_STARTED=1',
    'log_msg "Step 3: moving staged update entries into $INSTALL_DIR"',
    'for entry in "$STAGED_DIR"/* "$STAGED_DIR"/.[!.]* "$STAGED_DIR"/..?*; do',
    '  [ -e "$entry" ] || [ -L "$entry" ] || continue',
    '  [ "$(basename "$entry")" != "user_data" ] || rollback',
    '  mv -f "$entry" "$INSTALL_DIR/" || rollback',
    'done',
    '',
    'rm -rf "$UPDATE_DIR" || true',
    'chmod +x "$EXE_PATH" 2>/dev/null || true',
    '',
    '# 4. Relaunch updated binary with --updated-from so healthy startup cleans .prev-backup',
    'log_msg "Step 4: swap succeeded; relaunching $EXE_PATH"',
    `cd "$INSTALL_DIR"`,
    `nohup "$EXE_PATH" ${shArgsQuoted} >/dev/null 2>&1 &`,
    'rm -f "$0" 2>/dev/null || true',
    '',
  ].join('\n');

  return {
    extension: '.sh',
    scriptContent,
    relaunchArgs: allRelaunchArgs,
  };
}

/**
 * Writes the detached swap updater script to `%TEMP%/simmaster-updater-<ts>.ps1` (Windows)
 * or `/tmp/simmaster-updater-<ts>.sh` (Linux/POSIX) and spawns it detached (`unref()`).
 */
function launchDetachedSwapUpdater({
  installDir,
  stagedDir,
  exePath,
  parentPid = process.pid,
  platform = process.platform,
  currentVersion = '0.0.0',
  waitTimeoutSeconds = 15,
  moveRetrySeconds = 10,
  relaunchArgs = [],
  tempDir = os.tmpdir(),
  dryRun = false,
  spawnImpl = spawn,
} = {}) {
  if (!installDir || !stagedDir || !exePath) {
    throw new Error('launchDetachedSwapUpdater requires installDir, stagedDir, and exePath');
  }

  const built = buildSwapScript({
    installDir,
    stagedDir,
    exePath,
    parentPid,
    platform,
    currentVersion,
    waitTimeoutSeconds,
    moveRetrySeconds,
    relaunchArgs,
  });

  const stamp = `${Date.now()}-${process.pid}`;
  const scriptName = `simmaster-updater-${stamp}${built.extension}`;
  const scriptPath = path.join(path.resolve(tempDir), scriptName);
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });

  if (platform === 'win32') {
    // Write UTF-8 with BOM so Windows PowerShell 5.1 handles non-ASCII paths reliably
    fs.writeFileSync(scriptPath, `\uFEFF${built.scriptContent}`, 'utf8');
  } else {
    fs.writeFileSync(scriptPath, built.scriptContent, { encoding: 'utf8', mode: 0o755 });
  }

  const command = platform === 'win32' ? 'powershell.exe' : '/bin/sh';
  const args =
    platform === 'win32'
      ? [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-WindowStyle',
          'Hidden',
          '-File',
          scriptPath,
        ]
      : [scriptPath];

  if (dryRun) {
    return {
      spawned: false,
      pid: null,
      scriptPath,
      scriptContent: built.scriptContent,
      command,
      args,
    };
  }

  const child = spawnImpl(command, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  if (child && typeof child.unref === 'function') {
    child.unref();
  }

  return {
    spawned: true,
    pid: child && typeof child.pid === 'number' ? child.pid : null,
    scriptPath,
    scriptContent: built.scriptContent,
    command,
    args,
  };
}

/**
 * Extracts `--updated-from=<version>` from CLI argv if launched after a swap update.
 */
function parseUpdatedFromArg(argv) {
  if (!Array.isArray(argv)) return null;
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '');
    if (arg.startsWith('--updated-from=')) {
      const val = arg.slice('--updated-from='.length).trim();
      return val || null;
    }
    if (arg === '--updated-from' && argv[i + 1]) {
      const val = String(argv[i + 1]).trim();
      return val || null;
    }
  }
  return null;
}

/**
 * Called on healthy Desktop startup to clean up `.prev-backup` and stale `.update`.
 * Never throws on missing or temporarily locked files.
 */
async function cleanupUpdateBackup(installDir) {
  const result = {
    cleanedBackup: false,
    cleanedStaging: false,
    errors: [],
  };
  if (!installDir || typeof installDir !== 'string') {
    return result;
  }

  const resolvedInstall = path.resolve(installDir);
  const backupDir = path.join(resolvedInstall, UPDATE_BACKUP_DIRNAME);
  const stagingDir = path.join(resolvedInstall, UPDATE_STAGING_DIRNAME);

  if (fs.existsSync(backupDir)) {
    try {
      await fsp.rm(backupDir, { recursive: true, force: true });
      result.cleanedBackup = true;
    } catch (err) {
      result.errors.push(`backup: ${err ? String(err.message || err) : 'remove failed'}`);
    }
  }

  if (fs.existsSync(stagingDir)) {
    try {
      await fsp.rm(stagingDir, { recursive: true, force: true });
      result.cleanedStaging = true;
    } catch (err) {
      result.errors.push(`staging: ${err ? String(err.message || err) : 'remove failed'}`);
    }
  }

  return result;
}

module.exports = {
  DEFAULT_GITHUB_REPO,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_USER_AGENT,
  UPDATE_STAGING_DIRNAME,
  UPDATE_BACKUP_DIRNAME,
  resolveUpdateRepo,
  parseSemver,
  compareSemver,
  resolvePlatformAssetTokens,
  matchPlatformZipAsset,
  matchSha256SumsAsset,
  checkForReleaseUpdate,
  parseSha256Sums,
  computeFileSha256,
  verifyFileSha256,
  extractZipArchive,
  checkInstallDirWritable,
  downloadAndStageUpdate,
  quoteWindowsArg,
  buildSwapScript,
  launchDetachedSwapUpdater,
  parseUpdatedFromArg,
  cleanupUpdateBackup,
};
