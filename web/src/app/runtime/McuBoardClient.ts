import type { McuBoardTelemetry, McuTriggerHitPayload } from '@/contracts';
import { createLanguageTranslator, type LanguagePreference } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { logUserAction, offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import type { Vt13ControlState } from '@/store/types';
import type { EngineContext } from './EngineContext';
import type { Vt13MouseInputOverride } from './EngineInput';
import { clampInt16, mapVt13ControlStateToPayload } from './EngineInput';
import type { McuHilClient } from './McuHilClient';

const MCU_BOARD_KEY: Readonly<Record<string, string>> = {
  up: 'roomModels.UpperBoard',
  upper: 'roomModels.UpperBoard',
  down: 'roomModels.LowerBoard',
  lower: 'roomModels.LowerBoard',
  chassis: 'roomModels.LowerBoard',
  gimbal: 'roomModels.UpperBoard',
  main: 'roomModels.MainBoard',
  turret: 'roomModels.UpperBoard',
  base: 'roomModels.LowerBoard',
};

function formatMcuBoardLabel(boardId: string, language?: LanguagePreference): string {
  const key = MCU_BOARD_KEY[boardId.trim().toLowerCase()];
  if (!key) return boardId;
  return createLanguageTranslator(language)(key);
}


export class McuBoardClient {
  private viewportVt13Bound = false;

  constructor(
    private readonly context: EngineContext,
    private readonly hil: McuHilClient,
  ) {}

  setViewportVt13Bound(bound: boolean): void {
    this.viewportVt13Bound = bound;
  }

  isViewportVt13Bound(): boolean {
    return this.viewportVt13Bound;
  }

  async toggleMcuGdb(boardId: string, enabled: boolean): Promise<void> {
    try {
      const resp = await this.context.localEngine.mcuOpenOcdToggle({ boardId, enabled });
      if (Array.isArray(resp?.boards)) {
        useAppStore.getState().setMcuBoards(resp.boards);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      offlineLogger.warn('MCU', `mcu.openOcdToggle failed (${boardId}, ${enabled}): ${msg}`);
      const st = useAppStore.getState();
      const t = createLanguageTranslator(st.language);
      st.pushToast(
        'error',
        t('web.mcuToast.swdToggleFailed', localizeRuntimeError(err, '请检查调试端口', st.language)),
        4200,
        `mcu:gdb:${boardId}`,
      );
    }
  }

  async restartMcuBoard(boardId: string): Promise<void> {
    try {
      const resp = await this.context.localEngine.mcuResetBoard(boardId, 'Restart');
      if (Array.isArray(resp?.boards)) {
        useAppStore.getState().setMcuBoards(resp.boards);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      offlineLogger.warn('MCU', `mcu.resetBoard failed (${boardId}): ${msg}`);
      const st = useAppStore.getState();
      const t = createLanguageTranslator(st.language);
      const label = formatMcuBoardLabel(boardId, st.language);
      st.pushToast(
        'error',
        t('web.mcuToast.boardRestartFailed', label, localizeRuntimeError(err, '请稍后重试', st.language)),
        4200,
        `mcu:board:${boardId}`,
      );
    }
  }

  async loadMcuFirmware(
    profileId: string,
    boardId: string,
    firmwarePath: string,
    mips?: number,
  ): Promise<McuBoardTelemetry[] | null> {
    const trimmedPath = firmwarePath.trim();
    if (!trimmedPath || !this.context.localEngine.isConnected()) return null;
    const fileName = trimmedPath.split(/[/\\]/).pop() || trimmedPath;
    logUserAction('mcu.firmware.load', {
      profileId,
      boardId,
      file: fileName,
      ...(mips !== undefined ? { mips } : {}),
    });
    try {
      const resp = await this.context.localEngine.mcuLoadFirmware({
        profileId,
        boardId,
        firmwarePath: trimmedPath,
        ...(mips !== undefined ? { mips } : {}),
      });
      const boards = Array.isArray(resp?.boards) ? resp.boards : null;
      if (boards) {
        const st = useAppStore.getState();
        const t = createLanguageTranslator(st.language);
        const label = formatMcuBoardLabel(boardId, st.language);
        st.setMcuBoards(boards);
        const updated = boards.find((b) => b.boardId === boardId);
        if (updated?.faultText) {
          st.pushToast(
            'error',
            t(
              'web.mcuToast.firmwareCheckFailed',
              label,
              localizeRuntimeError(updated.faultText, '请确认固件格式与板卡匹配', st.language),
            ),
            4800,
            `mcu:board:${boardId}`,
          );
        } else {
          st.pushToast('success', t('web.mcuToast.firmwareFlashed', label), 3000, `mcu:board:${boardId}`);
        }
      }
      return boards;
    } catch (err) {
      const st = useAppStore.getState();
      const t = createLanguageTranslator(st.language);
      const label = formatMcuBoardLabel(boardId, st.language);
      st.pushToast(
        'error',
        t('web.mcuToast.firmwareFlashFailed', label, localizeRuntimeError(err, '请确认固件文件有效', st.language)),
        4500,
        `mcu:board:${boardId}`,
      );
      return null;
    }
  }

  async restoreDefaultMcuFirmware(boardId: string): Promise<McuBoardTelemetry[] | null> {
    if (!this.context.localEngine.isConnected()) return null;
    logUserAction('mcu.firmware.restore', { boardId });
    try {
      const resp = await this.context.localEngine.mcuRestoreDefaultFirmware(boardId);
      const boards = Array.isArray(resp?.boards) ? resp.boards : null;
      if (boards) {
        const st = useAppStore.getState();
        const t = createLanguageTranslator(st.language);
        const label = formatMcuBoardLabel(boardId, st.language);
        st.setMcuBoards(boards);
        st.pushToast('success', t('web.mcuToast.firmwareRestored', label), 3000, `mcu:board:${boardId}`);
      }
      return boards;
    } catch (err) {
      const st = useAppStore.getState();
      const t = createLanguageTranslator(st.language);
      const label = formatMcuBoardLabel(boardId, st.language);
      st.pushToast(
        'error',
        t('web.mcuToast.firmwareRestoreFailed', label, localizeRuntimeError(err, '请稍后重试', st.language)),
        4200,
        `mcu:board:${boardId}`,
      );
      return null;
    }
  }

  async clearMcuBoardStorage(boardId: string): Promise<McuBoardTelemetry[] | null> {
    if (!this.context.localEngine.isConnected()) return null;
    try {
      const resp = await this.context.localEngine.mcuClearStorage(boardId);
      const boards = Array.isArray(resp?.boards) ? resp.boards : null;
      if (boards) {
        const st = useAppStore.getState();
        const t = createLanguageTranslator(st.language);
        const label = formatMcuBoardLabel(boardId, st.language);
        st.setMcuBoards(boards);
        st.pushToast('info', t('web.mcuToast.storageCleared', label), 3000, `mcu:board:${boardId}`);
      }
      return boards;
    } catch (err) {
      const st = useAppStore.getState();
      const t = createLanguageTranslator(st.language);
      const label = formatMcuBoardLabel(boardId, st.language);
      st.pushToast(
        'error',
        t('web.mcuToast.storageClearFailed', label, localizeRuntimeError(err, '请稍后重试', st.language)),
        4200,
        `mcu:board:${boardId}`,
      );
      return null;
    }
  }
  /**
   * Fire-and-forget VT13 control push (`mcu.vt13`) with exact native `McuVt13Payload` mapping.
   * Uses `sendEnvelope` (no request ID or 5s timer allocation at 60-120 Hz).
   */

  sendVt13Input(vt: Vt13ControlState, mouse?: Vt13MouseInputOverride): boolean {
    if (!this.context.localEngine.isConnected()) return false;
    return this.context.localEngine.sendVt13(mapVt13ControlStateToPayload(vt, mouse));
  }
  /** Fire-and-forget 0x0206 hurt_data notification into active MCU HIL RefereeLink. */

  sendMcuTriggerHit(payload: McuTriggerHitPayload): boolean {
    if (!this.hil.isMcuHilActive()) return false;
    return this.context.localEngine.sendMcuTriggerHit({
      armorId: Math.max(0, Math.min(15, Math.trunc(payload.armorId))),
      reason: Math.max(0, Math.min(15, Math.trunc(payload.reason ?? 0))),
      hitPosXMm: clampInt16(payload.hitPosXMm),
      hitPosYMm: clampInt16(payload.hitPosYMm),
    });
  }
  /** Fire-and-forget 0x0301 Custom UI graphics clear command into active MCU HIL RefereeLink. */

  sendMcuClearCustomUi(): boolean {
    if (!this.context.localEngine.isConnected()) return false;
    return this.context.localEngine.sendMcuClearCustomUi();
  }
}
