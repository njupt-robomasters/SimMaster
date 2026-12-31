import { useEffect, useMemo, useState } from 'react';
import { currentTabLastRobotId } from '@/app/SessionPersistence';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import type { ArenaId, TeamSide } from '@/contracts';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { isRobotSeatAvailableInArena } from '@/net/sync/ArenaMapCodec';
import { defaultSeatProfile } from '@/sim/seatVehicles';
import { useAppStore } from '@/store';
import type { PlayerSettingsPanelViewProps, PlayerVehicleConfig } from '../PlayerSettingsPanelView';

const SEAT_ROLES: Record<number, string> = {
  1: '重装',
  2: '工程',
  3: '步兵',
  4: '步兵',
  5: '步兵',
  6: '空中',
  7: '哨兵',
};

const RED_DEFAULT = [1, 3, 4, 6, 7];
const BLUE_DEFAULT = [101, 103, 104, 106, 107];

function formatSeatCode(robotId: number): string {
  const blue = robotId >= 100;
  const num = blue ? robotId - 100 : robotId;
  return `${blue ? 'B' : 'R'}${num}`;
}

function formatSeatFull(robotId: number): string {
  const blue = robotId >= 100;
  const num = blue ? robotId - 100 : robotId;
  const side = blue ? '蓝' : '红';
  const role = SEAT_ROLES[num] ?? '战车';
  return `${formatSeatCode(robotId)} - ${side} ${num} ${role}`;
}

export interface SeatRoster {
  isOpen: boolean;
  arenaId: ArenaId;
  loggedIn: boolean;
  selectedRobotId: number;
  redSeats: readonly number[];
  allSeats: readonly number[];
  allowManualSentryControl: boolean;
}

function canLogin(roster: SeatRoster, robotId: number) {
  return isRobotSeatAvailableInArena(roster.arenaId, robotId, {
    allowManualSentryControl: roster.allowManualSentryControl,
  });
}

function defaultSeat(roster: SeatRoster) {
  const { selectedRobotId, loggedIn, allSeats, redSeats } = roster;
  if (loggedIn && canLogin(roster, selectedRobotId)) return selectedRobotId;
  const last = currentTabLastRobotId();
  if (last && allSeats.includes(last) && canLogin(roster, last)) return last;
  if (redSeats.includes(3) && canLogin(roster, 3)) return 3;
  return allSeats.find((id) => canLogin(roster, id)) ?? 0;
}

/** A seated player can always log out, including after a rule change. */
export function describeSeat(roster: SeatRoster, id: number, occupant?: { displayName: string }) {
  const current = roster.loggedIn && id === roster.selectedRobotId;
  const restricted = !current && !canLogin(roster, id);
  const restriction = id % 100 === 7 ? '房间已关闭手动操作哨兵' : '暂未开放';
  const tag = current
    ? '（当前已登录）'
    : occupant ? `（${occupant.displayName}）` : restricted ? `（${restriction}）` : '';
  const conflict = restricted ? restriction : occupant && !current
    ? `登录角色已存在：${formatSeatCode(id)} 已被 ${occupant.displayName} 占用`
    : null;
  return { id, current, disabled: Boolean(occupant) || restricted, conflict, label: formatSeatFull(id) + tag };
}

