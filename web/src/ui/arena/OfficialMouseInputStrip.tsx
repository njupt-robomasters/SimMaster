import React from 'react';
import { SM_THEME } from './arenaTheme';

export interface OfficialMouseInputStripProps {
  /** Primary (LMB) held state */
  leftHeld?: boolean;
  /** Secondary (RMB) held state */
  rightHeld?: boolean;
  /** Middle button or active wheel tick state */
  middleHeld?: boolean;
  /** Latest wheel scroll direction for subtle feedback */
  wheelDirection?: -1 | 0 | 1;
  /** Live trigger keys display (e.g. "LMB 发射 · F 能量机关") */
  triggerText?: string;
  /** Live control keys display (e.g. "W A S D · SHIFT 小陀螺") */
  controlText?: string;
  /** Pointer-lock capture active */
  pointerCaptured?: boolean;
  /** Whether robot / input device link is online */
  connected?: boolean;
  /** Auto-aim lock indicator */
  autoAimLocked?: boolean;
  autoAimTargetLabel?: string;
  width?: number;
  className?: string;
}

/**
 * Exact 1:1 port of native `OfficialMouseInputStrip` (`OfficialHudStrips.cs`),
 * anchored directly below the 396×226 Minimap at bottom-right.
 */
export function OfficialMouseInputStrip({
  leftHeld = false,
  rightHeld = false,
  middleHeld = false,
  wheelDirection = 0,
  triggerText = '',
  controlText = '',
  pointerCaptured = false,
  connected = true,
  autoAimLocked = false,
  autoAimTargetLabel,
  width = 418,
  className = '',
}: OfficialMouseInputStripProps) {
  const wheelActive = middleHeld || wheelDirection !== 0;

  return (
    <div
      className={`pointer-events-none select-none flex items-center justify-between gap-2 px-1 py-0.5 ${className}`}
      style={{ width, height: 44 }}
      data-official-mouse-strip
    >
      {/* Left: Dual-row Trigger / Control telemetry strips matching OfficialHudStrips.cs */}
      <div className="flex-1 min-w-0 flex flex-col gap-[3px]">
        {/* Row 1: 触发 + Capture & Auto-Aim status pills */}
        <div className="flex items-center gap-1.5 h-[18px]">
          <span
            className="w-[38px] shrink-0 text-[11px] font-medium text-[#B5C2D2]"
            style={{ textShadow: '0.6px 0.7px 0 #06090F' }}
          >
            触发
          </span>
          <div className="flex-1 min-w-0 h-[17px] rounded-[2px] bg-[rgba(16,28,41,0.67)] border border-[#24374E]/70 px-1.5 flex items-center justify-between gap-1.5 overflow-hidden">
            <span
              className="truncate font-mono text-[10.5px] text-[#E4EEF8]"
              style={{ textShadow: '0.6px 0.7px 0 #06090F' }}
            >
              {triggerText || (leftHeld ? 'LMB 发射' : rightHeld ? 'RMB 自瞄' : '—')}
            </span>
            <div className="shrink-0 flex items-center gap-1">
              {autoAimLocked && (
                <span className="px-1 py-0 rounded-[2px] text-[9px] font-mono font-bold bg-[#E63946]/25 text-[#FF8C94] border border-[#E63946]/60">
                  锁定{autoAimTargetLabel ? ` ${autoAimTargetLabel}` : ''}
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
                {pointerCaptured ? '视角已捕获' : '自由光标'}
              </span>
            </div>
          </div>
        </div>

        {/* Row 2: 控制 */}
        <div className="flex items-center gap-1.5 h-[18px]">
          <span
            className="w-[38px] shrink-0 text-[11px] font-medium text-[#B5C2D2]"
            style={{ textShadow: '0.6px 0.7px 0 #06090F' }}
          >
            控制
          </span>
          <div className="flex-1 min-w-0 h-[17px] rounded-[2px] bg-[rgba(16,28,41,0.67)] border border-[#24374E]/70 px-1.5 flex items-center justify-between gap-1.5 overflow-hidden">
            <span
              className="truncate font-mono text-[10.5px] text-[#60D7FC]"
              style={{ textShadow: '0.6px 0.7px 0 #06090F' }}
            >
              {controlText || 'WASD 待机'}
            </span>
            {wheelDirection !== 0 && (
              <span className="shrink-0 font-mono text-[9.5px] text-[#39E2FF]">
                {wheelDirection > 0 ? '滚轮 ▲' : '滚轮 ▼'}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Right: Exact Vector Mouse Glyph + Vertical Online Pip */}
      <div className="shrink-0 flex items-center gap-1.5 pr-0.5">
        <svg
          width="24"
          height="34"
          viewBox="0 0 24 34"
          fill="none"
          aria-label="鼠标按键实时状态"
        >
          {/* Mouse Body */}
          <rect
            x="2"
            y="2"
            width="20"
            height="30"
            rx="9.5"
            fill="rgba(29, 36, 48, 0.78)"
            stroke="#B4C8DC"
            strokeWidth="1.25"
          />

          {/* Left Button Fill */}
          {leftHeld && (
            <path
              d="M 3.2 11.5 C 3.2 6.2 6.8 3.2 11.4 3.2 L 11.4 15.2 L 3.2 15.2 Z"
              fill={SM_THEME.gold}
            />
          )}

          {/* Right Button Fill */}
          {rightHeld && (
            <path
              d="M 12.6 3.2 C 17.2 3.2 20.8 6.2 20.8 11.5 L 20.8 15.2 L 12.6 15.2 Z"
              fill="#FF6B6B"
            />
          )}

          {/* Center & Horizontal Divider Lines */}
          <line
            x1="12"
            y1="2.5"
            x2="12"
            y2="15.5"
            stroke="rgba(168, 192, 212, 0.55)"
            strokeWidth="1"
          />
          <line
            x1="2.5"
            y1="15.5"
            x2="21.5"
            y2="15.5"
            stroke="rgba(168, 192, 212, 0.55)"
            strokeWidth="1"
          />

          {/* Scroll Wheel */}
          <rect
            x="10"
            y="5.5"
            width="4"
            height="7.5"
            rx="1.6"
            fill={wheelActive ? '#39E2FF' : '#90A5BD'}
          />
        </svg>

        {/* Connection Status Pip */}
        <span
          aria-label={connected ? '操控链路已连接' : '操控链路离线'}
          className="inline-block w-[3px] h-[22px] rounded-[1px]"
          style={{
            backgroundColor: connected ? SM_THEME.greenBright : '#647488',
            boxShadow: connected ? '0 0 6px rgba(54,217,124,0.6)' : 'none',
          }}
        />
      </div>
    </div>
  );
}
