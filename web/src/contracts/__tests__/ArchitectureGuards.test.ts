import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BUILTIN_FALLBACK_EN, BUILTIN_FALLBACK_ZH } from '@/i18n/fallbackDictionary';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_SRC_DIR = path.resolve(THIS_DIR, '../..');
const REPO_ROOT = path.resolve(WEB_SRC_DIR, '../..');

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'release',
  'tmp',
  'refs',
  'bin',
  'obj',
  'coverage',
]);

function walkFiles(
  rootDir: string,
  predicate: (fullPath: string, relPath: string) => boolean
): string[] {
  const results: string[] = [];
  if (!fs.existsSync(rootDir)) return results;

  const visit = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        visit(path.join(dir, entry.name));
      } else if (entry.isFile()) {
        const fullPath = path.join(dir, entry.name);
        const relPath = path.relative(REPO_ROOT, fullPath).replace(/\\/g, '/');
        if (predicate(fullPath, relPath)) {
          results.push(fullPath);
        }
      }
    }
  };

  visit(rootDir);
  return results;
}

function isTestFilePath(relPath: string): boolean {
  return /(^|\/)(?:__tests__|test)\//.test(relPath) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(relPath);
}

function extractModuleSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const re = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    specs.push(match[1]);
  }
  return specs;
}

describe('Architecture Anti-Rot Guards', () => {
  it('Guard 1: zero web/src/ui/** source files import ThreeJsRenderBackend or call raw new WebSocket(', () => {
    const uiDir = path.join(WEB_SRC_DIR, 'ui');
    const uiFiles = walkFiles(
      uiDir,
      (_full, rel) => /\.[cm]?tsx?$/.test(rel) && !isTestFilePath(rel)
    );
    expect(uiFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of uiFiles) {
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(REPO_ROOT, file).replace(/\\/g, '/');
      if (/\bThreeJsRenderBackend\b/.test(content)) {
        violations.push(`${rel}: references ThreeJsRenderBackend directly`);
      }
      if (/\bnew\s+WebSocket\s*\(/.test(content)) {
        violations.push(`${rel}: calls raw new WebSocket(`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('Guard 2: zero circular import between SessionPersistence.ts and store/types.ts', () => {
    const sessionPersistencePath = path.join(WEB_SRC_DIR, 'app', 'SessionPersistence.ts');
    const storeTypesPath = path.join(WEB_SRC_DIR, 'store', 'types.ts');

    const spSpecs = extractModuleSpecifiers(fs.readFileSync(sessionPersistencePath, 'utf8'));
    const stSpecs = extractModuleSpecifiers(fs.readFileSync(storeTypesPath, 'utf8'));

    const spImportsStoreTypes = spSpecs.filter((s) =>
      /(?:^@\/store(?:\/types)?$|\bstore\/types\b)/.test(s)
    );
    const stImportsSessionPersistence = stSpecs.filter((s) =>
      /\bSessionPersistence\b/.test(s) && !s.includes('SessionPersistenceTypes')
    );

    expect(spImportsStoreTypes).toEqual([]);
    expect(stImportsSessionPersistence).toEqual([]);
  });

  it('Guard 3: 100% symmetric zh-CN / en-US keysets in fallbackDictionary.ts and zero forbidden player-facing jargon', () => {
    const zhKeys = Object.keys(BUILTIN_FALLBACK_ZH).sort();
    const enKeys = Object.keys(BUILTIN_FALLBACK_EN).sort();
    expect(zhKeys.length).toBeGreaterThan(0);
    expect(zhKeys).toEqual(enKeys);

    const forbiddenTerms = ['simmaster://', 'IndexedDB', '旧版'] as const;
    const violations: string[] = [];

    for (const [locale, dict] of [
      ['zh-CN', BUILTIN_FALLBACK_ZH],
      ['en-US', BUILTIN_FALLBACK_EN],
    ] as const) {
      for (const [key, value] of Object.entries(dict)) {
        if (typeof value !== 'string' || value.trim().length === 0) {
          violations.push(`${locale}[${key}] is empty`);
          continue;
        }
        for (const term of forbiddenTerms) {
          if (value.includes(term)) {
            violations.push(`${locale}[${key}] contains forbidden term "${term}": ${value}`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('Guard 4: every MODULE.md across the entire repo is <= 40 lines', () => {
    const moduleDocs = walkFiles(REPO_ROOT, (full) => path.basename(full) === 'MODULE.md');
    expect(moduleDocs.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const docPath of moduleDocs) {
      const content = fs.readFileSync(docPath, 'utf8').replace(/\r\n/g, '\n').trimEnd();
      const lineCount = content.length === 0 ? 0 : content.split('\n').length;
      if (lineCount > 40) {
        const rel = path.relative(REPO_ROOT, docPath).replace(/\\/g, '/');
        violations.push(`${rel}: ${lineCount} lines (limit 40)`);
      }
    }

    expect(violations).toEqual([]);
  });

  it('Guard 5: zero obsolete dist-preview references remain in web/src/ or scripts/', () => {
    const forbiddenToken = ['dist', 'preview'].join('-');
    const targets = [
      ...walkFiles(WEB_SRC_DIR, (_full, rel) => !isTestFilePath(rel)),
      ...walkFiles(path.join(REPO_ROOT, 'scripts'), () => true),
    ];
    expect(targets.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of targets) {
      const content = fs.readFileSync(file, 'utf8');
      if (content.includes(forbiddenToken)) {
        const rel = path.relative(REPO_ROOT, file).replace(/\\/g, '/');
        violations.push(rel);
      }
    }

    expect(violations).toEqual([]);
  });

  it('Guard 6: strict cross-domain DAG across web/src/ with zero domain cycles or reverse layering edges', async () => {
    const dagModulePath = path.join(REPO_ROOT, 'scripts', 'check-web-dag.mjs');
    const { analyzeWebDomainDag } = (await import(
      /* @vite-ignore */ `file:///${dagModulePath.replace(/\\/g, '/')}`
    )) as {
      analyzeWebDomainDag: (webSrcDir?: string, repoRoot?: string) => {
        fileCount: number;
        domains: string[];
        runtimeSccs: string[][];
        allSccs: string[][];
        forbiddenViolations: string[];
        uiCommonViolations: string[];
      };
    };

    const result = analyzeWebDomainDag(WEB_SRC_DIR, REPO_ROOT);
    expect(result.fileCount).toBeGreaterThan(100);
    expect(result.runtimeSccs).toEqual([]);
    expect(result.allSccs).toEqual([]);
    expect(result.forbiddenViolations).toEqual([]);
    expect(result.uiCommonViolations).toEqual([]);
  }, 30_000);
});
