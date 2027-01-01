// Native Engine and render share the display version. An explicit release stamp
// also works from exported source trees that have no Git metadata.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function gitVersion(root) {
  const marker = path.join(root, '.git');
  const args = ['--no-optional-locks'];
  try {
    if (fs.statSync(marker).isFile()) {
      const dir = fs.readFileSync(marker, 'utf8').replace(/^gitdir: /, '').trim();
      // WSL may see a linked worktree created by Git for Windows. Its index
      // lives under the sibling checkout, not under the Windows drive letter.
      if (!fs.existsSync(path.resolve(root, dir))) {
        const parts = dir.split(/[\\/]/).slice(-4);
        if (parts.length !== 4 || parts[1] !== '.git' || parts[2] !== 'worktrees') return 'unknown';
        const sibling = path.join(path.dirname(root), ...parts);
        if (!fs.existsSync(path.join(sibling, 'HEAD'))) return 'unknown';
        args.push('--git-dir=' + sibling, '--work-tree=' + root, '-c', 'core.filemode=false');
      }
    }
    const git = (...command) => execFileSync('git', [...args, ...command], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    }).trim();
    const commit = git('rev-parse', 'HEAD').slice(0, 7);
    let tag = '';
    try { tag = git('describe', '--tags', '--exact-match'); } catch { /* Untagged commit. */ }
    const dirty = git('status', '--porcelain', '--', '.', ':!tools', ':!tmp', ':!refs');
    const time = new Date();
    const pad = value => String(value).padStart(2, '0');
    const date = time.getFullYear() + pad(time.getMonth() + 1) + pad(time.getDate());
    const stamp = date + '-' + pad(time.getHours()) + pad(time.getMinutes());
    return (tag || commit + '-' + stamp) + (dirty ? '-dirty' : '');
  } catch {
    return 'unknown';
  }
}

// Windows VERSIONINFO uses four unsigned 16-bit integers. Both native and
// archive version formats carry YYYYMMDD-HHmm alongside the commit.
function numericVersion(version) {
  const tag = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
  const stamp = /(?:^|-)(\d{4})(\d{2})(\d{2})-(\d{4})(?:-|$)/.exec(version);
  const parts = tag ? [...tag.slice(1), 0] : stamp?.slice(1) ?? [0, 0, 0, 0];
  if (parts.some(value => Number(value) > 65535)) throw Error('Version component exceeds VERSIONINFO limit: ' + version);
  return parts.map(Number).join(',');
}

function generate(target, version) {
  const literal = JSON.stringify(version);
  const lines = path.basename(target) === 'engine_version.hpp'
    ? ['#pragma once', '#define ENGINE_VERSION ' + literal, '#define ENGINE_VERSION_NUMERIC ' + numericVersion(version)]
    : ['#pragma once', 'namespace render {', 'inline constexpr char kAppVersion[] = ' + literal + ';', '}'];
  const content = lines.join('\n') + '\n';
  if (fs.existsSync(target) && fs.readFileSync(target, 'utf8') === content) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

const version = process.env.SIMMASTER_BUILD_VERSION || gitVersion(path.resolve(import.meta.dirname, '../..'));
if (process.argv[2]) generate(process.argv[2], version);
else console.log(version);
