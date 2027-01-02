import type { RoomDirectoryEntry } from '@/contracts';
import {
  createLanguageTranslator,
  getActiveRuntimeLanguage,
  resolveLanguagePreference,
  type LanguagePreference,
} from '@/i18n';
import { formatRefereeRobotLabel } from '@/i18n/formatRefereeNotice';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { APP_VERSION, type MultiplayerSnapshot, type UnifiedMultiplayerManager } from '@/net';
import { useAppStore } from '@/store';

export function currentRoom(snap: MultiplayerSnapshot): RoomDirectoryEntry {
  return {
    protocolVersion: APP_VERSION, roomCode: snap.roomCode!, roomName: snap.roomName,
    format: snap.format, hasPassword: snap.hasPassword, memberCount: snap.members.filter(m => m.isOnline).length,
  };
}

export function localMember(multiplayer: UnifiedMultiplayerManager, snap: MultiplayerSnapshot) {
  const uid = multiplayer.getSelfPeerId?.() ?? useAppStore.getState().identity?.publicPlayerId;
  return snap.members.find(m => m.uid === uid && m.isOnline && m.isVerifiedIdentity);
}

function isEnLang(language?: LanguagePreference): boolean {
  return (language !== undefined ? resolveLanguagePreference(language) : getActiveRuntimeLanguage('zh-CN')) === 'en-US';
}

export function formatSeatRejectReasonZh(reason?: string, language?: LanguagePreference): string {
  const t = createLanguageTranslator(language);
  if (!reason) return t('web.roomToast.seatSwitchFailed');
  if (reason === 'DIRECT_CONTROL_DISABLED') {
    return t('web.roomToast.directControlDisabledDetail');
  }
  if (!isEnLang(language) && /[\u4e00-\u9fff]/.test(reason)) return reason;
  return t('web.roomToast.seatSwitchFailed');
}

export function formatRoomActionErrorZh(err: unknown, language?: LanguagePreference): string {
  return localizeRuntimeError(err, '网络连接异常，请稍后重试', language);
}

export function formatMultiplayerErrorToast(
  rawError: string,
  language?: LanguagePreference,
): {
  kind: 'error' | 'warning';
  message: string;
} {
  const en = isEnLang(language);
  const t = createLanguageTranslator(language);
  if (rawError === '房间密码错误') {
    return { kind: 'warning', message: t('web.roomToast.wrongPassword') };
  }
  if (rawError.includes('关闭加入')) {
    return { kind: 'warning', message: en ? t('web.roomToast.joinClosed') : rawError };
  }
  if (rawError.includes('不一致，无法加入')) {
    return { kind: 'warning', message: en ? t('web.roomToast.versionMismatchJoin') : rawError };
  }
  if (rawError.startsWith('SEAT_REJECTED_OCCUPIED:')) {
    const rawSeat = rawError.slice('SEAT_REJECTED_OCCUPIED:'.length).trim();
    const normalizedSeat = rawSeat.replace(/^#/, '');
    const parsedId = Number(normalizedSeat);
    const seatDisplay =
      Number.isInteger(parsedId) && parsedId > 0
        ? formatRefereeRobotLabel(parsedId, en)
        : rawSeat;
    return { kind: 'warning', message: t('web.roomToast.seatOccupied', seatDisplay) };
  }
  if (rawError === 'SEAT_REJECTED_UNAVAILABLE') {
    return { kind: 'warning', message: t('web.roomToast.seatUnavailableDirectOff') };
  }
  if (rawError === 'SEAT_REJECTED') {
    return { kind: 'warning', message: t('web.roomToast.seatRejected') };
  }
  return { kind: 'error', message: formatRoomActionErrorZh(rawError, language) };
}
