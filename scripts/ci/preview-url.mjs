import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function previewUrl(log, project, branch, masterUrl = '') {
  if (!/^[a-z0-9-]+$/.test(project)) throw new Error('Invalid Cloudflare Pages project name');
  const suffix = '.' + project + '.pages.dev';
  if (branch === 'master') {
    const custom = masterUrl.trim().replace(/\/+$/, '');
    if (custom) {
      if (!/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(custom)) {
        throw new Error('Invalid master preview URL');
      }
      return custom;
    }
    return project === 'simmaster' ? 'https://canary.simmaster.app' : 'https://master' + suffix;
  }
  if (branch !== 'pr-preview') throw new Error('Unknown preview branch');
  for (const [url, hash, domain] of log.matchAll(/https:\/\/([0-9a-f]{8,})(\.[a-z0-9-]+\.pages\.dev)(?![\w.-])/gi)) {
    if (hash && domain.toLowerCase() === suffix) return url;
  }
  throw new Error('Missing immutable Pages deployment URL');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { CF_PROJECT, CF_BRANCH, CF_PAGES_MASTER_URL, GITHUB_OUTPUT } = process.env;
  const url = previewUrl(readFileSync(process.argv[2], 'utf8'), CF_PROJECT, CF_BRANCH, CF_PAGES_MASTER_URL);
  appendFileSync(GITHUB_OUTPUT, 'url=' + url + '\n');
}
