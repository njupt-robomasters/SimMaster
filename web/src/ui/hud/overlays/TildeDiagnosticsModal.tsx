import {
  resolveRobotPowerRails,
  type LanguagePreference,
  type MatchRobotDamageBreakdownSnapshot,
  type MatchRobotSnapshot,
  type MatchSnapshot,
} from '@/contracts';
import { createLanguageTranslator, useI18n } from '@/i18n';
import { getRobotRoleLabel, getRobotShortCode } from '../hudUtils';

/** Official RoboMaster referee module online lamp color (strictly green, zero cyan). */
export const DIAG_ONLINE_COLOR = '#A8FD2D';
/** Official RoboMaster referee module offline/fault lamp color (strictly red, zero cyan). */
export const DIAG_OFFLINE_COLOR = '#FF4545';

export type RobotDamageBreakdown = Pick<MatchRobotDamageBreakdownSnapshot,
  'projectile17mm' | 'projectile42mm' | 'collision' | 'moduleOffline' | 'penalty' | 'offline'
>;

export interface DamageBreakdownRow {
  key: Exclude<keyof RobotDamageBreakdown, 'offline'>;
  label: string;
  amount: number;
  percent: number;
}

export type DiagnosticModuleKey =
  | 'armor0'
  | 'armor1'
  | 'armor2'
  | 'armor3'
  | 'speedMonitor'
  | 'vtm'
  | 'rfid'
  | 'wifi'
  | 'lightBar'
  | 'superCap'
  | 'chassisPower'
  | 'gimbalPower'
  | 'shooterPower';

export interface DiagnosticModuleEntry {
  key: DiagnosticModuleKey;
  label: string;
  group: 'core' | 'power';
  online: boolean;
}

export interface TildeDiagnosticsModalProps {
  localRobot: MatchRobotSnapshot | undefined;
  snapshot?: Partial<Pick<MatchSnapshot, 'arenaId' | 'stage' | 'pausedFromStage'>>;
  damageBreakdown?: Partial<RobotDamageBreakdown>;
  moduleStatusOverrides?: Partial<Record<DiagnosticModuleKey, boolean>>;
  hudScale?: number;
}

function sanitizeNonNegativeInt(val: number | undefined): number {
  if (val === undefined || !Number.isFinite(val)) return 0;
  return Math.max(0, Math.round(val));
}

/** Computes the 5 official damage breakdown rows and percentages (reset on respawn). */
export function computeDamageBreakdownRows(
  localRobot: MatchRobotSnapshot | undefined,
  explicit?: Partial<RobotDamageBreakdown>,
  language: LanguagePreference = 'zh-CN',
): DamageBreakdownRow[] {
  const t = createLanguageTranslator(language);
  const src = explicit ?? localRobot?.damageBreakdown;
  const values = {
    projectile17mm: sanitizeNonNegativeInt(src?.projectile17mm),
    projectile42mm: sanitizeNonNegativeInt(src?.projectile42mm),
    collision: sanitizeNonNegativeInt(src?.collision),
    moduleOffline: sanitizeNonNegativeInt(src?.moduleOffline) + sanitizeNonNegativeInt(src?.offline),
    penalty: sanitizeNonNegativeInt(src?.penalty),
  };

  const total =
    values.projectile17mm +
    values.projectile42mm +
    values.collision +
    values.moduleOffline +
    values.penalty;

  const pct = (n: number) => (total > 0 ? Math.round((n / total) * 100) : 0);

  return [
    { key: 'projectile17mm', label: t('web.diag.damage17mm'), amount: values.projectile17mm, percent: pct(values.projectile17mm) },
    { key: 'projectile42mm', label: t('web.diag.damage42mm'), amount: values.projectile42mm, percent: pct(values.projectile42mm) },
    { key: 'collision', label: t('web.diag.damageCollision'), amount: values.collision, percent: pct(values.collision) },
    { key: 'moduleOffline', label: src?.offline ? t('web.hud.unitStatus.offline') : t('web.diag.damageModuleOffline'), amount: values.moduleOffline, percent: pct(values.moduleOffline) },
    { key: 'penalty', label: t('web.diag.damagePenalty'), amount: values.penalty, percent: pct(values.penalty) },
  ];
}

