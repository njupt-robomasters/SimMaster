import React from 'react';
import { Lock, RotateCcw } from 'lucide-react';
import {
  DEFAULT_BLUE_FORMATION,
  DEFAULT_RED_FORMATION,
  FORMATION_SLOT_KEYS,
  FORMATION_SLOT_META,
  formatFormationRobotLabel,
  formationsEqual,
  getTeamFormationRobotIds,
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
 * Pure permission resolver for 4-slot starting formation editing:
 * - Host / Acting Host / Admin / Solo owner -> edit BOTH Red & Blue
 * - Logged-in Red member -> edit Red only
 * - Logged-in Blue member -> edit Blue only
 * - Spectator non-admin -> read-only
 */
export function resolveFormationPermissions(params: {
  canManageRoom: boolean;
  viewerTeam: TeamSide;
}): FormationEditPermissions {
  if (params.canManageRoom) {
    return {
      canEditRed: true,
      canEditBlue: true,
      canResetAny: true,
      modeLabel: '可编辑红蓝双方',
    };
  }
  if (params.viewerTeam === 'red') {
    return {
      canEditRed: true,
      canEditBlue: false,
      canResetAny: true,
      modeLabel: '仅可编辑红方阵型',
    };
  }
  if (params.viewerTeam === 'blue') {
    return {
      canEditRed: false,
      canEditBlue: true,
      canResetAny: true,
      modeLabel: '仅可编辑蓝方阵型',
    };
  }
  return {
    canEditRed: false,
    canEditBlue: false,
    canResetAny: false,
    modeLabel: '观众只读查看',
  };
}

export interface RoomFormationSectionProps {
  formations: MatchStartingFormations;
  canManageRoom: boolean;
  viewerTeam: TeamSide;
  onAssignSlot: (team: FormationTeam, slot: FormationSlotKey, robotId: number) => void;
  onResetDefault: (team?: FormationTeam) => void;
}

const TEAM_CONFIG: ReadonlyArray<{
  team: FormationTeam;
  title: string;
  accent: string;
  borderTint: string;
  bgTint: string;
  defaultFormation: Readonly<typeof DEFAULT_RED_FORMATION>;
}> = [
  {
    team: 'red',
    title: '红方出生阵型',
    accent: '#EE4B56',
    borderTint: 'rgba(230, 57, 70, 0.42)',
    bgTint: 'rgba(62, 18, 25, 0.34)',
    defaultFormation: DEFAULT_RED_FORMATION,
  },
  {
    team: 'blue',
    title: '蓝方出生阵型',
    accent: '#28B8F0',
    borderTint: 'rgba(0, 180, 216, 0.42)',
    bgTint: 'rgba(13, 44, 66, 0.34)',
    defaultFormation: DEFAULT_BLUE_FORMATION,
  },
];

/**
 * Compact 2x2 Starting Formation editor mounted inside `HudRoomPanel` (房间设置).
 * Top row: 左前 / 右前; Bottom row: 左后 / 右后. Duplicate selections auto-swap cleanly.
 */
export function RoomFormationSection({
  formations,
  canManageRoom,
  viewerTeam,
  onAssignSlot,
  onResetDefault,
}: RoomFormationSectionProps) {
  const perms = resolveFormationPermissions({ canManageRoom, viewerTeam });

  const redIsDefault = formationsEqual(formations.red, DEFAULT_RED_FORMATION);
  const blueIsDefault = formationsEqual(formations.blue, DEFAULT_BLUE_FORMATION);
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
      className="p-2.5 rounded-[4px] bg-[#101824]/85 border border-[#283C54] space-y-2 text-xs"
      data-room-formation-section
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[11.5px] font-semibold text-[#EEF4FC]">出生阵型排布</div>
          <div className="text-[10px] text-[#8DA6C4]">{perms.modeLabel} · 冲突席位自动互换</div>
        </div>
        <button
          type="button"
          data-formation-reset-btn
          disabled={!perms.canResetAny || !canResetEditable}
          onClick={handleResetClick}
          className="inline-flex items-center gap-1 px-2 py-1 rounded-[3px] bg-[#16273B] border border-[#355478] text-[10.2px] font-semibold text-[#C8E4FA] hover:border-[#00D4FF] hover:text-white cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
        >
          <RotateCcw className="w-3 h-3" />
          <span>恢复默认排布</span>
        </button>
      </div>

      {!perms.canEditRed && !perms.canEditBlue && (
        <div
          className="flex items-center gap-1.5 px-2 py-1 rounded-[3px] bg-[#243548]/65 border border-[#4C6482] text-[10.4px] text-[#B8CCE0]"
          data-formation-readonly-banner
        >
          <Lock className="w-3 h-3 text-[#7CE6FC] shrink-0" />
          <span>观众只读查看：登录参战席位后可调整己方出生阵型</span>
        </div>
      )}

      <div className="space-y-2">
        {TEAM_CONFIG.map(({ team, title, accent, borderTint, bgTint }) => {
          const canEditTeam = team === 'red' ? perms.canEditRed : perms.canEditBlue;
          const teamFormation = formations[team];
          const unitIds = getTeamFormationRobotIds(team);

          return (
            <div
              key={team}
              data-formation-team={team}
              data-formation-editable={canEditTeam ? 'true' : 'false'}
              className={`p-2 rounded-[4px] border space-y-1.5 ${!canEditTeam ? 'opacity-70' : ''}`}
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
                <span className="text-[9.8px] font-medium text-[#9EB8D4]">
                  {canEditTeam ? '前排临战 · 可调整' : '只读'}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                {FORMATION_SLOT_KEYS.map((slotKey) => {
                  const meta = FORMATION_SLOT_META[slotKey];
                  const assignedId = teamFormation[slotKey];
                  return (
                    <label
                      key={slotKey}
                      data-formation-slot={`${team}-${slotKey}`}
                      className="flex flex-col gap-1 p-1.5 rounded-[3px] bg-[#0B1320]/90 border border-[#243850]"
                    >
                      <div className="flex items-center justify-between text-[9.8px]">
                        <span className="font-bold text-[#DCE9F7]">{meta.labelZh}</span>
                        <span className="text-[#7B95B3]">{meta.row === 'front' ? '前排' : '后排'}</span>
                      </div>
                      <select
                        aria-label={`${title}${meta.labelZh}`}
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
                        className="h-[24px] w-full rounded-[2px] bg-[#0F1B2C] border border-[#345070] px-1.5 text-[10.8px] font-semibold text-[#F1F6FC] outline-none focus:border-[#00D4FF] disabled:opacity-55 disabled:cursor-not-allowed"
                      >
                        {unitIds.map((uid) => (
                          <option key={uid} value={String(uid)} className="bg-[#0E1826] text-[#F1F6FC]">
                            {formatFormationRobotLabel(uid)}
                          </option>
                        ))}
                      </select>
                    </label>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
