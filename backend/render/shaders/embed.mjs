// Embed independent HLSL passes and their local includes in the native executable.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = import.meta.dirname;
const read = name => fs.readFileSync(path.join(root, name), 'utf8').replace(/\r\n?/g, '\n');

function expand(name, stack = []) {
  if (stack.includes(name)) throw Error('Recursive shader include: ' + name);
  return read(name).replace(/^#include "(\w+\.hlsli)"$/gm, (_, include) => expand(include, [...stack, name]));
}

// Keep HLSL comments independent of the C++ compiler's source code page.
function quote(line) {
  return JSON.stringify(line).replace(/[^\x00-\x7e]/gu, character => {
    const hex = character.codePointAt(0).toString(16);
    return hex.length <= 4 ? '\\u' + hex.padStart(4, '0') : '\\U' + hex.padStart(8, '0');
  });
}

const digest = createHash('sha256');
const entries = new Map();
const declaration = /^\s*(?:\[[^\]\r\n]+\]\s*)?(?!return\b)\w+\s+(\w+(?:VS|PS|CS))\s*\(/gm;
const lines = ['#pragma once', '#include <stdexcept>', '#include <string_view>', 'namespace render::shaders {'];
for (const name of fs.readdirSync(root).filter(file => file.endsWith('.hlsl')).sort()) {
  // Select entry points declared by the pass itself, excluding shared helpers.
  const unit = path.basename(name, '.hlsl');
  const names = [...read(name).matchAll(declaration)];
  if (!names.length) throw Error('Missing shader entry point: ' + name);
  for (const [, entry] of names) {
    if (entries.has(entry)) throw Error('Duplicate shader entry point: ' + entry);
    entries.set(entry, unit);
  }
  const source = expand(name);
  digest.update(name).update('\0').update(source);
  lines.push('inline constexpr char ' + unit + '[] =');
  for (const line of source.split(/(?<=\n)/)) lines.push(quote(line));
  lines.push(';');
}
lines.push('inline constexpr char digest[] = "' + digest.digest('hex') + '";',
  'inline const char *source(std::string_view entry) {');
for (const [entry, unit] of entries) lines.push('    if (entry == "' + entry + '") return ' + unit + ';');
lines.push('    throw std::invalid_argument("Unknown shader entry");', '}', '}');
fs.writeFileSync(process.argv[2], lines.join('\n') + '\n');
