#!/usr/bin/env node
// Fast domain-level DAG guard for web/src/.
// Verifies zero cross-domain circular dependencies (runtime & type-only) and enforces
// strict architectural layering across domains and ui/common/.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './lib/cli.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_WEB_SRC = path.join(REPO_ROOT, 'web', 'src');

/** Explicit forbidden cross-domain import boundaries (source -> forbidden targets). */
export const FORBIDDEN_DOMAIN_EDGES = {
  contracts: ['platform', 'i18n', 'logging', 'identity', 'audio', 'input', 'assets', 'render', 'sim', 'net', 'store', 'app', 'ui'],
  platform: ['i18n', 'logging', 'identity', 'audio', 'input', 'assets', 'render', 'sim', 'net', 'store', 'app', 'ui'],
  i18n: ['logging', 'identity', 'audio', 'input', 'assets', 'render', 'sim', 'net', 'store', 'app', 'ui'],
  logging: ['assets', 'identity', 'audio', 'input', 'render', 'sim', 'net', 'store', 'app', 'ui'],
  identity: ['assets', 'render', 'sim', 'net', 'store', 'app', 'ui'],
  audio: ['assets', 'render', 'sim', 'net', 'store', 'app', 'ui'],
  input: ['assets', 'render', 'sim', 'net', 'store', 'app', 'ui'],
  assets: ['identity', 'render', 'sim', 'net', 'store', 'app', 'ui'],
  render: ['assets', 'sim', 'net', 'store', 'app', 'ui'],
  sim: ['identity', 'render', 'net', 'store', 'app', 'ui'],
  net: ['render', 'store', 'app', 'ui'],
  store: ['assets', 'render', 'sim', 'net', 'app', 'ui'],
  app: ['ui'],
};

function loadTypeScript(repoRoot = REPO_ROOT) {
  const webPkg = path.join(repoRoot, 'web', 'package.json');
  const req = createRequire(webPkg);
  return req('typescript');
}

function walkSourceFiles(rootDir, out = []) {
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'tests' || entry.name === 'node_modules') continue;
      walkSourceFiles(full, out);
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.(test|spec)\.(ts|tsx)$/.test(entry.name) &&
      !entry.name.endsWith('.d.ts')
    ) {
      out.push(full);
    }
  }
  return out;
}

function resolveModule(webSrcDir, fromFile, specifier) {
  let base;
  if (specifier.startsWith('@/')) {
    base = path.join(webSrcDir, specifier.slice(2));
  } else if (specifier.startsWith('.')) {
    base = path.resolve(path.dirname(fromFile), specifier);
  } else {
    return null;
  }
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function domainOf(webSrcDir, filePath) {
  const rel = path.relative(webSrcDir, filePath).replace(/\\/g, '/');
  return rel.includes('/') ? rel.split('/')[0] : '(root)';
}

function findSccs(nodes, adjacency) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const stack = [];
  const onStack = new Set();
  const sccs = [];

  function strongConnect(v) {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adjacency.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        component.push(w);
      } while (w !== v);
      if (component.length > 1) {
        sccs.push(component.sort());
      }
    }
  }

  for (const node of [...nodes].sort()) {
    if (!indices.has(node)) strongConnect(node);
  }
  return sccs;
}

export function analyzeWebDomainDag(webSrcDir = DEFAULT_WEB_SRC, repoRoot = REPO_ROOT) {
  const ts = loadTypeScript(repoRoot);
  const files = walkSourceFiles(webSrcDir);
  const domains = new Set();
  const runtimeGraph = new Map();
  const allGraph = new Map();
  const forbiddenViolations = [];
  const uiCommonViolations = [];

  const addEdge = (graph, from, to) => {
    let set = graph.get(from);
    if (!set) {
      set = new Set();
      graph.set(from, set);
    }
    set.add(to);
  };

  for (const file of files) {
    const d1 = domainOf(webSrcDir, file);
    if (d1 !== '(root)') domains.add(d1);
    const relFrom = path.relative(webSrcDir, file).replace(/\\/g, '/');
    const sourceText = fs.readFileSync(file, 'utf8');
    const sf = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true);

    const record = (specifier, isTypeOnly) => {
      const resolved = resolveModule(webSrcDir, file, specifier);
      if (!resolved) return;
      const relTo = path.relative(webSrcDir, resolved).replace(/\\/g, '/');
      const d2 = domainOf(webSrcDir, resolved);
      if (d2 !== '(root)') domains.add(d2);

      if (relFrom.startsWith('ui/common/') && (relTo.startsWith('ui/arena/') || relTo.startsWith('ui/settings/'))) {
        uiCommonViolations.push(`${relFrom} -> ${relTo} (${isTypeOnly ? 'type' : 'runtime'})`);
      }

      if (d1 === '(root)' || d2 === '(root)' || d1 === d2) return;
      addEdge(allGraph, d1, d2);
      if (!isTypeOnly) addEdge(runtimeGraph, d1, d2);

      const forbidden = FORBIDDEN_DOMAIN_EDGES[d1];
      if (forbidden && forbidden.includes(d2)) {
        forbiddenViolations.push(`[${isTypeOnly ? 'type' : 'runtime'}] ${d1} -> ${d2}: ${relFrom} -> ${relTo}`);
      }
    };

    const visit = (node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const clause = node.importClause;
        let isTypeOnly = Boolean(clause?.isTypeOnly);
        if (!isTypeOnly && clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          const elements = clause.namedBindings.elements;
          if (elements.length > 0 && elements.every((el) => el.isTypeOnly)) {
            isTypeOnly = true;
          }
        }
        record(node.moduleSpecifier.text, isTypeOnly);
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        let isTypeOnly = Boolean(node.isTypeOnly);
        if (!isTypeOnly && node.exportClause && ts.isNamedExports(node.exportClause)) {
          const elements = node.exportClause.elements;
          if (elements.length > 0 && elements.every((el) => el.isTypeOnly)) {
            isTypeOnly = true;
          }
        }
        record(node.moduleSpecifier.text, isTypeOnly);
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        record(node.arguments[0].text, false);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  return {
    fileCount: files.length,
    domains: [...domains].sort(),
    runtimeSccs: findSccs(domains, runtimeGraph),
    allSccs: findSccs(domains, allGraph),
    forbiddenViolations: forbiddenViolations.sort(),
    uiCommonViolations: uiCommonViolations.sort(),
  };
}

function main() {
  const result = analyzeWebDomainDag();
  const ok =
    result.runtimeSccs.length === 0 &&
    result.allSccs.length === 0 &&
    result.forbiddenViolations.length === 0 &&
    result.uiCommonViolations.length === 0;

  if (!ok) {
    console.error('[web-dag] Architecture DAG check FAILED:');
    if (result.runtimeSccs.length > 0) {
      console.error('  Domain runtime SCCs:', JSON.stringify(result.runtimeSccs));
    }
    if (result.allSccs.length > 0) {
      console.error('  Domain all-edge SCCs:', JSON.stringify(result.allSccs));
    }
    for (const v of result.forbiddenViolations) {
      console.error(`  Forbidden domain edge: ${v}`);
    }
    for (const v of result.uiCommonViolations) {
      console.error(`  Forbidden ui/common edge: ${v}`);
    }
    process.exit(1);
  }

  console.log(
    `[web-dag] OK: ${result.fileCount} files across ${result.domains.length} domains (${result.domains.join(', ')}); 0 runtime SCCs, 0 all-edge SCCs, 0 forbidden edges.`,
  );
}

if (isMainModule(import.meta.url)) {
  main();
}
