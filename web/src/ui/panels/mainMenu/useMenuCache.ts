import { useState } from 'react';
import { assetManager } from '@/assets';
import { useI18n } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { useAppStore } from '@/store';
import {
  resolveClearCacheOutcome,
  schedulePostClearCacheReload,
} from '@/ui/settings/cacheClearFeedback';

export function useMenuCache() {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';
  const pushToast = useAppStore((s) => s.pushToast);
  const commands = useAppStore((s) => s.commands);
  const clearNonIdentityWebCaches = useAppStore((s) => s.clearNonIdentityWebCaches);
  const [phase, setPhase] = useState<'idle' | 'confirming' | 'clearing'>('idle');

  async function confirm() {
    setPhase('clearing');
    try {
      const result = await clearNonIdentityWebCaches({
        beforeClear: () => commands.clearAssetCache?.(),
        reload: false,
      });
      const refreshedSummary = await assetManager.getCacheSummary().catch(() => null);
      useAppStore.getState().setAssetCacheSummary(refreshedSummary);
      const outcome = resolveClearCacheOutcome(result, t, isEn);
      pushToast(outcome.kind, outcome.message, outcome.shouldReload ? 3200 : 4800, 'asset:cache');
      if (outcome.shouldReload) {
        schedulePostClearCacheReload();
      }
    } catch (err) {
      pushToast('error', localizeRuntimeError(err, t('web.cache.clearFailed'), language));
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
