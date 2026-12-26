import React, { useCallback } from 'react';
import { Lock } from 'lucide-react';
import type { ArenaId, LobbyRules } from '@/contracts';
import { BUILTIN_FALLBACK_ZH, useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { TacticalToggleSwitch } from '../arenaTheme';
import { EnclosedSegmentedControl } from './RoomPanelChrome';

export interface RoomFairnessSectionProps {
  arenaId: ArenaId;
  rules: LobbyRules;
  canManageRoom: boolean;
  onArenaChange: (arenaId: ArenaId) => void;
  onRulePatch: (patch: Partial<LobbyRules>) => void;
}

const CONTROL_RULE_ROWS: ReadonlyArray<{
  key: keyof LobbyRules;
  i18nKey: string;
}> = [
  { key: 'allowDirectControl', i18nKey: 'web.room.ruleAllowDirect' },
  { key: 'allowManualSentryControl', i18nKey: 'web.room.ruleManualSentry' },
  { key: 'followHostRobotParams', i18nKey: 'web.room.ruleFollowHostParams' },
  { key: 'allowRobotUpright', i18nKey: 'web.room.ruleRobotUpright' },
  { key: 'allowReturnToSpawn', i18nKey: 'web.room.ruleReturnSpawn' },
];

const VISIBILITY_RULE_ROWS: ReadonlyArray<{
  key: keyof LobbyRules;
  i18nKey: string;
}> = [
  { key: 'allowOverheadHealthBars', i18nKey: 'web.room.ruleOverheadHp' },
  { key: 'showEnemyInfo', i18nKey: 'web.room.ruleEnemyInfo' },
  { key: 'allowExtraCameras', i18nKey: 'web.room.ruleExtraCameras' },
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
  const { t: i18nT, language, languagePreference, loadedLanguages } = useI18n();
  const storeLanguage = useAppStore((s) => s.language);
  // Standalone previews/tests mounted without <I18nProvider> inherit jsdom's en-US navigator
  // default while the rest of HudRoomPanel defaults to zh-CN; honor explicit en-US or live provider.
  const useStandaloneZhFallback =
    language === 'en-US' &&
    languagePreference === 'auto' &&
    storeLanguage === 'auto' &&
    loadedLanguages.length === 0;
  const t = useCallback(
    (key: string) => (useStandaloneZhFallback ? (BUILTIN_FALLBACK_ZH[key] ?? i18nT(key)) : i18nT(key)),
    [i18nT, useStandaloneZhFallback],
  );

  const arenaOptions: ReadonlyArray<{ value: ArenaId; label: string; disabled: boolean }> = [
    { value: 'rmuc2027_7v7', label: '7V7', disabled: !canManageRoom },
    { value: 'rmul2027_3v3', label: '3V3', disabled: !canManageRoom },
    { value: 'rmul2027_1v1', label: '1V1', disabled: !canManageRoom },
    { value: 'lab_flat', label: t('web.room.arenaFlat'), disabled: !canManageRoom },
  ];

  const minimapOptions: ReadonlyArray<{ value: number; label: string; disabled: boolean }> = [
    { value: 0, label: t('web.room.minimapOff'), disabled: !canManageRoom },
    { value: 1, label: t('web.room.minimapTeam'), disabled: !canManageRoom },
    { value: 2, label: t('web.room.minimapAll'), disabled: !canManageRoom },
  ];

  return (
    <div className="space-y-2.5 text-xs" data-room-fairness-section>
      {!canManageRoom && (
        <div
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-[#162436]/90 border border-[#3B5678] text-[10.8px] text-[#B8CCE0]"
          data-fairness-readonly-banner
        >
          <Lock className="w-3.5 h-3.5 text-[#7CE6FC] shrink-0" />
          <span>{t('web.room.fairnessReadonly')}</span>
        </div>
      )}

      {/* Arena Switcher */}
      <div
        className={`p-2.5 rounded-md border border-[#2C415C] bg-[#0B1422]/90 space-y-1.5 ${
          !canManageRoom ? 'opacity-65' : ''
        }`}
      >
        <div className="text-[11.5px] font-semibold text-[#EEF4FC]">{t('web.room.arenaMap')}</div>
        <EnclosedSegmentedControl<ArenaId>
          height={26}
          value={arenaId}
          options={arenaOptions}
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
        <div className="text-[11.5px] font-semibold text-[#EEF4FC]">
          {t('web.room.rulesCardControls')}
        </div>
        <div className="space-y-1">
          {CONTROL_RULE_ROWS.map((row) => (
            <div
              key={row.key}
              className="px-2 py-0.5 rounded-[5px] border border-[#1E3148] bg-[#0F1B2C]/75"
            >
              <TacticalToggleSwitch
                title={t(row.i18nKey)}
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
        <div className="text-[11.5px] font-semibold text-[#EEF4FC]">
          {t('web.room.visibilitySection')}
        </div>
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-[5px] border border-[#1E3148] bg-[#0F1B2C]/75">
            <span className="text-[11.3px] text-[#C2D4E8] shrink-0">
              {t('web.room.ruleMinimap')}
            </span>
            <div className="w-[228px]">
              <EnclosedSegmentedControl<number>
                height={24}
                value={rules.minimapVisibility}
                options={minimapOptions}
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
                title={t(row.i18nKey)}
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
