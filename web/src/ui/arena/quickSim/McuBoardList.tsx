import { useRef, useState, type ChangeEvent } from 'react';
import { AlertTriangle } from 'lucide-react';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import type { McuBoardTelemetry } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import type { McuRuntimeTelemetry } from '@/store/types';
import { McuBoardCard, sortMcuBoardsUpperFirst, type McuBoardCardProps } from '../McuBoardCard';

function resolvePickedElfFilePath(file: File): string {
  const { simmasterDesktop } = globalThis as typeof globalThis & {
    simmasterDesktop?: { getPathForFile?: (f: File) => string };
  };
  const fromBridge = simmasterDesktop?.getPathForFile?.(file);
  if (typeof fromBridge === 'string' && fromBridge.trim().length > 0) {
    return fromBridge.trim();
  }
  const withPath = file as File & { path?: string };
  if (typeof withPath.path === 'string' && withPath.path.trim().length > 0) {
    return withPath.path.trim();
  }
  return file.name;
}

interface BoardSelection {
  selectedProfileId: string;
  canUseOpenOcd: boolean;
  mcuRuntimeOverride?: McuRuntimeTelemetry;
  mcuBoardsOverride?: McuBoardTelemetry[];
}

export function useMcuBoardControls({
  selectedProfileId, canUseOpenOcd, mcuRuntimeOverride, mcuBoardsOverride,
}: BoardSelection) {
  const { t } = useI18n();
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);
  const mcuPhase = useAppStore((s) => (mcuRuntimeOverride ?? s.mcuRuntime).phase);
  const mcuError = useAppStore((s) => (mcuRuntimeOverride ?? s.mcuRuntime).error);
  const storeMcuBoards = useAppStore((s) => s.mcuBoards);
  const mcuBoards = mcuBoardsOverride ?? storeMcuBoards;
  // Until the user edits, the path belongs to live board telemetry. SWD can
  // replace the active image while this drawer is open.
  const [flash, setFlash] = useState<{ profileId: string; boardId: string; path?: string } | null>(null);
  const drawer = flash?.profileId === selectedProfileId ? flash : null;
  const [busyBoardId, setBusyBoardId] = useState<string | null>(null);
  const elfPickerRef = useRef<HTMLInputElement | null>(null);
  const elfPickerBoardRef = useRef<{ profileId: string; boardId: string } | null>(null);

  const handleFlashFirmware = async (boardId: string, path: string) => {
    const targetPath = path.trim();
    if (!targetPath) {
      pushToast('warning', t('mcu.FirmwarePath'), 3000, 'mcu:firmware-path');
      return;
    }
    await runOnBoard(boardId, async () => {
      const boards = await simMasterRuntime.engineBridge.loadMcuFirmware(selectedProfileId, boardId, targetPath);
      const updated = boards?.find((board) => board.boardId === boardId);
      if (updated && !updated.faultText) {
        setFlash((cur) => cur?.profileId === selectedProfileId && cur.boardId === boardId ? null : cur);
      }
    });
  };

  const handleElfFileSelected = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    const target = elfPickerBoardRef.current;
    elfPickerBoardRef.current = null;
    e.target.value = '';
    if (!file || !target || target.profileId !== selectedProfileId || target.boardId !== drawer?.boardId) return;
    const resolvedPath = resolvePickedElfFilePath(file);
    setFlash({ ...target, path: resolvedPath });
    const looksLikeFullPath = /[\\/]/.test(resolvedPath);
    if (looksLikeFullPath) {
      void handleFlashFirmware(target.boardId, resolvedPath);
    } else {
      pushToast('info', t('mcu.AbsolutePath'), 3600, 'mcu:firmware-path');
    }
  };

  async function runOnBoard(boardId: string, command: () => Promise<unknown>) {
    setBusyBoardId(boardId);
    try {
      await command();
    } finally {
      setBusyBoardId((cur) => (cur === boardId ? null : cur));
    }
  }

  function boardProps(board: McuBoardTelemetry): McuBoardCardProps {
    const path = drawer?.path ?? board.firmwarePath ?? '';
    return {
      board,
      isStarting: mcuPhase === 'starting' || mcuPhase === 'idle',
      disabled: busyBoardId === board.boardId,
      activeFlashBoardId: drawer?.boardId ?? null,
      elfPathDraft: path,
      onElfPathChange: (path) => setFlash({ profileId: selectedProfileId, boardId: board.boardId, path }),
      onToggleFlashDrawer: (boardId) => {
        setFlash(drawer?.boardId === boardId ? null : { profileId: selectedProfileId, boardId });
      },
      onPickElfFile: (boardId) => {
        elfPickerBoardRef.current = { profileId: selectedProfileId, boardId };
        elfPickerRef.current?.click();
      },
      onSubmitFlashElf: (boardId) => void handleFlashFirmware(boardId, path),
      onResetBoard: (boardId) => void commands.restartMcuBoard?.(boardId),
      onRestoreFirmware: (boardId) => void runOnBoard(boardId, () => simMasterRuntime.engineBridge.restoreDefaultMcuFirmware(boardId)),
      onClearStorage: (boardId) => void runOnBoard(boardId, () => simMasterRuntime.engineBridge.clearMcuBoardStorage(boardId)),
      onToggleGdb: canUseOpenOcd
        ? (boardId, enabled) => void commands.toggleMcuGdb?.(boardId, enabled)
        : undefined,
    };
  }

  return { mcuPhase, mcuError, mcuBoards, elfPickerRef, handleElfFileSelected, boardProps };
}

export function McuBoardList({ controls }: { controls: ReturnType<typeof useMcuBoardControls> }) {
  const { t } = useI18n();
  const { mcuPhase, mcuError, mcuBoards, elfPickerRef, handleElfFileSelected, boardProps } = controls;
  const orderedMcuBoards = sortMcuBoardsUpperFirst(mcuBoards);
  return (
    <div className="space-y-1.5">
      <input
        ref={elfPickerRef}
        type="file"
        accept=".elf"
        className="hidden"
        aria-label={t('mcu.ChooseElf')}
        onChange={handleElfFileSelected}
      />
      {orderedMcuBoards.length === 0 ? (
        mcuPhase === 'error' ? (
          <div
            className="p-2.5 rounded-[4px] bg-[#E63946]/15 border border-[#E63946]/70 flex items-start gap-2 text-[11px] text-[#FFB2B9]"
            data-mcu-error-banner
          >
            <AlertTriangle className="w-3.5 h-3.5 text-[#E63946] shrink-0 mt-0.5" />
            <span>{mcuError || t('mcu.StartFailed')}</span>
          </div>
        ) : (
          <div
            className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] flex items-center gap-2 text-[11px] text-[#F4C461]"
            data-mcu-starting-banner
          >
            <span className="w-2 h-2 rounded-full bg-[#F4C461] animate-pulse shrink-0" />
            <span>{t('mcu.Starting')}</span>
          </div>
        )
      ) : (
        orderedMcuBoards.map((board) => (
          <McuBoardCard key={board.boardId} {...boardProps(board)} />
        ))
      )}
    </div>
  );
}
