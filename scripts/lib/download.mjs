import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function fileSha256(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function matchesSha256(filePath, expected) {
  return fs.existsSync(filePath) && fileSha256(filePath) === expected;
}

/**
 * Download an upstream archive into `cacheDir`, verify SHA-256 on a PID-isolated
 * `.part` file, clean up on any error, and atomically publish into place.
 */
export function downloadVerifiedFile({
  cacheDir,
  fileName,
  url,
  sha256,
  env = process.env,
  maxTimeSec = 150,
  retries = 3,
} = {}) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const target = path.join(cacheDir, fileName);
  if (fs.existsSync(target)) {
    if (fileSha256(target) === sha256) return target;
    throw new Error('SHA-256 mismatch: ' + target);
  }
  const temp = `${target}.${process.pid}.part`;
  try {
    const args = ['--fail', '--silent', '--show-error', '--location', '--retry', String(retries)];
    if (maxTimeSec > 0) args.push('--max-time', String(maxTimeSec));
    args.push('--output', temp, url);
    const res = spawnSync('curl', args, { cwd: cacheDir, env, stdio: 'inherit', windowsHide: true, timeout: 900000 });
    if (res.error) throw res.error;
    if (res.status !== 0) throw new Error('curl failed (' + (res.status ?? res.signal) + ') for ' + url);
    if (fileSha256(temp) !== sha256) throw new Error('SHA-256 mismatch: ' + fileName);
    fs.renameSync(temp, target);
    return target;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
