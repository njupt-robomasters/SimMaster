import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { mapLimit } from '../lib/cli.mjs';
import { publishedLocalProfiles } from './robot-layers.mjs';

/** Publish exactly the indexed bytes. Private or stale files beside them stay local. */
export async function copyPublishedAssets(source, destination) {
  const root = await fs.realpath(source);
  const bytes = await fs.readFile(path.join(root, 'manifest.json'));
  const manifest = JSON.parse(bytes);
  publishedLocalProfiles(manifest);
  await fs.mkdir(destination, { recursive: true });
  // Vite owns the hashed frontend chunks. A pre-existing robot tree could
  // otherwise leak an unindexed local file even when every copied hash matches.
  if ((await fs.readdir(destination)).some(name => name.toLowerCase() === 'robots')) {
    throw new Error('Unexpected robot tree in the frontend build: ' + destination);
  }
  const createdDirs = new Set([destination]);
  const ensureDir = async (dir) => {
    if (createdDirs.has(dir)) return;
    await fs.mkdir(dir, { recursive: true });
    createdDirs.add(dir);
  };
  await mapLimit(manifest.files, 16, async (file) => {
    if (file.path.split('/').some(p => !p || p === '.' || p === '..' || /[\\:]/.test(p))) {
      throw new Error('Invalid published asset path: ' + file.path);
    }
    const src = path.join(root, file.path);
    if (path.relative(src, await fs.realpath(src))) throw new Error('Asset path is a link: ' + file.path);
    const content = await fs.readFile(src);
    if (content.length !== file.sizeBytes || createHash('sha256').update(content).digest('hex') !== file.sha256) {
      throw new Error('Published asset digest mismatch: ' + file.path);
    }
    const dst = path.join(destination, file.path);
    await ensureDir(path.dirname(dst));
    await fs.writeFile(dst, content, { flag: 'wx' });
  });
  await fs.writeFile(path.join(destination, 'manifest.json'), bytes, { flag: 'wx' });
}
