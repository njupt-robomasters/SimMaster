import type { AssetManager } from '@/assets';
import { robotLocalAssets } from '@/assets/manifestIndex';
import type { AssetFileEntry, AssetManifest } from '@/contracts';
import { readEcuManifest } from '@/sim/ecuManifest';
import { checkedManifest } from '@/sim/robotZip/manifest';
import { useAppStore } from '@/store';

/** Discover availability without reading ECU files. An imported body always shadows the entire official robot. */
export function syncRobotLocalCatalog(manifest: AssetManifest): void {
  const state = useAppStore.getState();
  const next = state.robotCatalog.map(robot => {
    if (robot.isCustomImported) return robot;
    const localAssetKey = robotLocalAssets(manifest, robot.profileId)?.key ?? null;
    return localAssetKey === robot.localAssetKey ? robot : { ...robot, localAssetKey, local: undefined };
  });
  if (next.some((robot, i) => robot !== state.robotCatalog[i])) state.setRobotCatalog(next);
}

/** Read only the active driver's controls. Engine synchronization separately requests missing ELF digests. */
export async function prepareRobotLocalMetadata(
  assets: AssetManager, profileId: string, signal: AbortSignal,
): Promise<void> {
  const manifest = assets.getManifest();
  const files = manifest && robotLocalAssets(manifest, profileId);
  if (!files) throw new Error('Missing local robot package: ' + profileId);
  const entry = useAppStore.getState().robotCatalog.find(robot => robot.profileId === profileId);
  if (entry?.local && entry.localAssetKey === files.key) return;

  const read = async (file: AssetFileEntry): Promise<Record<string, unknown>> => {
    const blob = await assets.getEngineBlob([file], signal);
    return JSON.parse(await blob.text());
  };
  const [config, robot] = await Promise.all([read(files.ecu), read(files.body)]);
  signal.throwIfAborted();
  if (manifest !== assets.getManifest()) throw new Error('Asset manifest changed');
  const local = readEcuManifest(config, { manifest: checkedManifest(robot, profileId) });
  const state = useAppStore.getState();
  if (!entry || entry.isCustomImported || !state.robotCatalog.includes(entry)) return;
  state.setRobotCatalog(state.robotCatalog.map(item => item === entry ? { ...item, local } : item));
}
