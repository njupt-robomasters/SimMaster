import React from 'react';
import { useI18n, type SupportedLanguage } from '@/i18n';
import type { PenaltyScreenState } from './hudTypes';

export interface PenaltyScreenProps {
  penalty: PenaltyScreenState | null;
  language?: SupportedLanguage;
}

export interface YellowCardDisplayParts {
  isDual: boolean;
  isBlueOffender: boolean;
  headline: string | null;
  title: string;
  prefix: string;
  countdownSeconds: number;
  countdownText: string;
  suffix: string;
  fullDetailText: string;
}

/**
 * Use the referee timer precision so accumulated substeps do not add a second.
 */
export function formatYellowCardCountdownSeconds(remainingSeconds: number): number {
  const safe = Number.isFinite(remainingSeconds) ? remainingSeconds : 0;
  return Math.max(1, Math.ceil(safe - 1e-8));
}

/**
 * Formats official Yellow Card countdown tail copy (`{sec}s后解除界面遮挡`).
 */
export function formatYellowCardCountdownText(remainingSeconds: number): string {
  return `${formatYellowCardCountdownSeconds(remainingSeconds)}s后解除界面遮挡`;
}

function resolveOffenderIdentity(penalty: PenaltyScreenState): {
  isBlue: boolean;
  slot: number;
} {
  if (typeof penalty.offenderRobotId === 'number' && Number.isFinite(penalty.offenderRobotId) && penalty.offenderRobotId > 0) {
    const id = Math.trunc(penalty.offenderRobotId);
    return { isBlue: id >= 100, slot: id % 100 };
  }
  const labelMatch = penalty.offenderLabel.trim().match(/^([RB])\s*(\d+)/i);
  if (labelMatch) {
    return {
      isBlue: labelMatch[1].toUpperCase() === 'B',
      slot: Number(labelMatch[2]),
    };
  }
  const nameMatch = penalty.robotName.trim().match(/^(红|蓝)方?\s*(\d+)/);
  if (nameMatch) {
    return {
      isBlue: nameMatch[1] === '蓝',
      slot: Number(nameMatch[2]),
    };
  }
  return { isBlue: false, slot: 3 };
}

/**
 * Computes exact official `YellowWarningMask` strings (1:1 RoboMaster 2026 client + Manual p.11).
 */
export function formatYellowCardDisplayParts(
  penalty: PenaltyScreenState, language: SupportedLanguage = 'zh-CN',
): YellowCardDisplayParts {
  const en = language === 'en-US';
  const isDual = Boolean(penalty.isDual || penalty.offenderRobotId === 0);
  const { isBlue, slot } = resolveOffenderIdentity(penalty);
  const teamLetter = isBlue ? 'B' : 'R';
  const teamZh = isBlue ? '蓝方' : '红方';
  const penaltyPct =
    Number.isFinite(penalty.penaltyPercent) && penalty.penaltyPercent > 0
      ? Math.round(penalty.penaltyPercent)
      : 15;
  const countdownSeconds = formatYellowCardCountdownSeconds(penalty.remainingSeconds);
  const countdownText = `${countdownSeconds}s`;
  const suffix = en ? '.' : '后解除界面遮挡';

  if (isDual) {
    const prefix = en ? `Both teams lose ${penaltyPct}% HP. Screen clears in ` : `双方违规，扣血${penaltyPct}%，`;
    return {
      isDual: true,
      isBlueOffender: false,
      headline: null,
      title: en ? 'Yellow cards for both teams' : '双方黄牌',
      prefix,
      countdownSeconds,
      countdownText,
      suffix,
      fullDetailText: `${prefix}${countdownText}${suffix}`,
    };
  }

  const headline = `${teamLetter}${slot}${en ? ' violation' : '违规'}`;
  const isTeammate = penalty.isTeammateOffender === true || penalty.isOffender === false;
  const prefix = en
    ? `${isTeammate ? 'Teammates lose' : 'You lose'} ${penaltyPct}% HP. Screen clears in `
    : isTeammate
      ? `${teamZh}${slot}号机器人违规，队友扣血${penaltyPct}%，`
      : `${teamZh}${slot}号机器人违规，扣血${penaltyPct}%，`;

  return {
    isDual: false,
    isBlueOffender: isBlue,
    headline,
    title: en ? 'Yellow card' : '黄牌警告',
    prefix,
    countdownSeconds,
    countdownText,
    suffix,
    fullDetailText: `${prefix}${countdownText}${suffix}`,
  };
}

/**
 * Shared 584x144 official crimson warning plaque (`MaskTips-Warning-560`):
 * - 2 centered vertical orange-red edge glow bars (left-center & right-center)
 * - Plain text title (`#E2B2B0`) with zero card SVG icon
 * - Detail copy (`#D6B5AE`)
 */
