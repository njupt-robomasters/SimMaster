import { copyTextToClipboard } from '@/ui/common/clipboard';

/** The async Clipboard API is unavailable on plain HTTP LAN origins. */
export function copyRoomText(text: string): Promise<void> {
  return copyTextToClipboard(text);
}
