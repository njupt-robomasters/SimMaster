import { createPortal } from 'react-dom';
import { AssetLoadingOverlay } from '@/assets';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { useBottomOverlayInset } from '@/ui/common/useBottomOverlayInset';
import type { RenderProgress } from '@/app/runtime/ViewportHandoff';

const PHASE_KEYS: Record<RenderProgress['phase'], string> = {
  init: 'web.renderProgress.init',
  decode: 'web.renderProgress.decode',
  compile: 'web.renderProgress.compile',
  present: 'web.renderProgress.present',
  recover: 'web.renderProgress.recover',
  quality: 'web.renderProgress.quality',
};

export function RenderProgressOverlay({ progress }: { progress: RenderProgress }) {
  const { t } = useI18n();
  const nativeStarting = useAppStore(state => state.renderStarting);
  const retry = useAppStore(state => state.rebuildRenderContext);
  const inset = useBottomOverlayInset('progress');
  if (nativeStarting && progress.id === 'render-shm') return null;
  const label = t(PHASE_KEYS[progress.phase]);
  const engine = progress.id === 'render-shm' ? t('web.graphics.renderNative')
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