/**
 * Derives online/offline state for all 13 referee diagnostic modules:
 * Core (10): Armor 0-3, Speed Monitor (测速模块), VTM (图传), RFID, Wi-Fi, Light Bar (灯条), SuperCap (超级电容)
 * Power Rails (3): Chassis / Gimbal / Shooter Power.
 */
export function computeDiagnosticModules(
  localRobot: MatchRobotSnapshot | undefined,
  overrides?: Partial<Record<DiagnosticModuleKey, boolean>>,
  snapshot?: Partial<Pick<MatchSnapshot, 'arenaId' | 'stage' | 'pausedFromStage'>>,
  language: LanguagePreference = 'zh-CN',
): DiagnosticModuleEntry[] {
  const t = createLanguageTranslator(language);
  const baseOnline = Boolean(localRobot?.isOnline);
  const aliveAndOnline = Boolean(
    localRobot && localRobot.isOnline && localRobot.isAlive && !localRobot.isRedCardEjected,
  );
  const rfidDetected = Boolean(
    localRobot && localRobot.isOnline && (localRobot.rfidMask1 !== 0 || localRobot.rfidMask2 !== 0),
  );
  const rails = resolveRobotPowerRails(localRobot, snapshot);
  const superCapHealthy = Boolean(
    aliveAndOnline &&
      localRobot &&
      Number.isFinite(localRobot.superCapEnergyRatio) &&
      localRobot.superCapEnergyRatio > 0,
  );

  const resolve = (key: DiagnosticModuleKey, fallback: boolean): boolean =>
    overrides?.[key] !== undefined ? Boolean(overrides[key]) : fallback;

  return [
    { key: 'armor0', label: t('web.diag.armorN', 0), group: 'core', online: resolve('armor0', baseOnline) },
    { key: 'armor1', label: t('web.diag.armorN', 1), group: 'core', online: resolve('armor1', baseOnline) },
    { key: 'armor2', label: t('web.diag.armorN', 2), group: 'core', online: resolve('armor2', baseOnline) },
    { key: 'armor3', label: t('web.diag.armorN', 3), group: 'core', online: resolve('armor3', baseOnline) },
    { key: 'speedMonitor', label: t('web.diag.speedMonitor'), group: 'core', online: resolve('speedMonitor', aliveAndOnline && !localRobot?.shooterOffline) },
    { key: 'vtm', label: t('web.hud.module.video'), group: 'core', online: resolve('vtm', baseOnline) },
    { key: 'rfid', label: 'RFID', group: 'core', online: resolve('rfid', rfidDetected) },
    { key: 'wifi', label: 'Wi-Fi', group: 'core', online: resolve('wifi', baseOnline) },
    { key: 'lightBar', label: t('web.diag.lightBar'), group: 'core', online: resolve('lightBar', baseOnline) },
    { key: 'superCap', label: t('web.scope.cat.capacitor'), group: 'core', online: resolve('superCap', superCapHealthy) },
    { key: 'chassisPower', label: t('web.diag.chassisPower'), group: 'power', online: resolve('chassisPower', rails.chassisPowerOn) },
    { key: 'gimbalPower', label: t('web.diag.gimbalPower'), group: 'power', online: resolve('gimbalPower', rails.gimbalPowerOn) },
    { key: 'shooterPower', label: t('web.diag.shooterPower'), group: 'power', online: resolve('shooterPower', rails.shooterPowerOn) },
  ];
}

