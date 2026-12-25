import React, { useState } from 'react';
import type { MatchRobotSnapshot, MatchSnapshot } from '@/contracts';
import type { HudTelemetryLinks, MouseInputDisplayState } from './hudTypes';
import {
  computeRobotUnitStatus,
  computeSlantedPolygon,
  getRobotNumber,
  getRobotRoleLabel,
  isKeyActive,
  robotSupportsLevel,
  TACTICAL_COLORS,
} from './hudUtils';

export interface BottomLeftStatusPanelProps {
  robot: MatchRobotSnapshot | undefined;
  snapshot: MatchSnapshot;
  activeKeys?: ReadonlySet<string> | Readonly<Record<string, boolean>>;
  mouseInput?: MouseInputDisplayState;
  moduleLinks?: Partial<HudTelemetryLinks>;
  onQuickKeyAction?: (code: string) => void;
}

interface KeyCapDef {
  code: string;
  label: string;
  hint: string;
}

const KEY_GROUP_MOVEMENT: readonly KeyCapDef[] = [
  { code: 'KeyW', label: 'W', hint: '前' },
  { code: 'KeyA', label: 'A', hint: '左' },
  { code: 'KeyS', label: 'S', hint: '后' },
  { code: 'KeyD', label: 'D', hint: '右' },
  { code: 'KeyQ', label: 'Q', hint: '陀螺' },
  { code: 'Space', label: 'Space', hint: '跳跃' },
  { code: 'ControlLeft', label: 'Ctrl', hint: '折叠' },
  { code: 'ShiftLeft', label: 'Shift', hint: '超电' },
];

const KEY_GROUP_ECONOMY: readonly KeyCapDef[] = [
  { code: 'KeyO', label: 'O', hint: '购弹' },
  { code: 'KeyH', label: 'H', hint: '回血' },
  { code: 'F1', label: 'F1', hint: '复活' },
];

const KEY_GROUP_TACTICAL: readonly KeyCapDef[] = [
  { code: 'Digit1', label: '1-5', hint: '视角' },
  { code: 'Tab', label: 'Tab', hint: '面板' },
  { code: 'KeyR', label: 'R', hint: '回正' },
  { code: 'KeyF', label: 'F', hint: '神符' },
];

function KeyCapBadge({
  def,
  pressed,
  onClick,
}: {
  def: KeyCapDef;
  pressed: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="pointer-events-auto flex flex-col items-center justify-center rounded-[3px] border px-1.5 py-0.5 leading-tight transition active:scale-95"
      style={{
        minWidth: def.label.length > 2 ? 36 : 24,
        background: pressed ? 'rgba(0, 180, 216, 0.34)' : 'rgba(15, 22, 34, 0.85)',
        borderColor: pressed ? '#52E8FF' : 'rgba(100, 116, 139, 0.45)',
        color: pressed ? '#FFFFFF' : '#DCE8F5',
        boxShadow: pressed ? '0 0 8px rgba(0, 180, 216, 0.55)' : undefined,
      }}
      title={def.hint}
    >
      <span className="font-mono text-[10px] font-bold">{def.label}</span>
      <span className="text-[8px] text-slate-400">{def.hint}</span>
    </button>
  );
}

