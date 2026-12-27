import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { McuBoardTelemetry } from '@/contracts';
import { useI18n, type I18nContextValue } from '@/i18n';
import { TacticalToggleSwitch } from './arenaTheme';

export interface McuBoardCardProps {
  board: McuBoardTelemetry;
  isStarting?: boolean;
  disabled?: boolean;
  activeFlashBoardId: string | null;
  elfPathDraft: string;
  onElfPathChange: (v: string) => void;
  onToggleFlashDrawer: (boardId: string) => void;
  onPickElfFile: (boardId: string) => void;
  onSubmitFlashElf: (boardId: string) => void;
  onResetBoard: (boardId: string) => void;
  onRestoreFirmware: (boardId: string) => void;
  onClearStorage: (boardId: string) => void;
  onToggleGdb?: (boardId: string, enabled: boolean) => void;
}

type ConfirmAction = 'restore' | 'clear';

const CONFIRM_WINDOW_MS = 4000;

function getBoardSortRank(board: Pick<McuBoardTelemetry, 'boardId' | 'boardName'>): number {
  const id = (board.boardId || '').trim().toLowerCase();
  const name = (board.boardName || '').trim().toLowerCase();
  if (
    id === 'up' ||
    id === 'upper' ||
    id === 'gimbal' ||
    id === 'turret' ||
    id.includes('upper') ||
    id.includes('gimbal') ||
    id.includes('turret') ||
    name.includes('上板') ||
    name.includes('upper') ||
    name.includes('gimbal') ||
    name.includes('turret')
  ) {
    return 0;
  }
  if (
    id === 'down' ||
    id === 'lower' ||
    id === 'chassis' ||
    id === 'base' ||
    id.includes('lower') ||
    id.includes('chassis') ||
    id.includes('base') ||
    name.includes('下板') ||
    name.includes('lower') ||
    name.includes('chassis') ||
    name.includes('base')
  ) {
    return 1;
  }
  return 2;
}

/**
 * Sorts MCU boards so Upper Board (上板: up/upper/gimbal/turret) ALWAYS appears before
 * Lower Board (下板: down/lower/chassis/base), preserving relative order for other boards.
 */
export function sortMcuBoardsUpperFirst(
  boards: readonly McuBoardTelemetry[],
): McuBoardTelemetry[] {
  if (boards.length <= 1) return [...boards];
  return boards
    .map((board, idx) => ({ board, idx, rank: getBoardSortRank(board) }))
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map((entry) => entry.board);
}

export function formatMcuBoardName(
  board: Pick<McuBoardTelemetry, 'boardId' | 'boardName'>,
  t: I18nContextValue['t'],
): string {
  const id = (board.boardId || '').trim().toLowerCase();
  const name = (board.boardName || '').trim();
  const lowerName = name.toLowerCase();
  if (
    id === 'up' ||
    id === 'upper' ||
    id === 'gimbal' ||
    id === 'turret' ||
    lowerName === 'up' ||
    lowerName === 'upper' ||
    lowerName === 'upper board' ||
    lowerName === 'gimbal' ||
    lowerName === 'gimbal board' ||
    lowerName === 'turret' ||
    lowerName === 'turret board'
  ) {
    return t('roomModels.UpperBoard');
  }
  if (
    id === 'down' ||
    id === 'lower' ||
    id === 'chassis' ||
    id === 'base' ||
    lowerName === 'down' ||
    lowerName === 'lower' ||
    lowerName === 'lower board' ||
    lowerName === 'chassis' ||
    lowerName === 'chassis board' ||
    lowerName === 'base' ||
    lowerName === 'base board'
  ) {
    return t('roomModels.LowerBoard');
  }
  if (id === 'main' || lowerName === 'main' || lowerName === 'main board') {
    return t('roomModels.MainBoard');
  }
  return name || board.boardId;
}

export function formatMcuBoardType(rawType: string | null | undefined, t: I18nContextValue['t']): string {
  const trimmed = (rawType ?? '').trim();
  if (!trimmed) return '';
  const normalized = trimmed.toLowerCase().replace(/[\s-]+/g, '_');
  if (normalized === 'c_board' || normalized === 'cboard' || normalized === 'robomaster_c_board') {
    return t('roomModels.TypeC');
  }
  if (normalized === 'dm_mc02' || normalized === 'dmmc02') {
    return 'DM-MC02';
  }
  return trimmed.replace(/\bc[_ -]?board\b/gi, t('roomModels.TypeC'));
}

/**
 * Formats microsecond MCU uptime into `HH:MM:SS` matching native `McuTelemetryTracker.FormatUptime`.
 */
