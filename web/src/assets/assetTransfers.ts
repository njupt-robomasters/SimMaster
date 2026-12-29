import type { AssetFileEntry } from '@/contracts';
import { sameAssetContent } from './assetIntegrity';

type Progress = (delta: number) => void;
type Download = (signal: AbortSignal, onChunk: Progress) => Promise<Blob>;

interface Transfer {
  entry: AssetFileEntry;
  controller: AbortController;
  listeners: Set<Progress>;
  received: number;
  result: Promise<Blob>;
}

/** A preview or music player can start reading the same file as a bundle download.
 * Share the verified write, and stop the network request when the last reader cancels. */
export class AssetTransfers {
  private readonly watchers = new Map<string, Set<(received: number, total: number) => void>>();

  watch(path: string, observer: (received: number, total: number) => void): () => void {
    const group = this.watchers.get(path) ?? new Set();
    group.add(observer);
    this.watchers.set(path, group);
    const current = this.active.get(path);
    if (current) observer(current.received, current.entry.sizeBytes);
    return () => {
      if (group.delete(observer) && !group.size) this.watchers.delete(path);
    };
  }

  private readonly active = new Map<string, Transfer>();

  /** Reserve only matching, already active requests while the next bundle queues its workers. */
  retain(entries: readonly AssetFileEntry[]): () => void {
    const held: Transfer[] = [];
    const reader = () => {};
    for (const entry of entries) {
      const transfer = this.active.get(entry.path);
      if (!transfer || transfer.controller.signal.aborted || !sameAssetContent(transfer.entry, entry)) continue;
      transfer.listeners.add(reader);
      held.push(transfer);
    }
    return () => {
      for (const transfer of held) {
        transfer.listeners.delete(reader);
        if (!transfer.listeners.size && this.active.get(transfer.entry.path) === transfer) {
          transfer.controller.abort();
        }
      }
    };
  }

  async get(entry: AssetFileEntry, signal: AbortSignal, download: Download, onChunk?: Progress): Promise<Blob> {
    signal.throwIfAborted();
    const existing = this.active.get(entry.path);
    const transfer = existing && !existing.controller.signal.aborted && sameAssetContent(existing.entry, entry)
      ? existing : this.start(entry, download);
    const listener = (delta: number) => onChunk?.(delta);
    transfer.listeners.add(listener);
    return new Promise<Blob>((resolve, reject) => {
      const cancel = () => {
        transfer.listeners.delete(listener);
        if (!transfer.listeners.size) transfer.controller.abort();
        reject(signal.reason);
      };
      signal.addEventListener('abort', cancel, { once: true });
      transfer.result.then(resolve, reject).finally(() => {
        signal.removeEventListener('abort', cancel);
        transfer.listeners.delete(listener);
      });
      if (transfer.received) listener(transfer.received);
    });
  }

  private start(entry: AssetFileEntry, download: Download): Transfer {
    const controller = new AbortController();
    const listeners = new Set<Progress>();
    const transfer: Transfer = {
      entry, controller, listeners, received: 0,
      result: Promise.resolve().then(() => download(controller.signal, (delta) => {
        transfer.received += delta;
        if (this.active.get(entry.path) === transfer) {
          this.watchers.get(entry.path)?.forEach((notify) => notify(transfer.received, entry.sizeBytes));
        }
        for (const listener of listeners) listener(delta);
      })).finally(() => {
        if (this.active.get(entry.path) === transfer) this.active.delete(entry.path);
      }),
    };
    this.active.set(entry.path, transfer);
    return transfer;
  }
}