function MouseTriggerGlyph({ mouse }: { mouse: MouseInputDisplayState }) {
  return (
    <div
      className="flex items-center gap-2 rounded-[3px] border border-slate-500/40 px-2 py-1"
      style={{ background: 'rgba(15, 22, 34, 0.84)' }}
    >
      <svg width="20" height="28" viewBox="0 0 20 28" aria-label="鼠标触发指示">
        <rect
          x="1"
          y="1"
          width="18"
          height="26"
          rx="9"
          fill="#1A2230"
          stroke={mouse.connected === false ? '#64748B' : '#B4C8DC'}
          strokeWidth="1.2"
        />
        {/* Left button */}
        <path
          d="M2,12 V9 A7,7 0 0 1 9.5,2 V12 Z"
          fill={mouse.left ? '#F4C461' : 'rgba(148,163,184,0.12)'}
        />
        {/* Right button */}
        <path
          d="M10.5,2 A7,7 0 0 1 18,9 V12 H10.5 Z"
          fill={mouse.right ? '#FF6B6B' : 'rgba(148,163,184,0.12)'}
        />
        {/* Divider lines */}
        <line x1="10" y1="1.5" x2="10" y2="12" stroke="#88A8C0" strokeWidth="0.9" />
        <line x1="1.5" y1="12" x2="18.5" y2="12" stroke="#88A8C0" strokeWidth="0.9" />
        {/* Middle scroll wheel */}
        <rect
          x="8.2"
          y="4.2"
          width="3.6"
          height="6.2"
          rx="1.5"
          fill={mouse.middle ? '#39E2FF' : '#90A5BD'}
        />
      </svg>
      <div className="flex flex-col gap-0.5 text-[9px] leading-none">
        <div className="flex items-center gap-1">
          <span className="text-slate-400">L</span>
          <span
            className="font-mono font-bold"
            style={{ color: mouse.left ? '#F4C461' : '#64748B' }}
          >
            {mouse.left ? 'FIRE' : '—'}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <span className="text-slate-400">M</span>
          <span
            className="font-mono font-bold"
            style={{ color: mouse.middle ? '#39E2FF' : '#64748B' }}
          >
            {mouse.middle ? 'HOLD' : '—'}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <span className="text-slate-400">R</span>
          <span
            className="font-mono font-bold"
            style={{ color: mouse.right ? '#FF6B6B' : '#64748B' }}
          >
            {mouse.right ? 'AIM' : '—'}
          </span>
        </div>
      </div>
    </div>
  );
}

function ModuleLedItem({ label, online }: { label: string; online: boolean }) {
  const color = online ? '#A8F568' : '#FF534F';
  const glow = online ? 'rgba(168, 245, 104, 0.55)' : 'rgba(255, 83, 79, 0.65)';
  return (
    <div className="flex items-center gap-1">
      <span
        className="inline-block h-3 w-1.5"
        style={{
          background: color,
          transform: 'skewX(-20deg)',
          boxShadow: `0 0 6px ${glow}`,
        }}
      />
      <span
        className="text-[10.5px] font-semibold tracking-wide drop-shadow"
        style={{ color: online ? '#FFFFFF' : '#CBD5E1' }}
      >
        {label}
      </span>
    </div>
  );
}

function buffKindLabel(kind: number): string {
  switch (kind) {
    case 1:
      return '防';
    case 2:
      return '疗';
    case 3:
      return '冷';
    case 4:
      return '攻';
    case 5:
      return '易';
    default:
      return 'B';
  }
}

