import type { LobbyRules } from '@/contracts';

/** Room creation and the live room expose the same switches in the same order. */
type RuleToggle = {
  key: Exclude<keyof LobbyRules, 'minimapVisibility' | 'allowDebugMode'>;
  i18nKey: string;
};

export const CONTROL_RULES: readonly RuleToggle[] = [
  { key: 'allowDirectControl', i18nKey: 'web.room.ruleAllowDirect' },
  { key: 'allowManualSentryControl', i18nKey: 'web.room.ruleManualSentry' },
  { key: 'allowRobotUpright', i18nKey: 'web.room.ruleRobotUpright' },
];

export const VISION_RULES: readonly RuleToggle[] = [
  { key: 'allowExtraCameras', i18nKey: 'web.room.ruleExtraCameras' },
  { key: 'showEnemyInfo', i18nKey: 'web.room.ruleEnemyInfo' },
  { key: 'allowOverheadHealthBars', i18nKey: 'web.room.ruleOverheadHp' },
];
