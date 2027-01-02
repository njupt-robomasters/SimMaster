import type { McuBoardTelemetry, McuTriggerHitPayload } from '@/contracts';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { logUserAction, offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import type { Vt13ControlState } from '@/store/types';
import type { EngineContext } from './EngineContext';
import type { Vt13MouseInputOverride } from './EngineInput';
import { clampInt16, mapVt13ControlStateToPayload } from './EngineInput';
import type { McuHilClient } from './McuHilClient';

const MCU_BOARD_LABELS_ZH: Readonly<Record<string, string>> = {
  up: '上板',
  upper: '上板',
  down: '下板',
  lower: '下板',
  chassis: '下板',
  gimbal: '上板',
  main: '主控板',
  turret: '上板',
  base: '下板',
};

function formatMcuBoardLabelZh(boardId: string): string {
  const key = boardId.trim().toLowerCase();
  return MCU_BOARD_LABELS_ZH[key] ?? boardId;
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
      useAppStore
        .getState()
        .pushToast(
          'error',
          `SWD 调试切换失败：${localizeRuntimeError(err, '请检查调试端口')}`,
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
      const label = formatMcuBoardLabelZh(boardId);
      useAppStore
        .getState()
        .pushToast(
          'error',
          `${label}重启失败：${localizeRuntimeError(err, '请稍后重试')}`,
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
    const label = formatMcuBoardLabelZh(boardId);
    try {
      const resp = await this.context.localEngine.mcuLoadFirmware({
        profileId,
        boardId,
        firmwarePath: trimmedPath,
        ...(mips !== undefined ? { mips } : {}),
      });
      const boards = Array.isArray(resp?.boards) ? resp.boards : null;
      if (boards) {
        useAppStore.getState().setMcuBoards(boards);
        const updated = boards.find((b) => b.boardId === boardId);
        if (updated?.faultText) {
          useAppStore
            .getState()
            .pushToast(
              'error',
              `${label}固件校验失败：${localizeRuntimeError(updated.faultText, '请确认固件格式与板卡匹配')}`,
              4800,
              `mcu:board:${boardId}`,
            );
        } else {
          useAppStore
            .getState()
            .pushToast('success', `${label}固件已刷入`, 3000, `mcu:board:${boardId}`);
        }
      }
      return boards;
    } catch (err) {
      useAppStore
        .getState()
        .pushToast(
          'error',
          `${label}固件刷入失败：${localizeRuntimeError(err, '请确认固件文件有效')}`,
          4500,
          `mcu:board:${boardId}`,
        );
      return null;
    }
  }

  async restoreDefaultMcuFirmware(boardId: string): Promise<McuBoardTelemetry[] | null> {
    if (!this.context.localEngine.isConnected()) return null;
    logUserAction('mcu.firmware.restore', { boardId });
    const label = formatMcuBoardLabelZh(boardId);
    try {
      const resp = await this.context.localEngine.mcuRestoreDefaultFirmware(boardId);
      const boards = Array.isArray(resp?.boards) ? resp.boards : null;
      if (boards) {
        useAppStore.getState().setMcuBoards(boards);
        useAppStore
          .getState()
          .pushToast('success', `${label}已恢复默认固件`, 3000, `mcu:board:${boardId}`);
      }
      return boards;
    } catch (err) {
      useAppStore
        .getState()
        .pushToast(
          'error',
          `${label}恢复默认固件失败：${localizeRuntimeError(err, '请稍后重试')}`,
          4200,
          `mcu:board:${boardId}`,
        );
      return null;
    }
  }

  async clearMcuBoardStorage(boardId: string): Promise<McuBoardTelemetry[] | null> {
    if (!this.context.localEngine.isConnected()) return null;
    const label = formatMcuBoardLabelZh(boardId);
    try {
      const resp = await this.context.localEngine.mcuClearStorage(boardId);
      const boards = Array.isArray(resp?.boards) ? resp.boards : null;
      if (boards) {
        useAppStore.getState().setMcuBoards(boards);
        useAppStore
          .getState()
          .pushToast('info', `${label}已清除板载存储`, 3000, `mcu:board:${boardId}`);
      }
      return boards;
    } catch (err) {
      useAppStore
        .getState()
        .pushToast(
          'error',
          `${label}清除存储失败：${localizeRuntimeError(err, '请稍后重试')}`,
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