function DamageKindIcon({ kind }: { kind: DamageBreakdownRow['key'] }) {
  switch (kind) {
    case 'projectile17mm':
      return (
        <svg width="16" height="16" viewBox="0 0 16 16" className="shrink-0" aria-hidden="true">
          <circle cx="8" cy="8" r="6.8" fill="rgba(168,253,45,0.14)" stroke="#A8FD2D" strokeWidth="1.2" />
          <text
            x="8"
            y="8.4"
            textAnchor="middle"
            dominantBaseline="central"
            fill="#E5F9C8"
            fontSize="6.6"
            fontWeight="800"
            fontFamily="Consolas, monospace"
          >
            17
          </text>
        </svg>
      );
    case 'projectile42mm':
      return (
        <svg width="16" height="16" viewBox="0 0 16 16" className="shrink-0" aria-hidden="true">
          <circle cx="8" cy="8" r="6.8" fill="rgba(244,196,97,0.16)" stroke="#E6B84C" strokeWidth="1.2" />
          <text
            x="8"
            y="8.4"
            textAnchor="middle"
            dominantBaseline="central"
            fill="#F9E1A3"
            fontSize="6.6"
            fontWeight="800"
            fontFamily="Consolas, monospace"
          >
            42
          </text>
        </svg>
      );
    case 'collision':
      return (
        <svg width="16" height="16" viewBox="0 0 16 16" className="shrink-0" aria-hidden="true">
          <path
            d="M2.5 8 L6.2 5.2 L5.4 7.5 L8 7.5 L7.2 10.8 L2.5 8 Z M13.5 8 L9.8 10.8 L10.6 8.5 L8 8.5 L8.8 5.2 L13.5 8 Z"
            fill="#E8A94A"
          />
        </svg>
      );
    case 'moduleOffline':
      return (
        <svg width="16" height="16" viewBox="0 0 16 16" className="shrink-0" aria-hidden="true">
          <rect x="2.5" y="2.5" width="11" height="11" rx="2" fill="rgba(255,69,69,0.14)" stroke="#FF4545" strokeWidth="1.2" />
          <path d="M5.5 5.5 L10.5 10.5 M10.5 5.5 L5.5 10.5" stroke="#FF4545" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );
    case 'penalty':
      return (
        <svg width="16" height="16" viewBox="0 0 16 16" className="shrink-0" aria-hidden="true">
          <polygon points="8,2 14.5,13.5 1.5,13.5" fill="rgba(255,196,61,0.16)" stroke="#FFC43D" strokeWidth="1.2" />
          <line x1="8" y1="6" x2="8" y2="9.6" stroke="#FFC43D" strokeWidth="1.5" strokeLinecap="round" />
          <circle cx="8" cy="11.6" r="0.9" fill="#FFC43D" />
        </svg>
      );
  }
}

function ModuleStatusCell({ entry }: { entry: DiagnosticModuleEntry }) {
  const { t } = useI18n();
  const statusColor = entry.online ? DIAG_ONLINE_COLOR : DIAG_OFFLINE_COLOR;
  const cellBg = entry.online ? 'rgba(168, 253, 45, 0.08)' : 'rgba(255, 69, 69, 0.12)';

  return (
    <div
      className="flex items-center justify-between gap-2 rounded-[3px] px-2.5 py-1.5"
      style={{
        background: cellBg,
        border: `1px solid ${statusColor}`,
        boxShadow: entry.online
          ? 'inset 0 0 6px rgba(168, 253, 45, 0.10)'
          : 'inset 0 0 8px rgba(255, 69, 69, 0.14)',
      }}
      data-diag-module={entry.key}
      data-diag-online={entry.online ? 'true' : 'false'}
      data-diag-color={statusColor}
    >
      <span className="truncate text-[12px] font-semibold text-[#F2F5F8]">{entry.label}</span>
      <span
        className="inline-block h-[8px] w-[8px] shrink-0 rounded-full"
        style={{
          backgroundColor: statusColor,
          boxShadow: `0 0 6px ${statusColor}`,
        }}
        aria-label={entry.online ? t('web.hoverPopup.online') : t('web.hud.unitStatus.offline')}
      />
    </div>
  );
}

/**
 * Official RoboMaster Student Client Hold-`~` (Backquote) Damage Breakdown & Referee Module Grid modal.
 * Strictly uses Green `#A8FD2D` for online modules and Red `#FF4545` for offline modules (zero cyan).
 */
