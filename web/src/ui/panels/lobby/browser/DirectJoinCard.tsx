import { useState, type KeyboardEvent } from 'react';
import { useI18n } from '@/i18n';
import { parseRoomShareCode } from '@/net/multiplayer/roomShareAndDirectory';
import { ChamferPanel, TacticalButton } from '@/ui/common';

/**
 * Resolves a 6-digit room code (or transparently pasted `#123456`, `SMROOM-...`, or invite URL)
 * into a join token accepted by `UnifiedMultiplayerManager.joinRoomByCode`.
 */
export function resolveDirectRoomCodeInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const digitsMatch = trimmed.match(/^#?(\d{6})$/);
  if (digitsMatch) return digitsMatch[1];
  if (parseRoomShareCode(trimmed)) return trimmed;
  try {
    const parsedUrl = new URL(trimmed);
    const param =
      parsedUrl.searchParams.get('room') ??
      parsedUrl.searchParams.get('roomCode') ??
      parsedUrl.searchParams.get('code');
    if (param) {
      const clean = param.trim();
      if (/^\d{6}$/.test(clean) || parseRoomShareCode(clean)) return clean;
    }
  } catch { /* intentionally ignored: not a URL */ }
  return null;
}

function roomCodeDraft(raw: string) {
  return /^[\d\s#]*$/.test(raw) ? raw.replace(/\D/g, '').slice(0, 6) : raw.trim();
}

interface DirectJoinCardProps {
  busy: boolean;
  connecting: boolean;
  onJoin: (code: string, password?: string) => void;
}

export function DirectJoinCard({ busy, connecting, onJoin }: DirectJoinCardProps) {
  const isEn = useI18n().language === 'en-US';
  const [quickCode, setQuickCode] = useState('');
  const [quickPassword, setQuickPassword] = useState('');
  const resolvedQuickCode = resolveDirectRoomCodeInput(quickCode);

  function join() {
    if (busy || !resolvedQuickCode) return;
    onJoin(resolvedQuickCode, quickPassword || undefined);
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') join();
  }

  return (
    <ChamferPanel
      accent="cyan"
      showBrackets
      cutSize={12}
      surfaceColor="rgba(13, 20, 32, 0.82)"
      className="min-h-0 flex flex-col self-start w-full"
      bodyClassName="sm-direct-join-fields p-5 space-y-3.5"
    >
      <div className="shrink-0 flex items-center justify-between gap-3 pb-2.5 border-b border-[#253952]/80">
        <span className="text-[14px] font-bold text-[#F1F6FC] truncate">
          {isEn ? 'Join by Room Code' : '房间号直连'}
        </span>
      </div>

      <div className="space-y-1">
        <label className="block text-[11.5px] text-[#9BB0C9]">
          {isEn ? '6-Digit Room Code' : '6 位房间号'}
        </label>
        <input
          type="text"
          data-lobby-room-code-input
          value={quickCode}
          onChange={(e) => setQuickCode(roomCodeDraft(e.target.value))}
          onKeyDown={onKeyDown}
          placeholder={isEn ? 'e.g. 482916' : '如 482916'}
          className="sm-input w-full sm-mono tracking-[0.22em]"
        />
      </div>

      <div className="space-y-1">
        <label className="block text-[11.5px] text-[#9BB0C9]">
          {isEn ? 'Room Password (Optional)' : '房间密码（可选）'}
        </label>
        <input
          type="password"
          data-lobby-room-password-input
          value={quickPassword}
          onChange={(e) => setQuickPassword(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={isEn ? 'Leave blank if open' : '公开房间留空即可'}
          className="sm-input w-full"
        />
      </div>

      <TacticalButton
        variant="primary"
        size="md"
        className="w-full"
        loading={connecting}
        data-lobby-join-code-btn
        disabled={!resolvedQuickCode || busy}
        onClick={join}
      >
        {connecting
          ? isEn
            ? 'Connecting…'
            : '连接中…'
          : isEn
            ? 'Connect & Enter Match'
            : '连接并进入赛场'}
      </TacticalButton>
    </ChamferPanel>
  );
}
