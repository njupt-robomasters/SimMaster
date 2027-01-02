import React, { useEffect, useRef } from 'react';
import { useI18n } from '@/i18n';
import { SM_THEME } from './arenaTheme';

export const MOUSE_STRIP_HEIGHT = 50;

/** Exact 16 official RoboMaster VT13 keyboard control keys transmitted to the robot. */
export const OFFICIAL_VT13_KEYS = [
  'Q', 'W', 'E', 'R', 'A', 'S', 'D', 'F',
  'G', 'Z', 'X', 'C', 'V', 'B', 'SHIFT', 'CTRL',
] as const;

const VT13_KEY_SET = new Set<string>(OFFICIAL_VT13_KEYS);
const MOUSE_CONTROL_TOKENS = new Set<string>(['LMB', 'RMB', 'MMB', 'SCROLL▲', 'SCROLL▼']);

function normalizeOfficialControlToken(raw: string): string | null {
  const token = raw.trim().toUpperCase();
  if (!token) return null;
  if (VT13_KEY_SET.has(token) || MOUSE_CONTROL_TOKENS.has(token)) return token;
  if (token.startsWith('KEY') && token.length === 4) {
    const letter = token.slice(3);
    if (VT13_KEY_SET.has(letter)) return letter;
  }
  if (token === 'SHIFTLEFT' || token === 'SHIFTRIGHT') return 'SHIFT';
  if (token === 'CONTROLLEFT' || token === 'CONTROLRIGHT' || token === 'CONTROL') return 'CTRL';
  return null;
}

/**
 * Strictly filters the official `控制` row to the 16 VT13 keys + active mouse/scroll inputs.
 * Returns empty string when idle (never emits `WASD 待机` or non-VT13 keys).
 */
export function filterOfficialControlInput(
  rawControlText = '',
  mouseState?: {
    leftHeld?: boolean;
    rightHeld?: boolean;
    middleHeld?: boolean;
    wheelDirection?: -1 | 0 | 1;
  },
): string {
  const accepted: string[] = [];
  const pushUnique = (tok: string) => {
    if (!accepted.includes(tok)) accepted.push(tok);
  };

  for (const part of rawControlText.split(/[\s,·+|/]+/)) {
    const normalized = normalizeOfficialControlToken(part);
    if (normalized) pushUnique(normalized);
  }

  if (mouseState?.leftHeld) pushUnique('LMB');
  if (mouseState?.rightHeld) pushUnique('RMB');
  if (mouseState?.middleHeld) pushUnique('MMB');
  if (mouseState?.wheelDirection && mouseState.wheelDirection > 0) pushUnique('SCROLL▲');
  else if (mouseState?.wheelDirection && mouseState.wheelDirection < 0) pushUnique('SCROLL▼');

  return accepted.join(' ');
}

export interface OfficialMouseInputStripProps {
  /** Primary (LMB) held state */
  leftHeld?: boolean;
  /** Secondary (RMB) held state */
  rightHeld?: boolean;
  /** Middle button or active wheel tick state */
  middleHeld?: boolean;
  /** Latest wheel scroll direction for subtle feedback */
  wheelDirection?: -1 | 0 | 1;
  /** Optional explicit mouse movement delta X (negative = left, positive = right) */
  mouseMoveX?: number;
  /** Optional explicit mouse movement delta Y (negative = up, positive = down) */
  mouseMoveY?: number;
  /** Live trigger keys display (blank when idle) */
  triggerText?: string;
  /** Live control keys display (strictly filtered to 16 VT13 keys + mouse/scroll; blank when idle) */
  controlText?: string;
  /** Pointer-lock capture active */
  pointerCaptured?: boolean;
  /** Whether robot / VTM input device link is online */
  connected?: boolean;
  /** VTM serial port TX indicator (defaults to `connected`) */
  vtmSerialActive?: boolean;
  /** Custom controller serial port TX indicator */
  customControllerSerialActive?: boolean;
  /** Auto-aim lock indicator */
  autoAimLocked?: boolean;
  autoAimTargetLabel?: string;
  width?: number;
  className?: string;
}

/**
 * Official bottom-right `触发` / `控制` input telemetry strip (`400px` default width),
 * matching `OFFICIAL_MINIMAP_WIDTH = 400` and `HudConsole` above it:
 * - Blank idle `触发` / `控制` fields (zero `WASD 待机` placeholder).
 * - `控制` strictly filtered to the 16 official VT13 keys + mouse/scroll.
 * - Vector mouse glyph with 4-way movement direction highlights + dual serial status lamps.
 */
