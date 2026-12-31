import { MatchStage, type MatchSnapshot } from '@/contracts';
import type { ToastKind } from '@/store/types';
import { resolveLanguagePreference, type LanguagePreference, type SupportedLanguage } from './I18nProvider';

export interface RefereeNoticePayload {
  kind: ToastKind;
  message: string;
  dedupeKey: string;
  durationMs?: number;
}

export interface FormatRefereeNoticeContext {
  /** Post-execution authoritative snapshot (Solo / Host) for exact clamped values. */
  snapshot?: MatchSnapshot | null;
  /** Pre-execution snapshot (e.g. Guest Admin before Host reply) for relative deltas. */
  preSnapshot?: MatchSnapshot | null;
  /** Active UI language preference (`auto` | `zh-CN` | `en-US`). Defaults to `zh-CN`. */
  language?: LanguagePreference | SupportedLanguage;
  /** Fallback robot ID when a robot-scoped command omits `targetId`. */
  fallbackRobotId?: number;
}

/** Guest admins only have a pre-command snapshot until the host's verdict arrives. */
export function isRedCardDeferred(snapshot: MatchSnapshot | null | undefined, robotId?: number): boolean {
  if (!snapshot) return false;
  if (robotId !== undefined) {
    const robot = snapshot.robots.find((item) => item.robotId === robotId);
    if (robot?.isRedCardEjected) return false;
    if (robot?.pendingRedCard) return true;
  }
  const stage = snapshot.stage === MatchStage.Paused ? snapshot.pausedFromStage : snapshot.stage;
  return stage === MatchStage.SelfCheck;
}

const ROLE_ZH: Readonly<Record<number, string>> = {
  1: '重装',
  2: '工程',
  3: '步兵',
  4: '步兵',
  5: '步兵',
  6: '空中',
  7: '哨兵',
};

const ROLE_EN: Readonly<Record<number, string>> = {
  1: 'Hero',
  2: 'Engineer',
  3: 'Infantry',
  4: 'Infantry',
  5: 'Infantry',
  6: 'Aerial',
  7: 'Sentry',
};

export function isEnglish(lang?: LanguagePreference | SupportedLanguage): boolean {
  if (!lang) return false;
  if (lang === 'en-US') return true;
  if (lang === 'zh-CN') return false;
  return resolveLanguagePreference(lang) === 'en-US';
}

export function formatRefereeRobotLabel(robotId: number, en = false): string {
  const safeId = Number.isFinite(robotId) && robotId > 0 ? Math.trunc(robotId) : 3;
  const isBlue = safeId >= 100;
  const slot = safeId % 100;
  if (en) {
    const side = isBlue ? 'Blue' : 'Red';
    const role = ROLE_EN[slot] ?? `Unit ${slot}`;
    return `${side} ${slot} ${role}`;
  }
  const side = isBlue ? '蓝' : '红';
  const role = ROLE_ZH[slot] ?? `单位${slot}`;
  return `${side} ${slot} ${role}`;
}

export function formatParticipantNotice(
  member: { robotId: number; displayName: string; kind: 'lost' | 'restored' | 'left' },
  language?: LanguagePreference,
): string {
  const en = isEnglish(language);
  const label = member.robotId > 0 ? formatRefereeRobotLabel(member.robotId, en) : '';
  const name = member.displayName.replace(/[\r\n]+/g, ' ').trim();
  const who = label && name ? label + ' · ' + name : label || name;
  const action = member.kind === 'lost'
    ? (en ? 'disconnected' : '断开连接')
    : member.kind === 'left'
      ? (en ? 'left the room' : '已离开房间')
      : (en ? 'reconnected' : '已恢复连接');
  return who + ' ' + action;
}

export function formatSignedDelta(delta: number): string {
  const rounded = Math.round(delta);
  return rounded >= 0 ? `+${rounded}` : `${rounded}`;
}