export function BottomLeftStatusPanel({
  robot,
  snapshot,
  activeKeys,
  mouseInput = { left: false, middle: false, right: false, connected: true },
  moduleLinks,
  onQuickKeyAction,
}: BottomLeftStatusPanelProps) {
  const [portraitError, setPortraitError] = useState(false);

  const isBlue = robot ? robot.team === 'blue' : false;
  const factionHex = isBlue ? TACTICAL_COLORS.blue : TACTICAL_COLORS.red;
  const factionGlow = isBlue ? 'rgba(0, 180, 216, 0.45)' : 'rgba(230, 57, 70, 0.45)';
  const hpMax = Math.max(1, robot?.maxHp ?? 200);
  const hpVal = Math.max(0, Math.min(hpMax, robot?.hp ?? 0));
  const hpRatio = hpVal / hpMax;

  const powerLimit = Math.max(1, robot?.chassisPowerLimitWatts || 50);
  const powerVal = Math.max(0, robot?.chassisPowerWatts || 0);
  const powerRatio = Math.min(1, powerVal / powerLimit);
  const superCapRatio = Math.max(0, Math.min(1, robot?.superCapEnergyRatio ?? 0));
  const chassisCutSec = Math.max(0, robot?.chassisCutSeconds ?? 0);
  const overpowerSec = Math.max(0, robot?.overpowerRemainingSeconds ?? 0);

  const statusMeta = robot
    ? computeRobotUnitStatus(robot)
    : { text: '观战', color: '#95ABC6' };

  const showLevel = Boolean(
    robot && snapshot.arenaId === 'rmuc2027_7v7' && robotSupportsLevel(robot.robotId),
  );
  const xpRatio = robot ? Math.max(0, Math.min(1, (robot.experience % 100) / 100)) : 0;

  const links: HudTelemetryLinks = {
    robot: moduleLinks?.robot ?? Boolean(robot?.isOnline),
    radio: moduleLinks?.radio ?? Boolean(robot?.isOnline),
    video: moduleLinks?.video ?? true,
    customClient: moduleLinks?.customClient ?? snapshot.customUiGraphics.length > 0,
    rfid: moduleLinks?.rfid ?? Boolean(robot && (robot.rfidMask1 !== 0 || robot.rfidMask2 !== 0)),
    chassis: moduleLinks?.chassis ?? Boolean(robot && !robot.isDisabled && chassisCutSec <= 0),
    gimbal: moduleLinks?.gimbal ?? Boolean(robot && !robot.isDisabled),
    shooter: moduleLinks?.shooter ?? Boolean(robot && robot.fireLockRemainingSeconds <= 0),
    power: moduleLinks?.power ?? Boolean(robot && chassisCutSec <= 0),
    heatOk: moduleLinks?.heatOk ?? Boolean(robot && !robot.isHeatLocked),
  };

  return (
    <div className="pointer-events-none fixed bottom-2 left-2 z-20 flex origin-bottom-left flex-col gap-1.5 scale-[0.76] sm:bottom-3 sm:left-3 sm:scale-[0.88] lg:scale-100">
      {/* Main Robot Status Cluster (visible when possessing/viewing a robot) */}
      {robot && (
        <div className="flex flex-col gap-1">
          {/* Active Buff Pills */}
          {robot.buffs.length > 0 && (
            <div className="ml-[86px] flex flex-wrap items-center gap-1.5">
              {robot.buffs.slice(0, 5).map((b, idx) => (
                <div
                  key={`${b.kind}-${idx}`}
                  className="flex items-center gap-1 rounded-[3px] border border-sky-400/50 px-1.5 py-0.5 text-[10px] font-bold text-slate-100"
                  style={{ background: 'rgba(15, 22, 34, 0.86)' }}
                >
                  <span className="text-sky-300">{buffKindLabel(b.kind)}</span>
                  <span className="font-mono text-amber-200">
                    {Math.ceil(Math.max(0, b.remainingSeconds))}s
                  </span>
                </div>
              ))}
            </div>
          )}

          {/* Portrait Badge + Slanted HP / Energy / Supercap / Chassis Cut Bars */}
          <div className="flex items-center gap-2.5">
            {/* Circular Robot Portrait / ID Badge + XP Ring */}
            <div className="relative flex h-[76px] w-[76px] shrink-0 items-center justify-center">
              <svg className="h-[76px] w-[76px] -rotate-90" viewBox="0 0 80 80">
                <circle
                  cx="40"
                  cy="40"
                  r="35"
                  fill="rgba(11, 16, 26, 0.90)"
                  stroke={factionHex}
                  strokeWidth="2.5"
                />
                {showLevel && (
                  <circle
                    cx="40"
                    cy="40"
                    r="38"
                    fill="none"
                    stroke="#F4C461"
                    strokeWidth="2"
                    strokeDasharray={2 * Math.PI * 38}
                    strokeDashoffset={2 * Math.PI * 38 * (1 - xpRatio)}
                  />
                )}
              </svg>
              <div className="absolute inset-2 flex items-center justify-center overflow-hidden rounded-full bg-slate-900/90">
                {!portraitError ? (
                  <img
                    src="./assets/images/icons/my_robot_portrait.png"
                    alt={getRobotRoleLabel(robot.robotId)}
                    onError={() => setPortraitError(true)}
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <span className="text-xs font-bold text-slate-200">
                    {getRobotRoleLabel(robot.robotId)}
                  </span>
                )}
              </div>
              {/* Unit number pill */}
              <span
                className="absolute -bottom-1 left-1/2 -translate-x-1/2 rounded-[3px] border border-white/40 px-1.5 py-0.2 font-mono text-[11px] font-black text-white shadow"
                style={{ background: factionHex }}
              >
                {getRobotNumber(robot.robotId)}
              </span>
              {/* Level shield */}
              {showLevel && (
                <span className="absolute -right-0.5 -top-0.5 flex h-5 min-w-[20px] items-center justify-center rounded-full border border-amber-200/90 bg-slate-950 px-1 font-mono text-[9.5px] font-black text-amber-300">
                  L{robot.level}
                </span>
              )}
            </div>

            {/* Bars Stack */}
            <div className="flex w-[278px] flex-col gap-1">
              {/* Slanted HP Bar + Combat Status Diamond */}
              <div className="flex items-center gap-2">
                <div
                  className="relative h-[28px] flex-1 overflow-hidden border border-slate-400/20"
                  style={{
                    background: 'rgba(18, 24, 34, 0.85)',
                    clipPath: computeSlantedPolygon(11),
                  }}
                >
                  <div
                    className="h-full transition-[width] duration-100"
                    style={{
                      width: `${(hpRatio * 100).toFixed(2)}%`,
                      background: factionHex,
                      boxShadow: `0 0 14px ${factionGlow}`,
                    }}
                  />
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center font-mono text-[15px] font-black text-white drop-shadow">
                    {hpVal} / {hpMax}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <span
                    className="inline-block h-3 w-3 rotate-45 border"
                    style={{
                      borderColor: statusMeta.color,
                      background: `${statusMeta.color}33`,
                      boxShadow: `0 0 6px ${statusMeta.color}88`,
                    }}
                  />
                  <span
                    className="text-[12px] font-bold drop-shadow"
                    style={{ color: statusMeta.color }}
                  >
                    {statusMeta.text}
                  </span>
                </div>
              </div>

              {/* 5-second Chassis Power Cut Red Warning Bar */}
              {chassisCutSec > 0 && (
                <div
                  className="relative h-[18px] w-full overflow-hidden border border-red-400/80 animate-pulse"
                  style={{
                    background: 'rgba(68, 12, 18, 0.90)',
                    clipPath: computeSlantedPolygon(7),
                  }}
                  role="alert"
                >
                  <div
                    className="h-full bg-red-500 transition-[width] duration-75"
                    style={{ width: `${Math.min(100, (chassisCutSec / 5) * 100).toFixed(1)}%` }}
                  />
                  <span className="absolute inset-0 flex items-center justify-center font-mono text-[10.5px] font-black text-white drop-shadow">
                    底盘断电保护 · {chassisCutSec.toFixed(1)}s
                  </span>
                </div>
              )}

              {/* Overpower Warning Bar */}
              {overpowerSec > 0 && chassisCutSec <= 0 && (
                <div
                  className="relative h-[16px] w-full overflow-hidden border border-amber-400/70"
                  style={{
                    background: 'rgba(64, 38, 12, 0.86)',
                    clipPath: computeSlantedPolygon(6),
                  }}
                >
                  <div
                    className="h-full bg-amber-500 transition-[width] duration-75"
                    style={{ width: `${Math.min(100, (overpowerSec / 5) * 100).toFixed(1)}%` }}
                  />
                  <span className="absolute inset-0 flex items-center justify-center font-mono text-[10px] font-bold text-slate-950">
                    超功率缓冲 · {overpowerSec.toFixed(1)}s
                  </span>
                </div>
              )}

              {/* Dual Energy & Supercapacitor Slanted Bars */}
              <div className="flex flex-col gap-0.5">
                {/* Chassis Power */}
                <div className="flex items-center gap-1.5">
                  <div
                    className="relative h-2.5 flex-1 overflow-hidden border border-slate-500/30"
                    style={{
                      background: 'rgba(15, 22, 34, 0.85)',
                      clipPath: computeSlantedPolygon(5),
                    }}
                  >
                    <div
                      className="h-full transition-[width] duration-100"
                      style={{
                        width: `${(powerRatio * 100).toFixed(1)}%`,
                        background: powerRatio > 0.9 ? TACTICAL_COLORS.amber : '#38BDF8',
                      }}
                    />
                  </div>
                  <span className="w-[62px] text-right font-mono text-[10px] font-semibold text-sky-200">
                    {Math.round(powerVal)}/{Math.round(powerLimit)}W
                  </span>
                </div>

                {/* Supercapacitor Energy */}
                <div className="flex items-center gap-1.5">
                  <div
                    className="relative h-2.5 flex-1 overflow-hidden border border-slate-500/30"
                    style={{
                      background: 'rgba(15, 22, 34, 0.85)',
                      clipPath: computeSlantedPolygon(5),
                    }}
                  >
                    <div
                      className="h-full transition-[width] duration-100"
                      style={{
                        width: `${(superCapRatio * 100).toFixed(1)}%`,
                        background:
                          superCapRatio < 0.2
                            ? TACTICAL_COLORS.red
                            : superCapRatio < 0.45
                              ? TACTICAL_COLORS.amber
                              : TACTICAL_COLORS.green,
                      }}
                    />
                  </div>
                  <span className="w-[62px] text-right font-mono text-[10px] font-semibold text-emerald-300">
                    CAP {Math.round(superCapRatio * 100)}%
                  </span>
                </div>
              </div>

              {/* XP & Power Limit Caption */}
              <div className="flex items-center gap-3 text-[10.5px] font-semibold drop-shadow">
                {showLevel && (
                  <span className="font-mono text-amber-200">
                    Lv.{robot.level} · {robot.experience} XP
                  </span>
                )}
                <span className="font-mono text-sky-200">
                  底盘上限 {Math.round(powerLimit)}W
                </span>
              </div>
            </div>
          </div>

          {/* 2-Row Module Status LED Strip */}
          <div className="flex flex-col gap-0.5 pl-1 pt-0.5">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
              <ModuleLedItem label="底盘" online={links.chassis} />
              <ModuleLedItem label="云台" online={links.gimbal} />
              <ModuleLedItem label="发射" online={links.shooter} />
              <ModuleLedItem label="供电" online={links.power} />
              <ModuleLedItem label="热量" online={links.heatOk} />
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
              <ModuleLedItem label="机器人" online={links.robot} />
              <ModuleLedItem label="链路" online={links.radio} />
              <ModuleLedItem label="图传" online={links.video} />
              <ModuleLedItem label="自定义UI" online={links.customClient} />
              <ModuleLedItem label="RFID" online={links.rfid} />
            </div>
          </div>
        </div>
      )}

      {/* 3-Group Keycap Strips separated by Dual Vertical Dividers + Mouse Trigger Strip */}
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        {/* Group 1: Movement */}
        <div className="flex items-center gap-1">
          {KEY_GROUP_MOVEMENT.map((k) => (
            <KeyCapBadge
              key={k.code}
              def={k}
              pressed={isKeyActive(activeKeys, k.code)}
              onClick={onQuickKeyAction ? () => onQuickKeyAction(k.code) : undefined}
            />
          ))}
        </div>

        {/* Vertical Divider 1 */}
        <div className="mx-0.5 h-7 w-px bg-slate-400/35" />

        {/* Group 2: Economy & Respawn */}
        <div className="flex items-center gap-1">
          {KEY_GROUP_ECONOMY.map((k) => (
            <KeyCapBadge
              key={k.code}
              def={k}
              pressed={isKeyActive(activeKeys, k.code)}
              onClick={onQuickKeyAction ? () => onQuickKeyAction(k.code) : undefined}
            />
          ))}
        </div>

        {/* Vertical Divider 2 */}
        <div className="mx-0.5 h-7 w-px bg-slate-400/35" />

        {/* Group 3: Tactical & Camera */}
        <div className="flex items-center gap-1">
          {KEY_GROUP_TACTICAL.map((k) => (
            <KeyCapBadge
              key={k.code}
              def={k}
              pressed={isKeyActive(activeKeys, k.code)}
              onClick={onQuickKeyAction ? () => onQuickKeyAction(k.code) : undefined}
            />
          ))}
        </div>

        {/* Mouse Trigger Strip (Left / Middle / Right) */}
        <MouseTriggerGlyph mouse={mouseInput} />
      </div>
    </div>
  );
}