const ARROW_IDLE = 'rgba(148, 168, 190, 0.28)';
const ARROW_LIT = '#39E2FF';
const DIR_UP = 1;
const DIR_DOWN = 2;
const DIR_LEFT = 4;
const DIR_RIGHT = 8;

function applyArrowDomState(el: SVGPathElement | null, active: boolean): void {
  if (!el) return;
  el.setAttribute('stroke', active ? ARROW_LIT : ARROW_IDLE);
  el.setAttribute('stroke-width', active ? '1.5' : '1.1');
  el.setAttribute('data-active', active ? 'true' : 'false');
}

export const OfficialMouseInputStrip = React.memo(function OfficialMouseInputStrip({
  leftHeld = false,
  rightHeld = false,
  middleHeld = false,
  wheelDirection = 0,
  mouseMoveX,
  mouseMoveY,
  triggerText = '',
  controlText = '',
  pointerCaptured = false,
  connected = true,
  vtmSerialActive,
  customControllerSerialActive = false,
  autoAimLocked = false,
  autoAimTargetLabel,
  width = 400,
  className = '',
}: OfficialMouseInputStripProps) {
  const { t } = useI18n();
  const upPathRef = useRef<SVGPathElement | null>(null);
  const downPathRef = useRef<SVGPathElement | null>(null);
  const leftPathRef = useRef<SVGPathElement | null>(null);
  const rightPathRef = useRef<SVGPathElement | null>(null);
  const dirMaskRef = useRef<number>(0);
  const decayTimerRef = useRef<number | null>(null);
  const lastMoveAtRef = useRef<number>(0);

  const hasExplicitMove = mouseMoveX !== undefined || mouseMoveY !== undefined;

  useEffect(() => {
    if (hasExplicitMove || typeof window === 'undefined') {
      return;
    }

    const applyMask = (nextMask: number) => {
      const prevMask = dirMaskRef.current;
      const diff = nextMask ^ prevMask;
      if (diff === 0) return;
      dirMaskRef.current = nextMask;
      if (diff & DIR_UP) applyArrowDomState(upPathRef.current, Boolean(nextMask & DIR_UP));
      if (diff & DIR_DOWN) applyArrowDomState(downPathRef.current, Boolean(nextMask & DIR_DOWN));
      if (diff & DIR_LEFT) applyArrowDomState(leftPathRef.current, Boolean(nextMask & DIR_LEFT));
      if (diff & DIR_RIGHT) applyArrowDomState(rightPathRef.current, Boolean(nextMask & DIR_RIGHT));
    };

    const scheduleDecayCheck = () => {
      if (decayTimerRef.current !== null) return;
      const check = () => {
        const elapsed = performance.now() - lastMoveAtRef.current;
        if (elapsed >= 135) {
          decayTimerRef.current = null;
          applyMask(0);
        } else {
          decayTimerRef.current = window.setTimeout(check, Math.max(16, Math.ceil(140 - elapsed)));
        }
      };
      decayTimerRef.current = window.setTimeout(check, 140);
    };

    const onMouseMove = (e: MouseEvent) => {
      const dx = e.movementX || 0;
      const dy = e.movementY || 0;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
      let mask = 0;
      if (dy < -0.5) mask |= DIR_UP;
      else if (dy > 0.5) mask |= DIR_DOWN;
      if (dx < -0.5) mask |= DIR_LEFT;
      else if (dx > 0.5) mask |= DIR_RIGHT;
      lastMoveAtRef.current = performance.now();
      applyMask(mask);
      scheduleDecayCheck();
    };

    window.addEventListener('mousemove', onMouseMove, { passive: true });
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      if (decayTimerRef.current !== null) {
        window.clearTimeout(decayTimerRef.current);
        decayTimerRef.current = null;
      }
      applyMask(0);
    };
  }, [hasExplicitMove]);

  const wheelActive = middleHeld || wheelDirection !== 0;
  const moveDx = mouseMoveX ?? 0;
  const moveDy = mouseMoveY ?? 0;
  const moveLeft = hasExplicitMove ? moveDx < -0.5 : Boolean(dirMaskRef.current & DIR_LEFT);
  const moveRight = hasExplicitMove ? moveDx > 0.5 : Boolean(dirMaskRef.current & DIR_RIGHT);
  const moveUp = hasExplicitMove ? moveDy < -0.5 : Boolean(dirMaskRef.current & DIR_UP);
  const moveDown = hasExplicitMove ? moveDy > 0.5 : Boolean(dirMaskRef.current & DIR_DOWN);

  const trimmedTrigger = triggerText.trim();
  const mouseFallbackTrigger = [leftHeld ? 'LMB' : '', rightHeld ? 'RMB' : '', middleHeld ? 'MMB' : '']
    .filter(Boolean)
    .join(' ');
  const resolvedTriggerText = trimmedTrigger || mouseFallbackTrigger;

  const resolvedControlText = filterOfficialControlInput(controlText, {
    leftHeld,
    rightHeld,
    middleHeld,
    wheelDirection,
  });

  const vtmActive = vtmSerialActive ?? connected;
  const customSerialActive = Boolean(customControllerSerialActive);
  const arrowIdle = ARROW_IDLE;
  const arrowLit = ARROW_LIT;

  return (
    <div
      className={`pointer-events-none select-none flex items-center justify-between gap-2 px-1 py-0.5 ${className}`}
      style={{ width, height: MOUSE_STRIP_HEIGHT }}
      data-official-mouse-strip
    >
      {/* Left: Official dual-row 触发 / 控制 bars (blank when idle) */}
      <div className="flex-1 min-w-0 flex flex-col gap-[4px]">
        {/* Row 1: 触发 */}
        <div className="flex items-center gap-1.5 h-[20px]">
          <span
            className="w-[46px] shrink-0 text-[11px] font-medium text-[#B5C2D2] truncate"
            style={{ textShadow: '0.6px 0.7px 0 #06090F' }}
          >
            {t('web.mouseStrip.trigger')}
          </span>
          <div className="flex-1 min-w-0 h-[19px] rounded-[2px] bg-[rgba(24,32,44,0.72)] border border-[#4E5A6A]/70 px-1.5 flex items-center justify-between gap-1.5 overflow-hidden">
            <span
              className="truncate font-mono text-[10.5px] text-[#E4EEF8]"
              style={{ textShadow: '0.6px 0.7px 0 #06090F' }}
              data-mouse-trigger-text
            >
              {resolvedTriggerText}
            </span>
            <div className="shrink-0 flex items-center gap-1">
              {autoAimLocked && (
                <span className="px-1 py-0 rounded-[2px] text-[9px] font-mono font-bold bg-[#E63946]/25 text-[#FF8C94] border border-[#E63946]/60">
                  {t('web.mouseStrip.locked')}{autoAimTargetLabel ? ` ${autoAimTargetLabel}` : ''}
                </span>
              )}
              <span
                className="px-1 py-0 rounded-[2px] text-[9px] font-mono font-semibold"
                style={{
                  backgroundColor: pointerCaptured
                    ? 'rgba(54, 217, 124, 0.18)'
                    : 'rgba(100, 116, 136, 0.22)',
                  color: pointerCaptured ? SM_THEME.greenBright : '#8FA6BF',
                  border: `1px solid ${
                    pointerCaptured ? 'rgba(54,217,124,0.45)' : 'rgba(100,116,136,0.35)'
                  }`,
                }}
              >
                {pointerCaptured ? t('web.mouseStrip.pointerCaptured') : t('web.mouseStrip.freeCursor')}
              </span>
            </div>
          </div>
        </div>

        {/* Row 2: 控制 (strictly 16 official VT13 keys + mouse/scroll, blank when idle) */}
        <div className="flex items-center gap-1.5 h-[22px]">
          <span
            className="w-[46px] shrink-0 text-[11px] font-medium text-[#B5C2D2] truncate"
            style={{ textShadow: '0.6px 0.7px 0 #06090F' }}
          >
            {t('web.mouseStrip.control')}
          </span>
          <div className="flex-1 min-w-0 h-[21px] rounded-[2px] bg-[rgba(16,24,34,0.78)] border border-[#4A6658]/80 px-1.5 flex items-center justify-between gap-1.5 overflow-hidden">
            <span
              className="truncate font-mono text-[10.5px] text-[#60D7FC]"
              style={{ textShadow: '0.6px 0.7px 0 #06090F' }}
              data-mouse-control-text
            >
              {resolvedControlText}
            </span>
            {wheelDirection !== 0 && (
              <span className="shrink-0 font-mono text-[9.5px] text-[#39E2FF]">
                {wheelDirection > 0 ? t('web.mouseStrip.wheelUp') : t('web.mouseStrip.wheelDown')}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Right: Vector Mouse Glyph with 4-way movement highlights + Dual Serial Status Lamps */}
      <div className="shrink-0 flex items-center gap-1.5 pr-0.5">
        <svg
          width="32"
          height="40"
          viewBox="0 0 32 40"
          fill="none"
          aria-label={t('web.mouseStrip.mouseStatusAria')}
        >
          {/* Up movement chevron */}
          <path
            ref={upPathRef}
            d="M 13.5 3.8 L 16 1.2 L 18.5 3.8"
            stroke={moveUp ? arrowLit : arrowIdle}
            strokeWidth={moveUp ? 1.5 : 1.1}
            strokeLinecap="round"
            strokeLinejoin="round"
            data-mouse-dir="up"
            data-active={moveUp ? 'true' : 'false'}
          />
          {/* Down movement chevron */}
          <path
            ref={downPathRef}
            d="M 13.5 36.2 L 16 38.8 L 18.5 36.2"
            stroke={moveDown ? arrowLit : arrowIdle}
            strokeWidth={moveDown ? 1.5 : 1.1}
            strokeLinecap="round"
            strokeLinejoin="round"
            data-mouse-dir="down"
            data-active={moveDown ? 'true' : 'false'}
          />
          {/* Left movement chevron */}
          <path
            ref={leftPathRef}
            d="M 4.0 17.5 L 1.4 20 L 4.0 22.5"
            stroke={moveLeft ? arrowLit : arrowIdle}
            strokeWidth={moveLeft ? 1.5 : 1.1}
            strokeLinecap="round"
            strokeLinejoin="round"
            data-mouse-dir="left"
            data-active={moveLeft ? 'true' : 'false'}
          />
          {/* Right movement chevron */}
          <path
            ref={rightPathRef}
            d="M 28.0 17.5 L 30.6 20 L 28.0 22.5"
            stroke={moveRight ? arrowLit : arrowIdle}
            strokeWidth={moveRight ? 1.5 : 1.1}
            strokeLinecap="round"
            strokeLinejoin="round"
            data-mouse-dir="right"
            data-active={moveRight ? 'true' : 'false'}
          />

          {/* Mouse Body */}
          <rect
            x="6.5"
            y="6"
            width="19"
            height="28"
            rx="9"
            fill="rgba(29, 36, 48, 0.78)"
            stroke="#B4C8DC"
            strokeWidth="1.2"
          />

          {/* Left Button Fill */}
          {leftHeld && (
            <path
              d="M 7.7 15.0 C 7.7 10.0 11.1 7.2 15.4 7.2 L 15.4 18.2 L 7.7 18.2 Z"
              fill={SM_THEME.gold}
            />
          )}

          {/* Right Button Fill */}
          {rightHeld && (
            <path
              d="M 16.6 7.2 C 20.9 7.2 24.3 10.0 24.3 15.0 L 24.3 18.2 L 16.6 18.2 Z"
              fill="#FF6B6B"
            />
          )}

          {/* Center & Horizontal Divider Lines */}
          <line
            x1="16"
            y1="6.5"
            x2="16"
            y2="18.5"
            stroke="rgba(168, 192, 212, 0.55)"
            strokeWidth="1"
          />
          <line
            x1="7"
            y1="18.5"
            x2="25"
            y2="18.5"
            stroke="rgba(168, 192, 212, 0.55)"
            strokeWidth="1"
          />

          {/* Scroll Wheel */}
          <rect
            x="14.2"
            y="9.2"
            width="3.6"
            height="7"
            rx="1.5"
            fill={wheelActive ? '#39E2FF' : '#90A5BD'}
          />
        </svg>

        {/* Dual vertical serial status indicators: VTM serial + Custom Controller serial */}
        <div className="flex items-center gap-[3px]" data-serial-status-pair>
          <span
            aria-label={vtmActive ? t('web.mouseStrip.vtmConnectedAria') : t('web.mouseStrip.vtmOfflineAria')}
            data-serial-indicator="vtm"
            data-active={vtmActive ? 'true' : 'false'}
            className="inline-block w-[3px] h-[24px] rounded-[1px]"
            style={{
              backgroundColor: vtmActive ? SM_THEME.greenBright : '#5A6878',
              boxShadow: vtmActive ? '0 0 6px rgba(54,217,124,0.55)' : 'none',
            }}
          />
          <span
            aria-label={customSerialActive ? t('web.mouseStrip.customSerialActiveAria') : t('web.mouseStrip.customSerialIdleAria')}
            data-serial-indicator="custom-controller"
            data-active={customSerialActive ? 'true' : 'false'}
            className="inline-block w-[3px] h-[24px] rounded-[1px]"
            style={{
              backgroundColor: customSerialActive ? SM_THEME.greenBright : '#5A6878',
              boxShadow: customSerialActive ? '0 0 6px rgba(54,217,124,0.55)' : 'none',
            }}
          />
        </div>
      </div>
    </div>
  );
});