export function formatBoardUptime(uptimeUs: number): string {
  if (!Number.isFinite(uptimeUs) || uptimeUs <= 0) return '00:00:00';
  const totalSeconds = Math.floor(uptimeUs / 1_000_000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/**
 * 1:1 native SimMaster `McuBoardCard`:
 * - Clean 4-column board header (boardName · role, firmware source, HH:MM:SS uptime, status)
 * - Native SWD · OpenOCD toggle switch
 * - 4 equal-width action buttons (重启, 刷入, 还原默认, 清存储) with 4s 2-step amber confirmation
 * - Conditional inline .elf flash drawer and fault alert banner
 */
export function McuBoardCard({
  board,
  isStarting = false,
  disabled = false,
  activeFlashBoardId,
  elfPathDraft,
  onElfPathChange,
  onToggleFlashDrawer,
  onPickElfFile,
  onSubmitFlashElf,
  onResetBoard,
  onRestoreFirmware,
  onClearStorage,
  onToggleGdb,
}: McuBoardCardProps) {
  const { t } = useI18n();
  const [pendingConfirm, setPendingConfirm] = useState<ConfirmAction | null>(null);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearConfirm = useCallback(() => {
    if (confirmTimerRef.current !== null) {
      clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    setPendingConfirm(null);
  }, []);

  useEffect(() => {
    if (disabled) clearConfirm();
  }, [disabled, clearConfirm]);

  useEffect(() => {
    clearConfirm();
  }, [board.boardId, clearConfirm]);

  useEffect(() => clearConfirm, [clearConfirm]);

  const handleConfirmableClick = (action: ConfirmAction) => {
    if (disabled) return;
    if (pendingConfirm !== action) {
      if (confirmTimerRef.current !== null) {
        clearTimeout(confirmTimerRef.current);
      }
      setPendingConfirm(action);
      confirmTimerRef.current = setTimeout(() => {
        confirmTimerRef.current = null;
        setPendingConfirm(null);
      }, CONFIRM_WINDOW_MS);
      return;
    }
    clearConfirm();
    if (action === 'restore') onRestoreFirmware(board.boardId);
    else onClearStorage(board.boardId);
  };

  const boardExt = board as McuBoardTelemetry & { boardType?: string; chip?: string };
  const displayName = formatMcuBoardName(board, t);
  const displayType = formatMcuBoardType(boardExt.boardType || board.role || boardExt.chip, t);
  const titleText = displayType ? `${displayName} · ${displayType}` : displayName;
  const firmwareSourceText = board.userFirmware ? t('mcu.CustomFirmware') : t('mcu.Factory');
  const uptimeText = formatBoardUptime(isStarting || !board.running ? 0 : (board.uptimeUs ?? 0));
  const statusText = isStarting ? t('globalTopChrome.Starting') : board.running ? t('globalTopChrome.Running') : t('globalTopChrome.Halted');
  const statusColor = isStarting ? '#7CE6FC' : board.running ? '#36D97C' : '#95ABC6';

  const gdbEnabled = board.gdbEnabled ?? (board.gdbConnected || board.gdbPort > 0);
  const gdbTooltip =
    gdbEnabled && board.gdbPort > 0
      ? t('mcu.GdbPort', board.gdbPort)
      : t('mcu.EnableSwd');

  const isFlashOpen = activeFlashBoardId === board.boardId;
  const isRestoreConfirming = pendingConfirm === 'restore';
  const isClearConfirming = pendingConfirm === 'clear';
  const hasFault = Boolean(board.faultText && board.faultText.trim().length > 0);

  const baseActionBtnClass =
    'h-[25px] px-1 rounded-[3px] border text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap truncate';
  const defaultActionBtnClass = `${baseActionBtnClass} bg-[#1C2A3E] border-[#3B5575] text-[#DCE8F5] hover:bg-[#243650] hover:border-[#52759E] hover:text-white`;
  const confirmActionBtnClass = `${baseActionBtnClass} bg-[#64351C] border-[#F4A261] text-[#FFE099] font-semibold hover:bg-[#7A4122]`;
  const flashActiveBtnClass = `${baseActionBtnClass} bg-[#143750] border-[#00B4D8] text-[#EEF8FF] font-semibold`;

  return (
    <div
      className="bg-[#070C15]/85 border border-[#2C425E] rounded-[4px] px-2.5 py-2 space-y-1.5"
      data-mcu-board-card={board.boardId}
      data-mcu-firmware-source={board.userFirmware ? 'user' : 'factory'}
      data-mcu-board-state={isStarting ? 'starting' : board.running ? 'running' : 'halted'}
    >
      {/* Row 1: 4-column native header */}
      <div className="grid grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-2">
        <span
          className="min-w-0 truncate text-[11.5px] font-semibold text-[#EEF4FC]"
          title={titleText}
        >
          {titleText}
        </span>
        <span className="shrink-0 text-[10.5px] text-[#B4C6DA]">{firmwareSourceText}</span>
        <span className="shrink-0 font-mono text-[10.5px] text-[#7CE6FC] tabular-nums">
          {uptimeText}
        </span>
        <span
          className="shrink-0 text-[10.5px] font-semibold"
          style={{ color: statusColor }}
          data-mcu-board-status={board.boardId}
        >
          {statusText}
        </span>
      </div>

      {/* Row 2: SWD · OpenOCD toggle */}
      {onToggleGdb && <div className="w-full" title={gdbTooltip} data-mcu-board-gdb={board.boardId}>
        <TacticalToggleSwitch
          compact
          title="SWD · OpenOCD"
          checked={gdbEnabled}
          disabled={disabled}
          onChange={(on) => onToggleGdb(board.boardId, on)}
        />
      </div>}

      {/* Row 3: 4 equal-width crisp action buttons */}
      <div className="grid grid-cols-4 gap-1.5">
        <button
          type="button"
          disabled={disabled}
          onClick={() => {
            clearConfirm();
            onResetBoard(board.boardId);
          }}
          className={defaultActionBtnClass}
          data-mcu-reset-btn={board.boardId}
        >
          {t('globalTopChrome.Restart')}
        </button>

        <button
          type="button"
          disabled={disabled}
          onClick={() => {
            clearConfirm();
            onToggleFlashDrawer(board.boardId);
          }}
          className={isFlashOpen ? flashActiveBtnClass : defaultActionBtnClass}
          data-mcu-flash-btn={board.boardId}
        >
          {t('mcu.Flash')}
        </button>

        <button
          type="button"
          disabled={disabled}
          onClick={() => handleConfirmableClick('restore')}
          className={isRestoreConfirming ? confirmActionBtnClass : defaultActionBtnClass}
          data-mcu-restore-btn={board.boardId}
          data-confirming={isRestoreConfirming ? 'true' : undefined}
        >
          {isRestoreConfirming ? t('mcu.ConfirmRestore') : t('mcu.Restore')}
        </button>

        <button
          type="button"
          disabled={disabled}
          onClick={() => handleConfirmableClick('clear')}
          className={isClearConfirming ? confirmActionBtnClass : defaultActionBtnClass}
          data-mcu-clear-storage-btn={board.boardId}
          data-confirming={isClearConfirming ? 'true' : undefined}
        >
          {isClearConfirming ? t('mcu.ConfirmErase') : t('mcu.Erase')}
        </button>
      </div>

      {/* Row 4a: Conditional inline .elf flash drawer */}
      {isFlashOpen && (
        <div
          className="rounded-[3px] bg-[#050910]/75 border border-[#24374F] p-2 space-y-1.5"
          data-mcu-flash-panel={board.boardId}
        >
          <input
            type="text"
            value={elfPathDraft}
            disabled={disabled}
            onChange={(e) => onElfPathChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                if (!disabled && elfPathDraft.trim().length > 0) {
                  onSubmitFlashElf(board.boardId);
                }
              } else if (e.key === 'Escape') {
                e.preventDefault();
                onToggleFlashDrawer(board.boardId);
              }
            }}
            placeholder={t('mcu.ElfPathHint')}
            aria-label={t('mcu.ElfPath')}
            className="w-full h-[25px] px-2 rounded-[3px] bg-[#0D1624] border border-[#35506F] text-[10.5px] font-mono text-[#EEF4FC] placeholder:text-[#6E86A3] focus:outline-none focus:border-[#00D4FF] disabled:opacity-50"
            data-mcu-firmware-input={board.boardId}
          />
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              disabled={disabled}
              onClick={() => onPickElfFile(board.boardId)}
              className="h-[24px] px-2 rounded-[3px] bg-[#16273B] border border-[#35506F] text-[10.5px] text-[#DCE8F5] hover:border-[#00D4FF] hover:text-white cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              data-mcu-pick-elf-btn={board.boardId}
            >
              {t('mcu.Browse')}
            </button>
            <button
              type="button"
              disabled={disabled || elfPathDraft.trim().length === 0}
              onClick={() => onSubmitFlashElf(board.boardId)}
              className="h-[24px] px-2.5 rounded-[3px] bg-[#009EC0] border border-[#7EE7FC] text-[10.5px] font-bold text-[#060B12] hover:bg-[#14C6EB] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              data-mcu-submit-flash-btn={board.boardId}
            >
              {t('mcu.FlashNow')}
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onToggleFlashDrawer(board.boardId)}
              className="h-[24px] px-2 rounded-[3px] bg-[#142031] border border-[#2E435E] text-[10.5px] text-[#95ABC6] hover:border-[#4A6B92] hover:text-[#DCE8F5] cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              data-mcu-cancel-flash-btn={board.boardId}
            >
              {t('web.common.cancel')}
            </button>
          </div>
        </div>
      )}

      {/* Row 4b: Conditional fault alert banner */}
      {hasFault && (
        <div
          data-mcu-board-fault={board.boardId}
          className="flex items-start gap-1.5 px-2 py-1 rounded-[3px] bg-[#E63946]/18 border border-[#E63946]/80 text-[10.5px] text-[#FFB2B9] leading-snug break-words"
        >
          <AlertTriangle className="w-3 h-3 text-[#E63946] shrink-0 mt-0.5" />
          <span>{board.faultText}</span>
        </div>
      )}
    </div>
  );
}
