import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function isSamePath(a, b) {
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

export function isMainModule(metaUrl, argv1 = process.argv[1]) {
  return Boolean(argv1) && isSamePath(argv1, fileURLToPath(metaUrl));
}

export async function mapLimit(items, concurrency, worker) {
  const list = Array.from(items);
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, list.length));
  const results = new Array(list.length);
  let nextIndex = 0;
  async function runWorker() {
    while (true) {
      const current = nextIndex++;
      if (current >= list.length) return;
      results[current] = await worker(list[current], current);
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}
