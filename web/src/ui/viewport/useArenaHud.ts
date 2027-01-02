import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { deriveCanManageRoom } from '@/app/ArenaViewportController';
import type { ArenaId } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { buildHudMembersByRobotId } from '@/ui/arena/room/roomMemberLinks';
import type { MinimapPing } from '@/ui/hud/hudTypes';
import type { PlayerView } from './playerView';

const MINIMAP_PING_TTL_MS = 5000;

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
  const { t } = useI18n();
  const assistInfoEnhanced = useAppStore((s) => s.lobbyRules.assistInfoEnhanced);
  const minimapRobots = useAppStore((s) => s.minimapRobots);
  const observerPose = useMemo(() => {
    const self = !isSpectator && minimapRobots.find((p) => p.robotId === selectedRobotId);
    return self ? { x: self.x, y: self.y, yawRad: self.gimbalYawRad ?? self.yawRad } : undefined;
  }, [minimapRobots, isSpectator, selectedRobotId]);
  const [minimapPings, setMinimapPings] = useState<MinimapPing[]>([]);
  const pingSeqRef = useRef(1);
  const clearPings = useCallback(() => setMinimapPings([]), []);
  useEffect(clearPings, [selectedTeam, selectedRobotId, assistInfoEnhanced, clearPings]);

  useEffect(() => {
    if (minimapPings.length === 0) return;
    const now = Date.now();
    let earliestExpiry = Infinity;
    for (const p of minimapPings) {
      const exp = p.createdAtMs + (p.ttlMs ?? MINIMAP_PING_TTL_MS);
      if (exp < earliestExpiry) earliestExpiry = exp;
    }
    const delayMs = Math.max(20, earliestExpiry - now);
    const timer = window.setTimeout(() => {
      const cutoff = Date.now();
      setMinimapPings((prev) => prev.filter((p) => p.createdAtMs + (p.ttlMs ?? MINIMAP_PING_TTL_MS) > cutoff));
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [minimapPings]);

  const handleMinimapPing = useCallback(
    (worldX: number, worldY: number, _arenaId: ArenaId) => {
      const now = Date.now();
      setMinimapPings((prev) => [
        ...prev.filter((p) => p.createdAtMs + (p.ttlMs ?? MINIMAP_PING_TTL_MS) > now).slice(-4),
        { id: pingSeqRef.current++, x: worldX, y: worldY, team: selectedTeam, label: t('web.minimap.pingLabel'), createdAtMs: now, ttlMs: MINIMAP_PING_TTL_MS },
      ]);
    },
    [selectedTeam, t],
  );

  return { minimapRobots, observerPose, minimapPings, handleMinimapPing, clearPings };
}
