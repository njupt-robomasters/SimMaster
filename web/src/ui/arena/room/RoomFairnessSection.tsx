import React from 'react';
import { Lock } from 'lucide-react';
import type { ArenaId, LobbyRules } from '@/contracts';
import { NativeSegmentedSelector, TacticalToggleSwitch } from '../arenaTheme';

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
  description?: string;
}> = [
  { key: 'allowDirectControl', label: '允许游戏直控', description: '关闭后仅连接本地单片机引擎可参战' },
  { key: 'followHostRobotParams', label: '跟随房主战车参数', description: '同步底盘功率、弹速与散热参数' },
  { key: 'allowManualSentryControl', label: '允许手动控制哨兵' },
  { key: 'allowRobotUpright', label: '允许一键扶正' },
  { key: 'allowReturnToSpawn', label: '允许一键回出生点' },
  { key: 'allowDebugMode', label: '允许调试模式', description: '允许展开场地道具与裁判调试能力' },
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
 * Editable for solo owner, host, acting host, and room admins; read-only for regular peers.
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
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-[3px] bg-[#243548]/65 border border-[#4C6482] text-[10.8px] text-[#B8CCE0]"
          data-fairness-readonly-banner
        >
          <Lock className="w-3.5 h-3.5 text-[#7CE6FC] shrink-0" />
          <span>只读查看：仅房主和管理员可修改房间公平性设置</span>
        </div>
      )}

      {/* Arena Switcher */}
      <div className={`space-y-1 ${!canManageRoom ? 'opacity-65' : ''}`}>
        <div className="text-[11px] font-semibold text-[#95ABC6]">赛场地图</div>
        <NativeSegmentedSelector<ArenaId>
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
        className={`p-2.5 rounded-[4px] bg-[#101824]/85 border border-[#283C54] space-y-0.5 ${
          !canManageRoom ? 'opacity-65' : ''
        }`}
      >
        <div className="text-[11.5px] font-semibold text-[#EEF4FC] mb-1">对战与控制规则</div>
        {CONTROL_RULE_ROWS.map((row, idx) => (
          <TacticalToggleSwitch
            key={row.key}
            title={row.label}
            description={row.description}
            compact
            showDivider={idx < CONTROL_RULE_ROWS.length - 1}
            disabled={!canManageRoom}
            checked={Boolean(rules[row.key])}
            onChange={(checked) => onRulePatch({ [row.key]: checked })}
          />
        ))}
      </div>

      {/* Visibility & Information */}
      <div
        className={`p-2.5 rounded-[4px] bg-[#101824]/85 border border-[#283C54] space-y-1 ${
          !canManageRoom ? 'opacity-65' : ''
        }`}
      >
        <div className="text-[11.5px] font-semibold text-[#EEF4FC]">视野与信息</div>
        <div className="flex items-center justify-between gap-2 py-1 border-b border-[#1C2A3D]">
          <span className="text-[11.3px] text-[#C2D4E8] shrink-0">小地图可见性</span>
          <div className="w-[214px]">
            <NativeSegmentedSelector<number>
              height={24}
              value={rules.minimapVisibility}
              options={MINIMAP_OPTIONS.map((opt) => ({ ...opt, disabled: !canManageRoom }))}
              onChange={(minimapVisibility) => {
                if (canManageRoom) onRulePatch({ minimapVisibility });
              }}
            />
          </div>
        </div>
        {VISIBILITY_RULE_ROWS.map((row, idx) => (
          <TacticalToggleSwitch
            key={row.key}
            title={row.label}
            compact
            showDivider={idx < VISIBILITY_RULE_ROWS.length - 1}
            disabled={!canManageRoom}
            checked={Boolean(rules[row.key])}
            onChange={(checked) => onRulePatch({ [row.key]: checked })}
          />
        ))}
      </div>
    </div>
  );
}
