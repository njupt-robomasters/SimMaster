import { MatchStage, type MatchSnapshot } from '@/contracts';
import type { ToastKind } from '@/store/types';
import {
  createLanguageTranslator,
  resolveLanguagePreference,
  type LanguagePreference,
  type SupportedLanguage,
} from './I18nProvider';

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

const ROLE_KEY: Readonly<Record<number, string>> = {
  1: 'web.robotRole.heavy',
  2: 'web.robotRole.engineer',
  3: 'web.robotRole.infantry',
  4: 'web.robotRole.infantry',
  5: 'web.robotRole.infantry',
  6: 'web.robotRole.aerial',
  7: 'web.robotRole.sentry',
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
  const t = createLanguageTranslator(en ? 'en-US' : 'zh-CN');
  const side = en ? t(isBlue ? 'web.team.blue' : 'web.team.red') : t(isBlue ? 'web.team.blueShort' : 'web.team.redShort');
  const roleKey = ROLE_KEY[slot];
  const role = roleKey ? t(roleKey) : t('web.robotRole.unit', slot);
  return `${side} ${slot} ${role}`;
}

export function formatParticipantNotice(
  member: { robotId: number; displayName: string; kind: 'lost' | 'restored' | 'left' },
  language?: LanguagePreference,
): string {
  const en = isEnglish(language);
  const t = createLanguageTranslator(en ? 'en-US' : 'zh-CN');
  const label = member.robotId > 0 ? formatRefereeRobotLabel(member.robotId, en) : '';
  const name = member.displayName.replace(/[\r\n]+/g, ' ').trim();
  const who = label && name ? `${label} · ${name}` : label || name;
  const actionKey =
    member.kind === 'lost'
      ? 'web.refNotice.participantDisconnected'
      : member.kind === 'left'
        ? 'web.refNotice.participantLeft'
        : 'web.refNotice.participantReconnected';
  return `${who} ${t(actionKey)}`;
}

export function formatSignedDelta(delta: number): string {
  const rounded = Math.round(delta);
  return rounded >= 0 ? `+${rounded}` : `${rounded}`;
}
