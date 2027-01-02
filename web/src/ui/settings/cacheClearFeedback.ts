import { formatClearCacheFeedback, type ClearWebCachesResult } from '@/identity';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import type { ToastKind } from '@/store/types';

export interface ClearCacheUiOutcome {
  kind: ToastKind;
  message: string;
  shouldReload: boolean;
}

const CACHE_RELOAD_DELAY_MS = 650;
let pendingCacheReloadTimer: number | null = null;

/**
 * Evaluates web + desktop cache clear results so failures, locked files, or
 * desktop restart-required states are reported accurately without forcing an
 * automatic reload that would swallow the error or warning toast.
 */
export function resolveClearCacheOutcome(
  result: ClearWebCachesResult,
  t: (key: string, ...args: Array<string | number>) => string,
  isEn: boolean,
): ClearCacheUiOutcome {
  const desktop = result.desktopResult;
  if (desktop) {
    if (desktop.lockedFilesCount > 0) {
      const feedback = formatClearCacheFeedback(result, t);
      return {
        kind: feedback.kind,
        message: feedback.message,
        shouldReload: false,
      };
    }
    if (!desktop.ok) {
      const rawError = typeof desktop.error === 'string' && desktop.error.trim()
        ? desktop.error.trim()
        : null;
      const detail = rawError
        ? (isEn ? rawError : localizeRuntimeError(rawError, rawError))
        : null;
      return {
        kind: 'error',
        message: detail
          ? (isEn ? `Failed to clear desktop cache: ${detail}` : `清理桌面端缓存失败：${detail}`)
          : (isEn ? 'Failed to clear desktop cache; please try again or restart.' : '清理桌面端缓存失败，请重试或重启客户端。'),
        shouldReload: false,
      };
    }
    if (desktop.restartRequired) {
      return {
        kind: 'warning',
        message: isEn
          ? 'Caches cleared, but a restart is required to finish releasing desktop cache files.'
          : '缓存已清理，但需要重启桌面端以完成残留缓存文件释放。',
        shouldReload: false,
      };
    }
  }
  const feedback = formatClearCacheFeedback(result, t);
  return {
    kind: feedback.kind,
    message: feedback.message,
    shouldReload: true,
  };
}

/**
 * Schedules the post-clear page reload at module scope so switching tabs or closing
 * the settings modal within 650ms never cancels a valid reload and leaves stale memory state.
 */
export function schedulePostClearCacheReload(
  delayMs = CACHE_RELOAD_DELAY_MS,
  reloadFn?: () => void,
): void {
  if (typeof window === 'undefined') return;
  if (pendingCacheReloadTimer !== null) {
    window.clearTimeout(pendingCacheReloadTimer);
    pendingCacheReloadTimer = null;
  }
  pendingCacheReloadTimer = window.setTimeout(() => {
    pendingCacheReloadTimer = null;
    try {
      if (reloadFn) {
        reloadFn();
      } else {
        window.location.reload();
      }
    } catch {
      // Ignore reload errors in non-browser environments
    }
  }, delayMs);
}

/** Exposed for unit tests to reset scheduled reload state between cases. */
export function cancelPendingPostClearCacheReloadForTest(): void {
  if (typeof window !== 'undefined' && pendingCacheReloadTimer !== null) {
    window.clearTimeout(pendingCacheReloadTimer);
  }
  pendingCacheReloadTimer = null;
}
