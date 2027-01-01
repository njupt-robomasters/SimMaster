import type { MatchStage, ArenaId, TeamSide } from '@/contracts';
import { formatRefereeRobotLabel } from '@/i18n/formatRefereeNotice';
import {
  resolveLanguagePreference,
  type LanguagePreference,
  type SupportedLanguage,
} from '@/i18n/I18nProvider';
import type { HudNoticeEntry, HudNoticeTone } from '../../hudTypes';
import { getRobotFullLabel } from '../robotRosterMeta';
import { formatSecondsAsMatchClock, isActiveMatchClockStage, NON_MATCH_LOG_CLOCK } from './noticeClock';

export interface RefereeNoticeCandidate {
  seq: number;
  timestampSec: number;
  code?: string;
  message: string;
  tone?: HudNoticeTone;
  targetTeam?: 0 | 1 | 2;
}

export interface RefereeNoticeFormatContext {
  stage: MatchStage;
  pausedFromStage?: MatchStage;
  arenaId?: ArenaId;
  matchRemainingSeconds?: number;
  resetSequence?: number;
  viewerTeam: TeamSide;
  localRobotId: number | null;
  language?: LanguagePreference | SupportedLanguage;
}

export function isEnglishLanguage(lang?: LanguagePreference | SupportedLanguage): boolean {
  if (!lang || lang === 'zh-CN') return false;
  if (lang === 'en-US') return true;
  return resolveLanguagePreference(lang) === 'en-US';
}

export function createNoticeWriter(evt: RefereeNoticeCandidate, ctx: RefereeNoticeFormatContext) {
  const en = isEnglishLanguage(ctx.language);
  const pick = (zh: string, enText: string) => (en ? enText : zh);
  const sideLabel = (t: 'red' | 'blue') => (en ? (t === 'blue' ? 'Blue' : 'Red') : t === 'blue' ? '蓝方' : '红方');
  const clockText = isActiveMatchClockStage(ctx.stage, ctx.pausedFromStage, ctx.arenaId)
    ? formatSecondsAsMatchClock(
        evt.timestampSec > 0 ? evt.timestampSec : (ctx.matchRemainingSeconds ?? 0),
      )
    : NON_MATCH_LOG_CLOCK;
  const baseId = `ref-${ctx.resetSequence ?? 0}-${evt.seq}`;
  const make = (message: string, tone: HudNoticeTone, suffix = ''): HudNoticeEntry => ({
    id: suffix ? `${baseId}-${suffix}` : baseId,
    timestamp24h: clockText,
    message,
    tone,
  });
  const teamTone = (
    team: 'red' | 'blue' | null,
    goodForTeam = true,
    neutralTone: HudNoticeTone = 'info',
  ): HudNoticeTone => {
    if (!team || ctx.viewerTeam === 'spectator') return neutralTone;
    return (ctx.viewerTeam === team) === goodForTeam ? 'success' : 'error';
  };
  const persp = (
    subject: 'red' | 'blue' | null,
    ownMsg: string,
    enemyMsg: string,
    specMsg: string,
    ownIsGood = true,
    specTone: HudNoticeTone = 'info',
  ): HudNoticeEntry[] => {
    const text = !subject || ctx.viewerTeam === 'spectator'
      ? specMsg
      : ctx.viewerTeam === subject ? ownMsg : enemyMsg;
    return [make(text, teamTone(subject, ownIsGood, specTone))];
  };
  const robotLabel = (id: number | null) =>
    id ? (en ? formatRefereeRobotLabel(id, true) : getRobotFullLabel(id)) : pick('机器人', 'Robot');

  return { pick, sideLabel, make, teamTone, persp, robotLabel };
}

export type NoticeWriter = ReturnType<typeof createNoticeWriter>;
