import type { AssetFileEntry, AssetManifest } from '@/contracts';
import { isRobotBodyPath, isRobotLocalPath, isRobotProfileId, LOCAL_ECU_PATH } from '@/contracts/RobotAssetPaths';
import { AssetIntegrityError, validateEntry } from './assetIntegrity';
import { normalizeAssetPath } from './format';

const SHARED_ROBOT_ASSET = /^robots\/shared\/(?:armor-module\.glb|armor-matrix\.png|rear-led\.glb|(?:drivers|controllers)\/[\w-][\w.-]*\.js)$/;

/** Each optional ECU has a single owner and a one-way dependency on its own body. */
function checkRobotLayers(
  manifest: AssetManifest,
  filesByPath: ReadonlyMap<string, AssetFileEntry>,
  filesByBundle: ReadonlyMap<string, readonly AssetFileEntry[]>,
): void {
  for (const bundle of Object.values(manifest.bundles)) {
    if (bundle.dependencies.some(id => manifest.bundles[id]?.kind === 'robot-local')) {
      throw new AssetIntegrityError('Unexpected dependency on local robot assets: ' + bundle.id);
    }
    const files = filesByBundle.get(bundle.id)!;
    if (bundle.kind !== 'robot-local') {
      if (files.some(file => {
        if (file.path.startsWith('robots/shared/')) {
          return bundle.id !== 'core' || !SHARED_ROBOT_ASSET.test(file.path);
        }
        const path = file.path.match(/^robots\/[^/]+\/(.+)$/)?.[1];
        return path !== undefined && !isRobotBodyPath(path);
      })) {
        throw new AssetIntegrityError('Local robot assets in shared bundle: ' + bundle.id);
      }
      continue;
    }
    const profile = files[0]?.path.split('/', 2)[1];
    const root = 'robots/' + profile + '/';
    const body = filesByPath.get(root + 'robot.json');
    const controllerOnly = files.length === 1 && files[0].path === root + 'local/controller.js';
    if (!isRobotProfileId(profile) || !body || manifest.bundles[body.bundleId].kind !== 'robot' ||
        bundle.dependencies.length !== 1 || bundle.dependencies[0] !== body.bundleId ||
        (!controllerOnly && filesByPath.get(root + LOCAL_ECU_PATH)?.bundleId !== bundle.id) || bundle.stage !== 2 ||
        files.some(file => !file.path.startsWith(root) || !isRobotLocalPath(file.path.slice(root.length)) ||
          file.stage !== bundle.stage)) {
      throw new AssetIntegrityError('Invalid local robot bundle: ' + bundle.id);
    }
  }
}

export function robotLocalAssets(manifest: AssetManifest, profileId: string) {
  const root = 'robots/' + profileId + '/';
  const ecu = manifest.files.find(file => file.path === root + LOCAL_ECU_PATH);
  if (!ecu || manifest.bundles[ecu.bundleId]?.kind !== 'robot-local') return;
  const body = manifest.files.find(file => file.path === root + 'robot.json');
  if (body) return { body, ecu, key: body.sha256 + ':' + ecu.sha256 };
}

export function resolveDependencies(manifest: AssetManifest, bundleIds: readonly string[]): string[] {
  const ordered: string[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();

  const visit = (id: string) => {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new AssetIntegrityError('Circular bundle dependency: ' + id);
    const bundle = manifest.bundles[id];
    if (!bundle || bundle.id !== id) throw new AssetIntegrityError('Unknown asset bundle: ' + id);
    visiting.add(id);
    for (const dep of bundle.dependencies) visit(dep);
    visiting.delete(id);
    visited.add(id);
    ordered.push(id);
  };

  for (const id of bundleIds) visit(id);
  return ordered;
}

/** Validate the entire directory before deciding which cached paths have been retired. */
export function indexManifest(manifest: AssetManifest) {
  if (!manifest || manifest.schemaVersion !== 1 || !Array.isArray(manifest.files) || !manifest.files.length ||
      !manifest.bundles || !Number.isSafeInteger(manifest.maxSingleFileBytes) || manifest.maxSingleFileBytes <= 0) {
    throw new AssetIntegrityError('Invalid asset manifest format');
  }
  const filesByPath = new Map<string, AssetFileEntry>();
  const filesByBundle = new Map<string, AssetFileEntry[]>();
  const bundles = Object.entries(manifest.bundles);
  for (const [id, bundle] of bundles) {
    if (!id || bundle?.id !== id || !Array.isArray(bundle.dependencies)) {
      throw new AssetIntegrityError('Invalid bundle: ' + id);
    }
    filesByBundle.set(id, []);
  }
  let totalBytes = 0;
  for (const raw of manifest.files) {
    validateEntry(raw, manifest.maxSingleFileBytes);
    const path = normalizeAssetPath(raw.path);
    if (!path || path === 'manifest.json' || filesByPath.has(path)) {
      throw new AssetIntegrityError('Invalid asset path: ' + path);
    }
    const files = filesByBundle.get(raw.bundleId);
    if (!files) throw new AssetIntegrityError('Unknown asset bundle: ' + raw.bundleId);
    const entry = { ...raw, path };
    filesByPath.set(path, entry);
    files.push(entry);
    totalBytes += entry.sizeBytes;
  }
  if (manifest.totalBytes !== totalBytes) throw new AssetIntegrityError('Invalid manifest byte count');
  for (const [id, bundle] of bundles) {
    const files = filesByBundle.get(id)!;
    if (bundle.fileCount !== files.length || bundle.totalBytes !== files.reduce((n, file) => n + file.sizeBytes, 0)) {
      throw new AssetIntegrityError('Incomplete asset bundle: ' + id);
    }
  }
  resolveDependencies(manifest, Object.keys(manifest.bundles));
  checkRobotLayers(manifest, filesByPath, filesByBundle);
  for (const key of ['arenas', 'venues'] as const) {
    const entries = manifest[key];
    if (entries === undefined) continue;
    if (!Array.isArray(entries)) throw new AssetIntegrityError('Invalid scene catalog: ' + key);
    const ids = new Set<string>();
    for (const entry of entries) {
      if (!entry || typeof entry.id !== 'string' || !entry.id || ids.has(entry.id)) {
        throw new AssetIntegrityError('Invalid scene id in ' + key);
      }
      ids.add(entry.id);
      if ((key === 'arenas' || entry.assetPath !== undefined) && !filesByPath.has(entry.assetPath ?? '')) {
        throw new AssetIntegrityError('Unknown scene asset: ' + entry.assetPath);
      }
      if ('envPath' in entry && entry.envPath !== undefined && !filesByPath.has(entry.envPath)) {
        throw new AssetIntegrityError('Unknown environment asset: ' + entry.envPath);
      }
    }
  }
  return { filesByPath, filesByBundle };
}
