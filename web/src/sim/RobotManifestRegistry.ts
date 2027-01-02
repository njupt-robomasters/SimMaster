import { isRobotProfileId } from '@/contracts/RobotAssetPaths';
import { checkedManifest } from './robotZip/manifest';
import type { RobotManifest } from './types';

// Direct control and remote poses can start offline. Optional local files stay out of the bundle.
// Parse the same source text as a fetched ZIP, preserving signed zeros in mount normals.
const builtins = Object.entries(import.meta.glob<string>('../../../assets/robots/*/robot.json', {
  eager: true,
  import: 'default',
  query: '?raw',
})).map(([path, body]) => checkedManifest(JSON.parse(body), path.split('/').at(-2)!))
  .sort((a, b) => (a.sortOrder ?? Number.MAX_SAFE_INTEGER) - (b.sortOrder ?? Number.MAX_SAFE_INTEGER)
    || a.profileId.localeCompare(b.profileId, 'en'));

export function listBuiltinRobotManifests(): readonly RobotManifest[] {
  return structuredClone(builtins);
}

export class RobotManifestRegistry {
  private readonly manifests = new Map<string, RobotManifest>();
  private readonly warnedUnknownProfiles = new Set<string>();
  private readonly assetBaseUrl: string;

  constructor(assetBaseUrl = './assets') {
    this.assetBaseUrl = assetBaseUrl.replace(/\/+$/, '');
    for (const manifest of listBuiltinRobotManifests()) this.manifests.set(manifest.profileId, manifest);
  }

  register(manifest: RobotManifest): void {
    this.manifests.set(manifest.profileId, structuredClone(checkedManifest(manifest, manifest.profileId)));
  }

  getSync(profileId: string): RobotManifest {
    const found = this.manifests.get(profileId);
    if (found) return found;
    throw new Error(`Unknown robot manifest profile '${profileId}'.`);
  }

  /**
   * Explicit placeholder lookup ONLY for remote multiplayer peers whose custom vehicle
   * package has not been imported on this client. Never used for local vehicle activation.
   */
  getSyncOrFallback(profileId: string): RobotManifest {
    const found = this.manifests.get(profileId);
    if (found) return found;
    const first = this.manifests.values().next().value;
    if (!first) {
      throw new Error(`No robot manifests registered; requested '${profileId}'.`);
    }
    if (!this.warnedUnknownProfiles.has(profileId)) {
      this.warnedUnknownProfiles.add(profileId);
      console.warn(
        `[RobotManifestRegistry] Remote profile '${profileId}' is not registered locally; using placeholder '${first.profileId}'.`,
      );
    }
    return first;
  }

  has(profileId: string): boolean {
    return this.manifests.has(profileId);
  }

  listProfileIds(): string[] {
    return Array.from(this.manifests.keys());
  }

  async resolve(profileId: string): Promise<RobotManifest> {
    if (!isRobotProfileId(profileId)) throw new Error('Invalid robot profileId.');
    const known = this.manifests.get(profileId);
    if (known) return known;
    if (typeof fetch === 'function') {
      const url = `${this.assetBaseUrl}/robots/${encodeURIComponent(profileId)}/robot.json`;
      const response = await fetch(url).catch(() => undefined);
      if (response?.ok) {
        const manifest = checkedManifest(await response.json(), profileId);
        this.manifests.set(profileId, manifest);
        return manifest;
      }
    }
    throw new Error(`Robot manifest '${profileId}' could not be resolved.`);
  }
}
