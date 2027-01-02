import { Lock, RotateCcw } from 'lucide-react';
import { createLanguageTranslator, useI18n, type I18nContextValue } from '@/i18n';
import {
  DEFAULT_BLUE_3V3_FORMATION,
  DEFAULT_BLUE_FORMATION,
  DEFAULT_RED_3V3_FORMATION,
  DEFAULT_RED_FORMATION,
  FORMATION_3V3_SLOT_KEYS,
  FORMATION_3V3_SLOT_META,
  FORMATION_SLOT_KEYS,
  FORMATION_SLOT_META,
  formatFormationRobotLabel,
  formations3v3Equal,
  formationsEqual,
  getArenaFormationMode,
  getTeam3v3FormationRobotIds,
  getTeamFormationRobotIds,
  resolveTeam3v3Formation,
  type ArenaId,
  type Formation3v3SlotKey,
  type FormationSlotKey,
  type FormationTeam,
  type MatchStartingFormations,
  type TeamSide,
} from '@/contracts';

export interface FormationEditPermissions {
  canEditRed: boolean;
  canEditBlue: boolean;
  canResetAny: boolean;
  modeLabel: string;
}

/**
 * Pure permission resolver for starting formation editing:
 * - Host / Acting Host / Admin / Solo owner -> edit BOTH Red & Blue
 * - Logged-in Red member -> edit Red only
 * - Logged-in Blue member -> edit Blue only
 * - Spectator non-admin -> read-only
 */
export function resolveFormationPermissions(params: {
  canManageRoom: boolean;
  viewerTeam: TeamSide;
  t?: I18nContextValue['t'];
}): FormationEditPermissions {
  const t = params.t ?? createLanguageTranslator();
  if (params.canManageRoom) {
    return {
      canEditRed: true,
      canEditBlue: true,
      canResetAny: true,
      modeLabel: t('web.formation.editBoth'),
    };
  }
  if (params.viewerTeam === 'red') {
    return {
      canEditRed: true,
      canEditBlue: false,
      canResetAny: true,
      modeLabel: t('web.formation.editRedOnly'),
    };
  }
  if (params.viewerTeam === 'blue') {
    return {
      canEditRed: false,
      canEditBlue: true,
      canResetAny: true,
      modeLabel: t('web.formation.editBlueOnly'),
    };
  }
  return {
    canEditRed: false,
    canEditBlue: false,
    canResetAny: false,
    modeLabel: t('web.formation.spectatorReadOnly'),
  };
}

export interface RoomFormationSectionProps {
  arenaId?: ArenaId;
  formations: MatchStartingFormations;
  canManageRoom: boolean;
  viewerTeam: TeamSide;
  onAssignSlot: (team: FormationTeam, slot: FormationSlotKey, robotId: number) => void;
  onAssign3v3Slot?: (team: FormationTeam, slot: Formation3v3SlotKey, robotId: number) => void;
  onResetDefault: (team?: FormationTeam) => void;
}

const TEAM_CONFIG: ReadonlyArray<{
  team: FormationTeam;
  titleKey: string;
  accent: string;
  borderTint: string;
  bgTint: string;
}> = [
  {
    team: 'red',
    titleKey: 'web.formation.redTitle',
    accent: '#EE4B56',
    borderTint: 'rgba(230, 57, 70, 0.42)',
    bgTint: 'rgba(62, 18, 25, 0.34)',
  },
  {
    team: 'blue',
    titleKey: 'web.formation.blueTitle',
    accent: '#28B8F0',
    borderTint: 'rgba(0, 180, 216, 0.42)',
    bgTint: 'rgba(13, 44, 66, 0.34)',
  },
];

const SLOT_3V3_SUBLABEL_KEYS: Readonly<Record<Formation3v3SlotKey, string>> = {
  left: 'web.formation.slotLeft',
  center: 'web.formation.slotCenter',
  right: 'web.formation.slotRight',
};

/**
 * Arena-aware Starting Formation editor mounted inside `HudRoomPanel` (出生排布):
 * - 7V7 / LAB: 2x2 grid (左前 / 右前 / 左后 / 右后)
 * - 3V3: 1x3 horizontal row along the start-zone long edge facing the arena short edge (左 / 中 / 右)
 * - 1V1: Empty panel (single fixed corner spawn per team)
 */
