/**
 * Viewport-scoped immutable decode results. No Texture, BufferGeometry, material,
 * shader or device object crosses contexts. Sharing pending decodes also covers
 * a switch that supersedes another before the first decode completes.
 */
type Decoded = Uint8Array | ImageBitmap;
const sharedBitmaps = new WeakSet<object>();
export const isSharedBitmap = (image: object): boolean => sharedBitmaps.has(image);
interface Entry {
  ready: Promise<Decoded>;
  bytes: number;
}

export class DecodedAssetPool {
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;
  private disposed = false;

  constructor(private readonly byteLimit = 384 * 1024 * 1024) {}

  geometry(hash: string, decode: () => Promise<Uint8Array>): Promise<Uint8Array> {
    return this.acquire('mesh:' + hash, decode);
  }

  image(hash: string, decode: () => Promise<ImageBitmap>): Promise<ImageBitmap> {
    return this.acquire('image:' + hash, decode);
  }

  private acquire<T extends Decoded>(key: string, decode: () => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new Error('Viewport disposed'));
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit.ready as Promise<T>;
    }
    const entry: Entry = { ready: decode(), bytes: 0 };
    this.entries.set(key, entry);
    void entry.ready.then(value => {
      if (this.disposed) {
        if (!(value instanceof Uint8Array)) value.close();
        return;
      }
      if (!(value instanceof Uint8Array)) sharedBitmaps.add(value);
      entry.bytes = value instanceof Uint8Array ? value.byteLength : value.width * value.height * 4;
      this.bytes += entry.bytes;
      // Drop only the cache's reference. A live renderer may still own a view
      // of these bytes or use the bitmap to recreate a texture after a resize.
      for (const [id, candidate] of this.entries) {
        if (this.bytes <= this.byteLimit) break;
        if (!candidate.bytes) continue;
        this.bytes -= candidate.bytes;
        this.entries.delete(id);
      }
    }, () => this.entries.delete(key));
    return entry.ready as Promise<T>;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [key, entry] of this.entries) {
      if (key.startsWith('image:') && entry.bytes) {
        void entry.ready.then(value => (value as ImageBitmap).close());
      }
    }
    this.entries.clear();
    this.bytes = 0;
  }
}
