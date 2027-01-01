import { useI18n } from '@/i18n';
import type { useRobotProfile } from './useSimSelection';

export function RobotProfilePicker({ profile, disabled = false }: {
  profile: ReturnType<typeof useRobotProfile>;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const { robotCatalog, selectedProfileId, isVehicleSwitchLocked, handleProfileChange } = profile;
  return (
    <section className="space-y-1">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5">
          <span className="text-[11px] font-semibold text-[#DCE8F5]">{t('globalTopChrome.CurrentRobot')}</span>
          {isVehicleSwitchLocked && (
            <span className="text-[10px] text-[#F4A261]">{t('globalTopChrome.MatchLock')}</span>
          )}
        </div>
      </div>
      <select
        data-quick-sim-profile
        aria-label={t('globalTopChrome.CurrentRobot')}
        value={selectedProfileId}
        disabled={disabled || isVehicleSwitchLocked}
        onChange={(e) => handleProfileChange(e.target.value)}
        className="w-full h-[28px] px-2 rounded-[3px] bg-[#0E1624] border border-[#304663] text-[11.5px] text-[#F1F6FC] focus:outline-none focus:border-[#00D4FF] disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {robotCatalog.map((r) => (
          <option key={r.profileId} value={r.profileId}>
            {r.isCustomImported ? t('robotPackage.CustomImported', r.profileId) : t(r.displayNameKey)}
          </option>
        ))}
      </select>
    </section>
  );
}
