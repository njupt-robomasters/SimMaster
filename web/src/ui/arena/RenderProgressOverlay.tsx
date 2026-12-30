import { createPortal } from 'react-dom';
import { AssetLoadingOverlay } from '@/assets';
import { resolveLanguagePreference } from '@/i18n';
import { useAppStore } from '@/store';
import { useBottomOverlayInset } from '@/ui/common/useBottomOverlayInset';
import type { RenderProgress } from '@/app/runtime/ViewportHandoff';

const phaseLabels = {
  init: ['初始化渲染器', 'Initializing renderer'],
  decode: ['解码场景', 'Decoding scene'],
  compile: ['编译着色器', 'Compiling shaders'],
  present: ['等待首帧', 'Waiting for first frame'],
  recover: ['恢复画面', 'Restoring display'],
  quality: ['应用画质', 'Applying graphics settings'],
} as const;

export function RenderProgressOverlay({ progress }: { progress: RenderProgress }) {
  const language = useAppStore(state => state.language);
  const nativeStarting = useAppStore(state => state.renderStarting);
  const retry = useAppStore(state => state.rebuildRenderContext);
  const inset = useBottomOverlayInset('progress');
  if (nativeStarting && progress.id === 'render-shm') return null;
  const en = resolveLanguagePreference(language) === 'en-US';
  const label = phaseLabels[progress.phase][en ? 1 : 0];
  const engine = progress.id === 'render-shm' ? (en ? 'Ray tracing' : '光追渲染器')
    : progress.id === 'three-webgl2' ? 'WebGL2' : 'WebGPU';
  return createPortal(
    <AssetLoadingOverlay
      className={`${inset} ${progress.error ? '' : 'pointer-events-none'}`}
      progress={{
        phaseLabel: label + ' · ' + engine, percent: progress.percent, error: progress.error ?? null,
        isBlocking: false, canCancel: false, bundleId: '', currentFile: '',
        downloadedBytes: 0, totalBytes: 0, speedBytesPerSec: 0,
        cachedFileCount: 0, totalFileCount: 0, updatedFileCount: 0,
      }}
      onRetry={progress.error ? retry : undefined}
    />,
    document.body,
  );
}
