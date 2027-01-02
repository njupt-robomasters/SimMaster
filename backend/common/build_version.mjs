// Native Engine and render share the display version via scripts/lib/build-version.mjs.
// An explicit SIMMASTER_BUILD_VERSION also works from exported source trees without Git metadata.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { numericVersionTuple, resolveBuildVersionInfo } from '../../scripts/lib/build-version.mjs';

const repoRoot = path.resolve(import.meta.dirname, '../..');

export function resolveNativeBuildVersion({ repoRoot: root = repoRoot, env = process.env } = {}) {
  const explicit = typeof env?.SIMMASTER_BUILD_VERSION === 'string' ? env.SIMMASTER_BUILD_VERSION.trim() : '';
  if (explicit) return explicit;
  const info = resolveBuildVersionInfo('0.1.0', {
    repoRoot: root,
    env,
    ignorePaths: ['tools', 'tmp', 'refs'],
  });
  return info.isTagBuild || info.shortSha ? info.releaseVersion : 'unknown';
}

export function numericVersion(version, root = repoRoot) {
  return numericVersionTuple(version, root).join(',');
}

export function generateVersionHeader(target, version, root = repoRoot) {
  const literal = JSON.stringify(version);
  const lines = path.basename(target) === 'engine_version.hpp'
    ? ['#pragma once', '#define ENGINE_VERSION ' + literal, '#define ENGINE_VERSION_NUMERIC ' + numericVersion(version, root)]
    : ['#pragma once', 'namespace render {', 'inline constexpr char kAppVersion[] = ' + literal + ';', '}'];
  const content = lines.join('\n') + '\n';
  if (fs.existsSync(target) && fs.readFileSync(target, 'utf8') === content) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const version = resolveNativeBuildVersion();
  if (process.argv[2]) generateVersionHeader(process.argv[2], version);
  else console.log(version);
}
