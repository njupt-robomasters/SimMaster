import type { EngineRenderConfigurePayload, RenderStatus } from '@/contracts';
import type { SimMasterDesktopBridge } from '@/contracts/DesktopBridge';

export type NativeRenderWarning = 'adapter' | 'ray' | 'shm' | 'video';

/** One host binding per canvas. Only the runtime knows about leases, assets and the app store. */
export interface NativeRenderHost {
  bridge?: SimMasterDesktopBridge;
  /** Each process reads one immutable asset root for its entire lifetime. */
  readonly assetsCurrent: boolean;
  launch(request: EngineRenderConfigurePayload): Promise<WebSocket>;
  publish(status: RenderStatus): void;
  warn(kind: NativeRenderWarning, detail: string): void;
}

export type NativeRenderHostFactory = (lifetime: AbortController) => NativeRenderHost;

let factory: NativeRenderHostFactory | undefined;

export function bindNativeRenderHost(create: NativeRenderHostFactory): () => void {
  factory = create;
  return () => {
    if (factory === create) factory = undefined;
  };
}

export function createNativeRenderHost(lifetime: AbortController): NativeRenderHost {
  if (!factory) throw new Error('Native rendering requires a connected engine.');
  return factory(lifetime);
}
