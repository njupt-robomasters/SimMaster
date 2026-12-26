import React from 'react';
import { Lock } from 'lucide-react';
import type { ArenaId, LobbyRules } from '@/contracts';
import { TacticalToggleSwitch } from '../arenaTheme';
import { EnclosedSegmentedControl } from './RoomPanelChrome';

export interface RoomFairnessSectionProps {
  arenaId: ArenaId;
  rules: LobbyRules;
  canManageRoom: boolean;
  onArenaChange: (arenaId: ArenaId) => void;
  onRulePatch: (patch: Partial<LobbyRules>) => void;
}

const ARENA_OPTIONS: ReadonlyArray<{ value: ArenaId; label: string }> = [
  { value: 'rmuc2027_7v7', label: '7V7' },
  { value: 'rmul2027_3v3', label: '3V3' },
  { value: 'rmul2027_1v1', label: '1V1' },
  { value: 'lab_flat', label: '平地' },
];

const CONTROL_RULE_ROWS: ReadonlyArray<{
  key: keyof LobbyRules;
  label: string;
}> = [
  { key: 'allowDirectControl', label: '允许游戏直控' },
  { key: 'followHostRobotParams', label: '跟随房主战车参数' },
  { key: 'allowManualSentryControl', label: '允许手动控制哨兵' },
  { key: 'allowRobotUpright', label: '允许一键扶正' },
  { key: 'allowReturnToSpawn', label: '允许一键回出生点' },
];

const VISIBILITY_RULE_ROWS: ReadonlyArray<{
  key: keyof LobbyRules;
  label: string;
}> = [
  { key: 'allowOverheadHealthBars', label: '头顶血条' },
  { key: 'showEnemyInfo', label: '显示敌方信息' },
  { key: 'allowExtraCameras', label: '允许额外视角' },
];

const MINIMAP_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 0, label: '关闭' },
  { value: 1, label: '仅己方' },
  { value: 2, label: '全图可见' },
];

/**
 * Full 1:1 native-parity Fairness & Arena Rules section for `HudRoomPanel`.
 * Uses full-enclosed rounded cards & bordered pill controls (全包裹) with zero thin hairlines.
 */
export function RoomFairnessSection({
  arenaId,
  rules,
  canManageRoom,
  onArenaChange,
  onRulePatch,
}: RoomFairnessSectionProps) {
  return (
    <div className="space-y-2.5 text-xs" data-room-fairness-section>
      {!canManageRoom && (
        <div
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-[#162436]/90 border border-[#3B5678] text-[10.8px] text-[#B8CCE0]"
          data-fairness-readonly-banner
        >
          <Lock className="w-3.5 h-3.5 text-[#7CE6FC] shrink-0" />
          <span>只读查看：仅房主和管理员可修改房间公平性设置</span>
        </div>
      )}

      {/* Arena Switcher */}
      <div
        className={`p-2.5 rounded-md border border-[#2C415C] bg-[#0B1422]/90 space-y-1.5 ${
          !canManageRoom ? 'opacity-65' : ''
        }`}
      >
        <div className="text-[11.5px] font-semibold text-[#EEF4FC]">赛场地图</div>
        <EnclosedSegmentedControl<ArenaId>
          height={26}
          value={arenaId}
          options={ARENA_OPTIONS.map((opt) => ({ ...opt, disabled: !canManageRoom }))}
          onChange={(next) => {
            if (canManageRoom) onArenaChange(next);
          }}
        />
      </div>

      {/* Control & Match Fairness */}
      <div
        className={`p-2.5 rounded-md border border-[#2C415C] bg-[#0B1422]/90 space-y-1.5 ${
          !canManageRoom ? 'opacity-65' : ''
        }`}
      >
        <div className="text-[11.5px] font-semibold text-[#EEF4FC]">对战与控制规则</div>
        <div className="space-y-1">
          {CONTROL_RULE_ROWS.map((row) => (
            <div
              key={row.key}
              className="px-2 py-0.5 rounded-[5px] border border-[#1E3148] bg-[#0F1B2C]/75"
            >
              <TacticalToggleSwitch
                title={row.label}
                compact
                showDivider={false}
                disabled={!canManageRoom}
                checked={Boolean(rules[row.key])}
                onChange={(checked) => onRulePatch({ [row.key]: checked })}
              />
            </div>
          ))}
        </div>
      </div>

      {/* Visibility & Information */}
      <div
        className={`p-2.5 rounded-md border border-[#2C415C] bg-[#0B1422]/90 space-y-1.5 ${
          !canManageRoom ? 'opacity-65' : ''
        }`}
      >
        <div className="text-[11.5px] font-semibold text-[#EEF4FC]">视野与信息</div>
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-[5px] border border-[#1E3148] bg-[#0F1B2C]/75">
            <span className="text-[11.3px] text-[#C2D4E8] shrink-0">小地图可见性</span>
            <div className="w-[228px]">
              <EnclosedSegmentedControl<number>
                height={24}
                value={rules.minimapVisibility}
                options={MINIMAP_OPTIONS.map((opt) => ({ ...opt, disabled: !canManageRoom }))}
                onChange={(minimapVisibility) => {
                  if (canManageRoom) onRulePatch({ minimapVisibility });
                }}
              />
            </div>
          </div>
          {VISIBILITY_RULE_ROWS.map((row) => (
            <div
              key={row.key}
              className="px-2 py-0.5 rounded-[5px] border border-[#1E3148] bg-[#0F1B2C]/75"
            >
              <TacticalToggleSwitch
                title={row.label}
                compact
                showDivider={false}
                disabled={!canManageRoom}
                checked={Boolean(rules[row.key])}
                onChange={(checked) => onRulePatch({ [row.key]: checked })}
              />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