function OfficialCrimsonPenaltyPlaque({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className="pointer-events-none relative flex h-[144px] w-full max-w-[584px] flex-col items-center justify-center px-8"
      style={{
        background:
          'linear-gradient(90deg, rgba(168, 26, 13, 0.92) 0%, rgba(49, 9, 8, 0.94) 22%, rgba(19, 6, 9, 0.96) 50%, rgba(49, 9, 8, 0.94) 78%, rgba(168, 26, 13, 0.92) 100%)',
        borderTop: '1px solid #DE3524',
        borderBottom: '1px solid #DE3524',
        borderLeft: '2px solid #DE3524',
        borderRight: '2px solid #DE3524',
        boxShadow: '0 0 28px 0 rgba(237, 37, 21, 0.50)',
      }}
      data-penalty-plaque="true"
    >
      {/* Two Centered Vertical Orange-Red Edge Glow Bars (MaskTips-Warning-560) */}
      <span
        className="pointer-events-none absolute left-[-2px] top-1/2 h-[64px] w-[5px] -translate-y-1/2"
        style={{
          background: 'linear-gradient(180deg, #FF7A45 0%, #FF4E2A 50%, #FF7A45 100%)',
          boxShadow: '0 0 12px rgba(255, 86, 48, 0.85)',
        }}
        data-plaque-edge-bar="left"
      />
      <span
        className="pointer-events-none absolute right-[-2px] top-1/2 h-[64px] w-[5px] -translate-y-1/2"
        style={{
          background: 'linear-gradient(180deg, #FF7A45 0%, #FF4E2A 50%, #FF7A45 100%)',
          boxShadow: '0 0 12px rgba(255, 86, 48, 0.85)',
        }}
        data-plaque-edge-bar="right"
      />

      <div
        className="text-center text-[28px] font-black tracking-wider sm:text-[30px]"
        style={{ color: '#E2B2B0' }}
        data-penalty-title="true"
      >
        {title}
      </div>

      <div
        className="mt-2.5 text-center text-[16px] font-semibold sm:text-[18px]"
        style={{ color: '#D6B5AE' }}
        data-penalty-body="true"
      >
        {children}
      </div>
    </div>
  );
}

/**
 * ArenaHudRoot removes competition data during a yellow warning. The warning and
 * respawn surfaces leave pointer handling to the simulator controls and the card itself.
 * - Yellow Card (`YellowWarningMask`): dark crimson vignette over 3D/FPV + floating `${R|B}${slot}违规`
 *   headline (omitted on dual yellow) + 584x144 plaque (`黄牌警告` / `双方黄牌`) + integer countdown.
 * - Red Card (`ServerKillMask`): grayscale-only FPV filter (`backdropFilter: 'grayscale(1)'`, transparent
 *   background with ZERO opaque blackout) + compact 584x144 `罚下` plaque.
 */
export function PenaltyScreen({ penalty, language }: PenaltyScreenProps) {
  const { language: ctxLanguage } = useI18n();
  const activeLanguage = language ?? ctxLanguage;
  const en = activeLanguage === 'en-US';
  if (!penalty || (penalty.kind === 'yellow' && penalty.remainingSeconds <= 0)) return null;

  if (penalty.kind === 'red') {
    return (
      <div
        className="pointer-events-none fixed inset-0 z-[8] flex items-center justify-center"
        style={{
          background: 'transparent',
          backdropFilter: 'grayscale(1)',
          WebkitBackdropFilter: 'grayscale(1)',
        }}
        data-penalty-screen="red"
        data-red-card-grayscale="true"
        role="alert"
      >
        <div className="flex w-full max-w-[1600px] flex-col items-center px-6">
          <OfficialCrimsonPenaltyPlaque title={en ? 'Ejected' : '罚下'}>
            {en ? 'Red card for a serious violation. Respawn unavailable.' : '严重违反规则规定；被处以红牌警告，不可复活'}
          </OfficialCrimsonPenaltyPlaque>
        </div>
      </div>
    );
  }

  const parts = formatYellowCardDisplayParts(penalty, activeLanguage);
  const offenderTitleColor = parts.isBlueOffender ? '#38B6FF' : '#F03A30';
  const offenderTitleShadow = parts.isBlueOffender
    ? '0 0 20px rgba(56, 182, 255, 0.55)'
    : '0 0 20px rgba(240, 58, 48, 0.55)';

  return (
    <div
      className="pointer-events-none fixed inset-0 z-[8] flex items-center justify-center"
      style={{
        background:
          'radial-gradient(ellipse 69% 69% at 50% 50%, #040305 0%, #0D0405 63%, #560C09 93%, #AA2410 100%)',
      }}
      data-penalty-screen="yellow"
      data-offender-team={parts.isDual ? 'both' : parts.isBlueOffender ? 'blue' : 'red'}
      role="alert"
    >
      <div
        className="flex w-full max-w-[1600px] flex-col items-center px-6"
        style={{ scale: 'var(--player-mask-scale, 1)' }}
      >
        {parts.headline && (
          <div
            className="mb-12 text-center text-[32px] font-black tracking-wide sm:text-[42px]"
            style={{
              color: offenderTitleColor,
              textShadow: offenderTitleShadow,
            }}
            data-penalty-headline="true"
          >
            {parts.headline}
          </div>
        )}

        <OfficialCrimsonPenaltyPlaque title={parts.title}>
          <span>{parts.prefix}</span>
          <span style={{ color: '#EB5E51' }} data-penalty-countdown="true">
            {parts.countdownText}
          </span>
          <span>{parts.suffix}</span>
        </OfficialCrimsonPenaltyPlaque>
      </div>
    </div>
  );
}
