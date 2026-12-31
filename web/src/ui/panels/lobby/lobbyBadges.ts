const CRITICAL_TRANSPORT_ERROR_RE =
  /econnrefused|connection\s+refused|econnreset|connection\s+reset|failed\s+to\s+fetch|networkerror|network\s+request\s+failed|err_network|err_internet_disconnected|timeout|timed\s+out|etimedout|disconnected|websocket|socket.*closed|connection\s+closed|not\s+connected|no\s+room\s+transport|datachannel|ice.*fail|网络异常|网络连接|网络请求失败|连接超时|请求超时|连接已断开|无法连接|联机通道初始化失败|服务端暂时不可用/i;

/**
 * Classifies lobby action errors into semantic toast/alert levels:
 * - `'error'` (red) strictly for critical network/transport failures
 * - `'warning'` (yellow) for wrong password, locked rooms, validation & join rejections
 */
export function classifyLobbyActionErrorKind(err: unknown): 'warning' | 'error' {
  const raw =
    typeof err === 'string'
      ? err
      : err instanceof Error
        ? err.message
        : err &&
            typeof err === 'object' &&
            'message' in err &&
            typeof (err as { message?: unknown }).message === 'string'
          ? (err as { message: string }).message
          : '';
  return CRITICAL_TRANSPORT_ERROR_RE.test(raw) ? 'error' : 'warning';
}

export function formatArenaBadge(format: string, isEn: boolean): string {
  if (format === 'LAB') return isEn ? 'Flat' : '平地';
  return format;
}
