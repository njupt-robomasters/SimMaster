import type { RoomDirectoryEntry } from '@/contracts';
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

export function formatSeatRejectReasonZh(reason?: string): string {
  if (!reason) return '无法切换至该席位';
  if (reason === 'DIRECT_CONTROL_DISABLED') {
    return '该房间已关闭游戏直控，仅允许通过桌面端运行单片机控制参战。';
  }
  if (/[\u4e00-\u9fff]/.test(reason)) return reason;
  return '无法切换至该席位';
}

export function formatRoomActionErrorZh(err: unknown): string {
  return localizeRuntimeError(err, '网络连接异常，请稍后重试');
}

export function formatMultiplayerErrorToast(rawError: string): {
  kind: 'error' | 'warning';
  message: string;
} {
  if (rawError === '房间密码错误' || rawError.includes('关闭加入') || rawError.includes('不一致，无法加入')) {
    return { kind: 'warning', message: rawError };
  }
  if (rawError.startsWith('SEAT_REJECTED_OCCUPIED:')) {
    const rawSeat = rawError.slice('SEAT_REJECTED_OCCUPIED:'.length).trim();
    const normalizedSeat = rawSeat.replace(/^#/, '');
    const parsedId = Number(normalizedSeat);
    const seatDisplay =
      Number.isInteger(parsedId) && parsedId > 0
        ? formatRefereeRobotLabel(parsedId, false)
        : rawSeat;
    return { kind: 'warning', message: `${seatDisplay} 席位已被其他选手占用` };
  }
  if (rawError === 'SEAT_REJECTED_UNAVAILABLE') {
    return { kind: 'warning', message: '当前房间已关闭直控，无法进入参战席位' };
  }
  if (rawError === 'SEAT_REJECTED') {
    return { kind: 'warning', message: '席位切换请求被拒绝' };
  }
  return { kind: 'error', message: formatRoomActionErrorZh(rawError) };
}
