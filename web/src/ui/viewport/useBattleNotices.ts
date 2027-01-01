import { useCallback, useEffect, useRef, useState } from 'react';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import type { MatchSnapshot, MatchStage } from '@/contracts';
import { useAppStore } from '@/store';
import type { HudNoticeEntry } from '@/ui/hud/hudTypes';
import {
  formatMatchNoticeClock,
  formatOfficialRefereeEvent,
  shouldClearNoticesOnStageTransition,
} from '@/ui/hud/utils/officialBattleMessageFormatter';
import type { PlayerView } from './playerView';

// Only 0x0301 robot-to-robot packets belong in this feed.
export const robotNotices: readonly HudNoticeEntry[] = [];

export function useBattleNotices(
  snapshot: MatchSnapshot,
  { selectedTeam, selectedRobotId, isSpectator }: PlayerView,
) {
  // Official parity: bottom-left `系统` box records official referee / seat-login events ONLY.
  const [notices, setNotices] = useState<HudNoticeEntry[]>([]);
  const clearNotices = useCallback(() => setNotices([]), []);
  const pushNotice = useCallback(
    (message: string, tone: HudNoticeEntry['tone'] = 'info') => {
      const clock = formatMatchNoticeClock(useAppStore.getState().matchSnapshot);
      setNotices((prev) => [
        ...prev.slice(-11),
        { id: Date.now() + Math.random(), timestamp24h: clock, message, tone },
      ]);
    },
    [],
  );

  const lastRefereeEngineRef = useRef(simMasterRuntime.session.getRefereeEngine());
  const lastRefereeResetSeqRef = useRef(snapshot.resetSequence);
  const lastRefereeEventSeqRef = useRef(0);
  const lastMatchStageRef = useRef<MatchStage>(snapshot.stage);

  useEffect(() => {
    const engine = simMasterRuntime.session.getRefereeEngine();
    if (
      engine !== lastRefereeEngineRef.current ||
      snapshot.resetSequence !== lastRefereeResetSeqRef.current
    ) {
      lastRefereeEngineRef.current = engine;
      lastRefereeResetSeqRef.current = snapshot.resetSequence;
      lastRefereeEventSeqRef.current = 0;
    }

    const stageChangedToClear = shouldClearNoticesOnStageTransition(
      lastMatchStageRef.current,
      snapshot.stage,
      snapshot.pausedFromStage,
    );
    lastMatchStageRef.current = snapshot.stage;

    const drained = simMasterRuntime.session.drainRefereeEvents();
    const candidates =
      drained.length > 0
        ? drained.map((e) => ({
            seq: e.seq,
            timestampSec: e.timestampSec,
            code: e.code,
            message: e.message,
            tone: (e.severity === 'warn' ? 'warning' : e.severity) as HudNoticeEntry['tone'],
            targetTeam: e.targetTeam,
          }))
        : (snapshot.recentEvents ?? []).map((e) => ({
            seq: e.seq,
            timestampSec: e.timestampSec,
            code: e.code,
            message: e.message,
            tone: (e.tone ?? 'info') as HudNoticeEntry['tone'],
            targetTeam: e.targetTeam ?? (0 as 0 | 1 | 2),
          }));

    const fresh: HudNoticeEntry[] = [];
    const activeLanguage = useAppStore.getState().language;
    for (const evt of candidates) {
      if (evt.seq <= lastRefereeEventSeqRef.current) continue;
      lastRefereeEventSeqRef.current = evt.seq;
      const formatted = formatOfficialRefereeEvent(evt, {
        stage: snapshot.stage,
        pausedFromStage: snapshot.pausedFromStage,
        arenaId: snapshot.arenaId,
        matchRemainingSeconds: snapshot.phaseRemainingSeconds,
        resetSequence: snapshot.resetSequence,
        viewerTeam: selectedTeam,
        localRobotId: isSpectator ? null : selectedRobotId,
        language: activeLanguage,
      });
      if (formatted.length > 0) fresh.push(...formatted);
    }

    if (stageChangedToClear) {
      setNotices(fresh.slice(-12));
    } else if (fresh.length > 0) {
      setNotices((prev) => [...prev, ...fresh].slice(-12));
    }
  }, [snapshot, selectedTeam, isSpectator, selectedRobotId]);

  return { notices, pushNotice, clearNotices };
}