export function RoomFormationSection({
  arenaId = 'rmuc2027_7v7',
  formations,
  canManageRoom,
  viewerTeam,
  onAssignSlot,
  onAssign3v3Slot,
  onResetDefault,
}: RoomFormationSectionProps) {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';
  const mode = getArenaFormationMode(arenaId);

  if (mode === 'none') {
    return (
      <div
        className="p-2.5 rounded-md bg-[#0B1422]/90 border border-[#2C415C] space-y-2 text-xs"
        data-room-formation-section
        data-formation-arena-mode="none"
      >
        <div className="min-w-0">
          <div className="text-[11.5px] font-semibold text-[#EEF4FC]">{t('web.formation.title')}</div>
        </div>
        <div
          className="px-3 py-5 rounded-md bg-[#09121F]/90 border border-dashed border-[#2C415C] text-center text-[11px] text-[#8DA6C4]"
          data-formation-empty
        >
          {t('web.formation.empty1v1')}
        </div>
      </div>
    );
  }

  const perms = resolveFormationPermissions({ canManageRoom, viewerTeam, t });
  const is3v3 = mode === 'row-3v3';

  const redIsDefault = is3v3
    ? formations3v3Equal(resolveTeam3v3Formation(formations, 'red'), DEFAULT_RED_3V3_FORMATION)
    : formationsEqual(formations.red, DEFAULT_RED_FORMATION);
  const blueIsDefault = is3v3
    ? formations3v3Equal(resolveTeam3v3Formation(formations, 'blue'), DEFAULT_BLUE_3V3_FORMATION)
    : formationsEqual(formations.blue, DEFAULT_BLUE_FORMATION);
  const canResetEditable =
    (perms.canEditRed && !redIsDefault) || (perms.canEditBlue && !blueIsDefault);

  const handleResetClick = () => {
    if (!perms.canResetAny) return;
    if (perms.canEditRed && perms.canEditBlue) {
      onResetDefault(undefined);
    } else if (perms.canEditRed) {
      onResetDefault('red');
    } else if (perms.canEditBlue) {
      onResetDefault('blue');
    }
  };

  return (
    <div
      className="p-2.5 rounded-md bg-[#0B1422]/90 border border-[#2C415C] space-y-2.5 text-xs"
      data-room-formation-section
      data-formation-arena-mode={mode}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[11.5px] font-semibold text-[#EEF4FC]">{t('web.formation.title')}</div>
          <div className="text-[10px] text-[#8DA6C4]">
            {is3v3
              ? t('web.formation.subtitle3v3', perms.modeLabel)
              : t('web.formation.subtitleStandard', perms.modeLabel)}
          </div>
        </div>
        <button
          type="button"
          data-formation-reset-btn
          disabled={!perms.canResetAny || !canResetEditable}
          onClick={handleResetClick}
          className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-[#102236] border border-[#355478] text-[10.2px] font-semibold text-[#C8E4FA] hover:border-[#38BDF8] hover:text-white cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
        >
          <RotateCcw className="w-3 h-3" />
          <span>{t('web.formation.resetDefault')}</span>
        </button>
      </div>

      {!perms.canEditRed && !perms.canEditBlue && (
        <div
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-[#162436]/90 border border-[#3B5678] text-[10.4px] text-[#B8CCE0]"
          data-formation-readonly-banner
        >
          <Lock className="w-3 h-3 text-[#7CE6FC] shrink-0" />
          <span>{t('web.formation.readonlyHint')}</span>
        </div>
      )}

      <div className="space-y-2">
        {TEAM_CONFIG.map(({ team, titleKey, accent, borderTint, bgTint }) => {
          const title = t(titleKey);
          const canEditTeam = team === 'red' ? perms.canEditRed : perms.canEditBlue;

          return (
            <div
              key={team}
              data-formation-team={team}
              data-formation-editable={canEditTeam ? 'true' : 'false'}
              className={`p-2.5 rounded-md border space-y-2 ${!canEditTeam ? 'opacity-70' : ''}`}
              style={{ backgroundColor: bgTint, borderColor: borderTint }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: accent }}
                  />
                  <span className="text-[11px] font-bold text-[#F1F6FC]">{title}</span>
                </div>
                <span
                  className={`px-1.5 py-[1px] rounded-[4px] border text-[9.6px] font-semibold ${
                    canEditTeam
                      ? 'border-[#38BDF8]/60 bg-[rgba(0,180,216,0.16)] text-[#C8F1FF]'
                      : 'border-[#334B69] bg-[#101C2D]/85 text-[#9EB8D4]'
                  }`}
                >
                  {canEditTeam ? t('web.formation.editable') : t('web.formation.readOnly')}
                </span>
              </div>

              {is3v3 ? (
                <div className="grid grid-cols-3 gap-1.5">
                  {FORMATION_3V3_SLOT_KEYS.map((slotKey) => {
                    const meta = FORMATION_3V3_SLOT_META[slotKey];
                    const slotLabel = isEn ? meta.labelEn : meta.labelZh;
                    const teamFormation3v3 = resolveTeam3v3Formation(formations, team);
                    const assignedId = teamFormation3v3[slotKey];
                    const unitIds3v3 = getTeam3v3FormationRobotIds(team);
                    return (
                      <label
                        key={slotKey}
                        data-formation-slot={`${team}-${slotKey}`}
                        className="flex flex-col gap-1 p-1.5 rounded-[5px] bg-[#09121F]/95 border border-[#283F5B]"
                      >
                        <div className="flex items-center justify-between text-[9.8px]">
                          <span className="font-bold text-[#DCE9F7]">{slotLabel}</span>
                          <span className="text-[#7B95B3]">{t(SLOT_3V3_SUBLABEL_KEYS[slotKey])}</span>
                        </div>
                        <select
                          aria-label={`${title} ${slotLabel}`}
                          data-formation-select={`${team}-${slotKey}`}
                          disabled={!canEditTeam}
                          value={String(assignedId)}
                          onChange={(e) => {
                            if (!canEditTeam) return;
                            const nextId = Number(e.target.value);
                            if (Number.isInteger(nextId)) {
                              onAssign3v3Slot?.(team, slotKey, nextId);
                            }
                          }}
                          className="h-[25px] w-full rounded-[4px] bg-[#0F1D30] border border-[#355274] px-1.5 text-[10.8px] font-semibold text-[#F1F6FC] outline-none focus:border-[#38BDF8] disabled:opacity-55 disabled:cursor-not-allowed"
                        >
                          {unitIds3v3.map((uid) => (
                            <option key={uid} value={String(uid)} className="bg-[#0E1826] text-[#F1F6FC]">
                              {formatFormationRobotLabel(uid, language)}
                            </option>
                          ))}
                        </select>
                      </label>
                    );
                  })}
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-1.5">
                  {FORMATION_SLOT_KEYS.map((slotKey) => {
                    const meta = FORMATION_SLOT_META[slotKey];
                    const slotLabel = isEn ? meta.labelEn : meta.labelZh;
                    const teamFormation = formations[team];
                    const assignedId = teamFormation[slotKey];
                    const unitIds = getTeamFormationRobotIds(team);
                    return (
                      <label
                        key={slotKey}
                        data-formation-slot={`${team}-${slotKey}`}
                        className="flex flex-col gap-1 p-1.5 rounded-[5px] bg-[#09121F]/95 border border-[#283F5B]"
                      >
                        <div className="flex items-center justify-between text-[9.8px]">
                          <span className="font-bold text-[#DCE9F7]">{slotLabel}</span>
                          <span className="text-[#7B95B3]">{meta.row === 'front' ? t('web.formation.frontRow') : t('web.formation.backRow')}</span>
                        </div>
                        <select
                          aria-label={`${title} ${slotLabel}`}
                          data-formation-select={`${team}-${slotKey}`}
                          disabled={!canEditTeam}
                          value={String(assignedId)}
                          onChange={(e) => {
                            if (!canEditTeam) return;
                            const nextId = Number(e.target.value);
                            if (Number.isInteger(nextId)) {
                              onAssignSlot(team, slotKey, nextId);
                            }
                          }}
                          className="h-[25px] w-full rounded-[4px] bg-[#0F1D30] border border-[#355274] px-1.5 text-[10.8px] font-semibold text-[#F1F6FC] outline-none focus:border-[#38BDF8] disabled:opacity-55 disabled:cursor-not-allowed"
                        >
                          {unitIds.map((uid) => (
                            <option key={uid} value={String(uid)} className="bg-[#0E1826] text-[#F1F6FC]">
                              {formatFormationRobotLabel(uid, language)}
                            </option>
                          ))}
                        </select>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
