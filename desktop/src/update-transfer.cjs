'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const DEFAULT_REQUEST_TIMEOUT_MS = 8000;
const DEFAULT_USER_AGENT = 'SimMaster-Desktop';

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

  return matchesSha256(await computeFileSha256(filePath), normalizedExpected);
}

function matchesSha256(actualHex, expectedHex) {
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const actualBuf = Buffer.from(actualHex, 'hex');
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

async function verifyReleaseArchive(zipPath, assetName, sumsText) {
  const expectedHex = parseSha256Sums(sumsText, assetName);
  if (!expectedHex) {
    throw new Error(`SHA256SUMS.txt does not contain a checksum entry for ${assetName}`);
  }
  const actualHex = await computeFileSha256(zipPath);
  if (!matchesSha256(actualHex, expectedHex)) {
    throw new Error(
      `SHA-256 verification failed for ${assetName}: expected ${expectedHex}, got ${actualHex}`,
    );
  }
  return actualHex;
}

// Fetch responses and Node streams share one write path, including backpressure.
async function* readChunks(body) {
  if (typeof body.getReader !== 'function') {
    yield* body;
    return;
  }
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      yield value;
    }
  } finally {
    reader.releaseLock?.();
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
  const { body } = response;
  if (body && (typeof body.getReader === 'function' || typeof body[Symbol.asyncIterator] === 'function')) {
    async function* measureDownload() {
      for await (const chunk of readChunks(body)) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        downloadedBytes += buf.length;
        yield buf;
        emitProgress();
      }
    }
    // writeFile pulls the async iterable with backpressure and settles only after
    // closing the file. A failed source must not race the caller's staging cleanup.
    await fsp.writeFile(targetPath, measureDownload());
  } else {
    const buf = Buffer.from(await response.arrayBuffer());
    downloadedBytes = buf.length;
    await fsp.writeFile(targetPath, buf);
  }

  emitProgress(true);
  return { downloadedBytes, totalBytes: totalBytes ?? downloadedBytes };
}

module.exports = {
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_USER_AGENT,
  fetchWithTimeout,
  parseSha256Sums,
  computeFileSha256,
  verifyFileSha256,
  verifyReleaseArchive,
  streamResponseToFile,
};
