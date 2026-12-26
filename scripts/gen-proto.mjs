#!/usr/bin/env node
/**
 * Generates TypeScript-ready JSON descriptor bundle from `proto/*.proto`
 * so Web (protobufjs) and .NET (Google.Protobuf) share the exact single Proto3 wire contract.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PROTO_DIR = path.join(REPO_ROOT, 'proto');
const OUT_FILE = path.join(REPO_ROOT, 'web', 'src', 'contracts', 'proto-descriptor.json');

async function main() {
  const require = createRequire(path.join(REPO_ROOT, 'web', 'package.json'));
  const protobuf = require('protobufjs');

  const root = new protobuf.Root();
  root.resolvePath = (_origin, target) => {
    if (path.isAbsolute(target)) return target;
    return path.join(PROTO_DIR, target);
  };

  for (const protoFile of [
    'common.proto',
    'room.proto',
    'match.proto',
    'combat.proto',
    'envelope.proto',
  ]) {
    await root.load(protoFile);
  }
  root.resolveAll();

  const json = root.toJSON({ keepComments: false });
  await fs.mkdir(path.dirname(OUT_FILE), { recursive: true });
  await fs.writeFile(OUT_FILE, `${JSON.stringify(json, null, 2)}\n`, 'utf8');
  console.log(`[proto:gen] Generated ${OUT_FILE} from ${PROTO_DIR}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