export function usePlayerSeats(isOpen: boolean) {
  const arenaId = useAppStore((s) => s.arenaId);
  const arenaCatalog = useAppStore((s) => s.arenaCatalog);
  const selectedTeam = useAppStore((s) => s.selectedTeam);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const roomMembers = useAppStore((s) => s.roomMembers);
  const identity = useAppStore((s) => s.identity);
  const allowManualSentryControl = useAppStore((s) => s.lobbyRules.allowManualSentryControl);
  const activeArena = arenaCatalog.find((a) => a.id === arenaId) ?? arenaCatalog[0];
  const redSeats = activeArena?.redSeatIds ?? RED_DEFAULT;
  const blueSeats = activeArena?.blueSeatIds ?? BLUE_DEFAULT;
  const loggedIn = selectedTeam !== 'spectator' && selectedRobotId > 0;

  // Occupancy and telemetry may update while editing. Only the seat roster resets a draft.
  const roster = useMemo<SeatRoster>(() => ({
    isOpen, arenaId, loggedIn, selectedRobotId, redSeats,
    allSeats: [...redSeats, ...blueSeats], allowManualSentryControl,
  }), [isOpen, arenaId, loggedIn, selectedRobotId, redSeats, blueSeats, allowManualSentryControl]);
  const [selectedSlotId, select] = useState(() => defaultSeat(roster));
  useEffect(() => {
    if (roster.isOpen) select(defaultSeat(roster));
  }, [roster]);

  const { options, selected } = useMemo(() => {
    const describe = (id: number) => describeSeat(roster, id, roomMembers.find(
      (m) => m.isOnline && m.role === 0 && m.robotId === id && (!identity || m.uid !== identity.publicPlayerId),
    ));
    const options = roster.allSeats.map(describe);
    const selected = options.find((seat) => seat.id === selectedSlotId) ?? describe(selectedSlotId);
    return { options, selected };
  }, [roster, roomMembers, identity, selectedSlotId]);
  const showSentryHint = !allowManualSentryControl && roster.allSeats.some((id) => id % 100 === 7);
  return { roster, options, selected, select, showSentryHint };
}

export type VehicleSettings = Omit<PlayerVehicleConfig, 'team' | 'robotId' | 'profileId' | 'controlSource'>;

export function useSeatLogin(
  { roster, selected }: ReturnType<typeof usePlayerSeats>,
  vehicleSettings: () => VehicleSettings,
  { onApply, onClose }: Pick<PlayerSettingsPanelViewProps, 'onApply' | 'onClose'>,
) {
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const controlSource = useAppStore((s) => s.controlSource);
  const { commands, pushToast } = useAppStore.getState();
  const [conflictMsg, setConflictMsg] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const clearConflict = () => setConflictMsg(null);
  useEffect(() => {
    if (!roster.isOpen) return;
    setConflictMsg(null);
    setLoginBusy(false);
  }, [roster]);

  function submit() {
    const robotId = selected.current ? 0 : selected.id;
    if (!onApply) return commands.selectSeat?.(robotId, selected.current ? 1 : 0);

    const team: TeamSide = selected.current ? 'spectator' : robotId >= 100 ? 'blue' : 'red';
    const profileId = selected.current ? selectedProfileId
      : simMasterRuntime?.multiplayer?.getSeatProfile?.(robotId)
        ?? simMasterRuntime?.session?.getSeatProfile?.(robotId) ?? defaultSeatProfile(robotId);
    return onApply({ team, robotId, profileId, controlSource, ...vehicleSettings() });
  }

  function handleLoginLogoutClick() {
    if (loginBusy) return;
    if (selected.conflict) {
      setConflictMsg(selected.conflict);
      return;
    }
    clearConflict();

    function success() {
      if (selected.current) pushToast('info', '已登出战车 · 返回观战席');
      else pushToast('success', `已登录成功：${formatSeatFull(selected.id)}`);
      onClose();
    }

    function failure(error: unknown) {
      const fallback = selected.current ? '登出战车失败，请稍后重试' : '登录席位失败，请稍后重试';
      const message = localizeRuntimeError(error, fallback);
      setConflictMsg(message);
      pushToast('error', message);
    }

    try {
      const result = submit();
      if (result && typeof result.then === 'function') {
        setLoginBusy(true);
        Promise.resolve(result)
          .then((ok) => { if (ok !== false) success(); })
          .catch(failure)
          .finally(() => setLoginBusy(false));
      } else {
        success();
      }
    } catch (error) {
      failure(error);
    }
  }

  return { conflictMsg, loginBusy, clearConflict, handleLoginLogoutClick };
}
