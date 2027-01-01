import { Gamepad2, UserRound } from 'lucide-react';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { HandheldFrame } from '@/ui/common/HandheldFrame';
import type { QuickSimPopoverProps } from '../QuickSimPopover';
import { RobotParameterCards } from './RobotParameterCards';
import { RobotProfilePicker } from './RobotProfilePicker';
import { useRobotProfile } from './useSimSelection';

type HandheldRobotProps = Pick<QuickSimPopoverProps,
  'onClose' | 'onOpenPlayerSettings' | 'onDirectParamsChange' | 'profileIdOverride'>;

export function HandheldRobot({ onClose, onOpenPlayerSettings, onDirectParamsChange, profileIdOverride }: HandheldRobotProps) {
  const { t, language } = useI18n();
  const allowDirect = useAppStore(s => s.lobbyRules.allowDirectControl);
  const profile = useRobotProfile('direct', profileIdOverride);
  const seats = onOpenPlayerSettings && (
    <button type="button" className="sm-handheld-action" data-handheld-player onClick={() => {
      onClose();
      onOpenPlayerSettings();
    }}>
      <UserRound aria-hidden size={16} className="text-[#7CE6FC]" />
      {language === 'en-US' ? 'Seat settings' : '席位设置'}
    </button>
  );

  return (
    <HandheldFrame panel="robot" icon={Gamepad2} title={t('globalTopChrome.RobotControls')} actions={seats} onClose={onClose}>
      <div data-quick-sim-popover className="sm-handheld-scroll space-y-2 text-[13px]">
        <RobotProfilePicker profile={profile} disabled={!allowDirect} />
        {allowDirect ? (
          <RobotParameterCards
            controlSource="direct"
            activeRobot={profile.activeRobot}
            selectedRobotId={profile.selectedRobotId}
            onDirectParamsChange={onDirectParamsChange}
          />
        ) : (
          <p className="text-[#FFE0B5]">{t('globalTopChrome.DirectControlDisabled')}</p>
        )}
      </div>
    </HandheldFrame>
  );
}
