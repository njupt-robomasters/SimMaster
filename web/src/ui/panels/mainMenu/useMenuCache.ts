import { useEffect, useRef, useState } from 'react';
import { assetManager } from '@/assets';
import { useI18n } from '@/i18n';
import { formatClearCacheFeedback } from '@/identity';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { useAppStore } from '@/store';

export function useMenuCache() {
  const { t } = useI18n();
  const pushToast = useAppStore((s) => s.pushToast);
  const commands = useAppStore((s) => s.commands);
  const clearNonIdentityWebCaches = useAppStore((s) => s.clearNonIdentityWebCaches);
  const [phase, setPhase] = useState<'idle' | 'confirming' | 'clearing'>('idle');
  const reloadTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (reloadTimerRef.current !== null) {
        window.clearTimeout(reloadTimerRef.current);
        reloadTimerRef.current = null;
      }
    };
  }, []);

  async function confirm() {
    setPhase('clearing');
    try {
      const result = await clearNonIdentityWebCaches({
        beforeClear: () => commands.clearAssetCache?.(),
        reload: false,
      });
      const refreshedSummary = await assetManager.getCacheSummary().catch(() => null);
      useAppStore.getState().setAssetCacheSummary(refreshedSummary);
      const feedback = formatClearCacheFeedback(result, t);
      pushToast(feedback.kind, feedback.message, 3200, 'asset:cache');
      if (reloadTimerRef.current !== null) {
        window.clearTimeout(reloadTimerRef.current);
      }
      reloadTimerRef.current = window.setTimeout(() => {
        reloadTimerRef.current = null;
        try {
          window.location.reload();
        } catch {
          // Ignore reload error in non-browser environments
        }
      }, 650);
    } catch (err) {
      pushToast('error', localizeRuntimeError(err, '清理缓存失败，请稍后重试'));
    } finally {
      setPhase('idle');
    }
  }

  return {
    phase, confirm,
    request: () => setPhase('confirming'),
    cancel: () => setPhase('idle'),
  };
}