export function TildeDiagnosticsModal({
  localRobot,
  snapshot,
  damageBreakdown,
  moduleStatusOverrides,
  hudScale = 1,
}: TildeDiagnosticsModalProps) {
  const { t, language } = useI18n();
  const damageRows = computeDamageBreakdownRows(localRobot, damageBreakdown, language);
  const modules = computeDiagnosticModules(localRobot, moduleStatusOverrides, snapshot, language);
  const coreModules = modules.filter((m) => m.group === 'core');
  const powerModules = modules.filter((m) => m.group === 'power');
  const unitBadge = localRobot
    ? `${getRobotShortCode(localRobot.robotId)} ${getRobotRoleLabel(localRobot.robotId, language)}`
    : t('web.diag.notLoggedIn');

  return (
    <div
      className="pointer-events-none fixed left-0 top-0 z-[45]"
      style={{
        zIndex: 45,
        left: Math.round(22 * hudScale),
        top: Math.round(188 * hudScale),
        transform: `scale(${hudScale})`,
        transformOrigin: 'top left',
      }}
      data-official-aux-panel="tilde"
      role="region"
      aria-label={t('web.diag.regionAria')}
    >
      <div
        className="flex w-[332px] flex-col overflow-hidden rounded-[5px] text-[#F1F5F9]"
        style={{
          background: 'rgba(13, 17, 23, 0.90)',
          border: '1px solid rgba(156, 168, 182, 0.34)',
          boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.05), 0 18px 42px rgba(0, 0, 0, 0.72)',
          backdropFilter: 'blur(8px)',
          WebkitBackdropFilter: 'blur(8px)',
        }}
      >
        {/* Top Section: Official Damage Breakdown */}
        <div className="border-b border-[#2C3440] px-3.5 py-3" data-tilde-damage-section>
          <div className="mb-2.5 flex items-center justify-between border-b border-[#28303B] pb-1.5">
            <span className="text-[14px] font-bold text-[#F4F7FA]">{t('web.diag.damageTitle')}</span>
            <span className="font-mono text-[11px] font-semibold text-[#A4B0BE]">{unitBadge}</span>
          </div>

          <div className="flex flex-col gap-2">
            {damageRows.map((row) => (
              <div
                key={row.key}
                className="flex flex-col gap-1"
                data-damage-row={row.key}
              >
                <div className="flex items-center justify-between text-[12.5px]">
                  <div className="flex items-center gap-2">
                    <DamageKindIcon kind={row.key} />
                    <span className="font-medium text-[#E5EBF2]">{row.label}</span>
                  </div>
                  <div className="flex items-center gap-2 font-mono text-[12.5px] tabular-nums">
                    <span className="min-w-[36px] text-right font-bold text-[#FFFFFF]">
                      {row.amount}
                    </span>
                    <span className="text-[#5E6A78]">|</span>
                    <span className="min-w-[36px] text-right font-semibold text-[#C9D3DF]">
                      {row.percent}%
                    </span>
                  </div>
                </div>
                <div className="h-[3px] w-full overflow-hidden rounded-full bg-[#1E252E]">
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${Math.max(0, Math.min(100, row.percent))}%`,
                      background:
                        row.key === 'moduleOffline' || row.key === 'penalty'
                          ? DIAG_OFFLINE_COLOR
                          : row.key === 'projectile42mm' || row.key === 'collision'
                            ? '#E6B84C'
                            : DIAG_ONLINE_COLOR,
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Bottom Section: Official Referee Module Online/Offline Grid (strictly Green #A8FD2D / Red #FF4545) */}
        <div className="px-3.5 py-3" data-tilde-modules-section>
          <div className="mb-2.5 flex items-center justify-between border-b border-[#28303B] pb-1.5">
            <span className="text-[14px] font-bold text-[#F4F7FA]">{t('web.diag.modulesTitle')}</span>
            <div className="flex items-center gap-3 text-[11px] font-semibold">
              <span className="flex items-center gap-1 text-[#D8E2EC]">
                <span
                  className="inline-block h-[7px] w-[7px] rounded-full"
                  style={{ backgroundColor: DIAG_ONLINE_COLOR }}
                />
                {t('web.hoverPopup.online')}
              </span>
              <span className="flex items-center gap-1 text-[#D8E2EC]">
                <span
                  className="inline-block h-[7px] w-[7px] rounded-full"
                  style={{ backgroundColor: DIAG_OFFLINE_COLOR }}
                />
                {t('web.hud.unitStatus.offline')}
              </span>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-1.5" data-diag-core-grid>
            {coreModules.map((entry) => (
              <ModuleStatusCell key={entry.key} entry={entry} />
            ))}
          </div>

          <div className="mt-2.5 border-t border-[#252D38] pt-2">
            <div className="mb-1.5 text-[10.5px] font-semibold tracking-wide text-[#9AA6B4]">
              {t('web.diag.powerOutputs')}
            </div>
            <div className="grid grid-cols-3 gap-1.5" data-diag-power-grid>
              {powerModules.map((entry) => (
                <ModuleStatusCell key={entry.key} entry={entry} />
              ))}
            </div>
          </div>
        </div>

        {/* Footer Hold Hint */}
        <div className="border-t border-[#262E39] bg-[#090C11]/80 px-3.5 py-1.5 text-center font-mono text-[11px] text-[#9AA6B4]">
          {t('web.diag.releaseHint')}
        </div>
      </div>
    </div>
  );
}
