/**
 * Viewport-scoped immutable decode results. No Texture, BufferGeometry, material,
 * shader or device object crosses contexts. Sharing pending decodes also covers
 * a switch that supersedes another before the first decode completes.
 */
type Decoded = Uint8Array | ImageBitmap;

interface SharedBitmapState {
  bitmap: ImageBitmap;
  inPool: boolean;
  holders: number;
  closed: boolean;
}

const sharedBitmaps = new WeakMap<object, SharedBitmapState>();

function closeBitmapOnce(state: SharedBitmapState): void {
  if (state.closed) return;
  state.closed = true;
  try {
    state.bitmap.close();
  } catch { /* intentionally ignored: already-closed ImageBitmap */ }
}

export const isSharedBitmap = (image: object): boolean => sharedBitmaps.has(image);

export function retainSharedBitmap(image: object): void {
  const state = sharedBitmaps.get(image);
  if (state) state.holders += 1;
}

export function releaseSharedBitmap(image: object): void {
  const state = sharedBitmaps.get(image);
  if (!state) return;
  state.holders = Math.max(0, state.holders - 1);
  if (!state.inPool && state.holders === 0) closeBitmapOnce(state);
}

interface Entry {
  ready: Promise<Decoded>;
  bytes: number;
  bitmapState?: SharedBitmapState;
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
      if (!(value instanceof Uint8Array)) {
        const state: SharedBitmapState = { bitmap: value, inPool: true, holders: 0, closed: false };
        sharedBitmaps.set(value, state);
        entry.bitmapState = state;
      }
      entry.bytes = value instanceof Uint8Array ? value.byteLength : value.width * value.height * 4;
      this.bytes += entry.bytes;
      for (const [id, candidate] of this.entries) {
        if (this.bytes <= this.byteLimit) break;
        if (id === key || !candidate.bytes) continue;
        this.bytes -= candidate.bytes;
        this.entries.delete(id);
        if (candidate.bitmapState) {
          candidate.bitmapState.inPool = false;
          if (candidate.bitmapState.holders === 0) closeBitmapOnce(candidate.bitmapState);
        }
      }
    }, () => this.entries.delete(key));
    return entry.ready as Promise<T>;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.entries.values()) {
      if (entry.bitmapState) {
        entry.bitmapState.inPool = false;
        if (entry.bitmapState.holders === 0) closeBitmapOnce(entry.bitmapState);
      }
    }
    this.entries.clear();
    this.bytes = 0;
  }
}
