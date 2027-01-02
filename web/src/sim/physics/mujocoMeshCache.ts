import { bytesToHex, sha256Sync, utf8ToBytes } from '@/contracts/cryptoPrimitives';
import type { WorkerLoadSceneRequest } from './mujocoWorkerTypes';

// MuJoCo keeps compiled meshes by path even after MEMFS unlink. Its WASM binding
// exposes no cache eviction API. Limit distinct asset sets and their source bytes
// per module. A single larger package can still load and reuse its own module.
const MAX_MESH_SETS = 8;
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;

export class MujocoMeshCache {
  private readonly keys = new Set<string>();
  private sourceBytes = 0;

  reserve(meshes: WorkerLoadSceneRequest['collisionMeshes']) {
    const files = meshes.map(({ relativePath, bytes }) => [
      relativePath, bytesToHex(sha256Sync(new Uint8Array(bytes))),
    ]);
    files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const key = bytesToHex(sha256Sync(utf8ToBytes(JSON.stringify(files))));
    const sceneDir = '/working/scene_' + key;
    if (this.keys.has(key) || !meshes.length) return { sceneDir, replaceModule: false };

    const bytes = meshes.reduce((sum, mesh) => sum + mesh.bytes.byteLength, 0);
    const replaceModule = this.keys.size >= MAX_MESH_SETS ||
      (this.keys.size > 0 && this.sourceBytes + bytes > MAX_SOURCE_BYTES);
    if (replaceModule) {
      this.keys.clear();
      this.sourceBytes = 0;
    }
    this.keys.add(key);
    this.sourceBytes += bytes;
    return { sceneDir, replaceModule };
  }
}
