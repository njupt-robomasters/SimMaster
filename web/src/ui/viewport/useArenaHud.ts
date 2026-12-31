import { useCallback, useEffect, useMemo, useState } from 'react';
import { deriveCanManageRoom } from '@/app/ArenaViewportController';
import type { ArenaId } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { buildHudMembersByRobotId } from '@/ui/arena/room/roomMemberLinks';
import type { MinimapPing } from '@/ui/hud/hudTypes';
import type { PlayerView } from './playerView';

export function useHudMembers() {
  const { t } = useI18n();
  const currentRoom = useAppStore((s) => s.currentRoom);
  const identity = useAppStore((s) => s.identity);
  const hostUid = useAppStore((s) => s.hostUid);
  const ownerUid = useAppStore((s) => s.ownerUid);
  const roomMembers = useAppStore((s) => s.roomMembers);

  const canManageRoom = useMemo(
    () => deriveCanManageRoom({ currentRoom, roomMembers, hostUid, localPublicPlayerId: identity?.publicPlayerId }),
    [currentRoom, roomMembers, hostUid, identity?.publicPlayerId],
  );
  const membersByRobotId = useMemo(
    () => buildHudMembersByRobotId({ members: roomMembers, selfUid: identity?.publicPlayerId, hostUid, ownerUid, t }),
    [roomMembers, identity?.publicPlayerId, hostUid, ownerUid, t],
  );
  return { canManageRoom, membersByRobotId, isMultiplayer: Boolean(currentRoom) };
}

export function useArenaMinimap({ selectedTeam, selectedRobotId, isSpectator }: PlayerView) {
  const visibility = useAppStore((s) => s.lobbyRules.minimapVisibility);
  const minimapRobots = useAppStore((s) => s.minimapRobots);
  const observerPose = useMemo(() => {
    const self = !isSpectator && minimapRobots.find((p) => p.robotId === selectedRobotId);
    return self ? { x: self.x, y: self.y, yawRad: self.gimbalYawRad ?? self.yawRad } : undefined;
  }, [minimapRobots, isSpectator, selectedRobotId]);
  const [minimapPings, setMinimapPings] = useState<MinimapPing[]>([]);
  const clearPings = useCallback(() => setMinimapPings([]), []);
  useEffect(clearPings, [selectedTeam, selectedRobotId, visibility, clearPings]);

  const handleMinimapPing = useCallback(
    (worldX: number, worldY: number, _arenaId: ArenaId) => {
      setMinimapPings((prev) => [
        ...prev.slice(-4),
        { id: Date.now(), x: worldX, y: worldY, team: selectedTeam, label: '标记', createdAtMs: Date.now(), ttlMs: 5000 },
      ]);
    },
    [selectedTeam],
  );

  return { minimapRobots, observerPose, minimapPings, handleMinimapPing, clearPings };
}
