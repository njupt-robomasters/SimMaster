import { useEffect, useState } from 'react';
import { Gamepad2, RotateCcw, SlidersHorizontal, UserRound } from 'lucide-react';
import { canSendPlayerAction } from '@/app/runtime/PlayerEligibility';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { HandheldFrame } from '@/ui/common/HandheldFrame';
import { handlePlayerAction } from '@/ui/viewport/arenaCommands';
import type { QuickSimPopoverProps } from '../QuickSimPopover';
import { RobotParameterCards } from './RobotParameterCards';
import { RobotProfilePicker } from './RobotProfilePicker';
import { useRobotProfile } from './useSimSelection';

type HandheldRobotProps = Pick<QuickSimPopoverProps,
  'onClose' | 'onOpenPlayerSettings' | 'onRobotAction' | 'onDirectParamsChange' | 'profileIdOverride'>;

export function HandheldRobot({
  onClose,
  onOpenPlayerSettings,
  onRobotAction,
  onDirectParamsChange,
  profileIdOverride,
}: HandheldRobotProps) {
  const { t, language } = useI18n();
  const en = language === 'en-US';
  const allowDirect = useAppStore(s => s.lobbyRules.allowDirectControl);
  const allowRobotUpright = useAppStore(s => s.lobbyRules.allowRobotUpright);
  const matchSnapshot = useAppStore(s => s.matchSnapshot);
  const selectedTeam = useAppStore(s => s.selectedTeam);
  const selectedRobotId = useAppStore(s => s.selectedRobotId);
  const profile = useRobotProfile('direct', profileIdOverride);
  const [confirmUpright, setConfirmUpright] = useState(false);

  const localRobot = matchSnapshot?.robots.find(
    (unit) => unit.robotId === selectedRobotId && unit.team === selectedTeam,
  );
  const canUpright = allowRobotUpright && (
    matchSnapshot
      ? canSendPlayerAction(matchSnapshot, localRobot, 'upright-robot')
      : selectedTeam !== 'spectator' && selectedRobotId > 0
  );

  useEffect(() => {
    if (!canUpright && confirmUpright) setConfirmUpright(false);
  }, [canUpright, confirmUpright]);

  const seats = onOpenPlayerSettings && (
    <button
      type="button"
      className="sm-handheld-action"
      data-handheld-player
      onClick={() => {
        onClose();
        onOpenPlayerSettings();
      }}
    >
      <UserRound aria-hidden size={16} className="text-[#7CE6FC]" />
      {en ? 'Seat settings' : '席位设置'}
    </button>
  );

  const triggerUpright = () => {
    if (!canUpright) return;
    setConfirmUpright(false);
    if (onRobotAction) onRobotAction('upright-robot');
    else handlePlayerAction('upright-robot');
    onClose();
  };

  return (
    <HandheldFrame panel="robot" icon={Gamepad2} title={t('globalTopChrome.RobotControls')} actions={seats} onClose={onClose}>
      <div data-quick-sim-popover className="sm-handheld-scroll space-y-2 text-[13px]">
        <RobotProfilePicker profile={profile} disabled={!allowDirect} />

        <div className="grid grid-cols-2 gap-2" data-handheld-robot-tools>
          <button
            type="button"
            className="sm-handheld-action justify-center"
            data-handheld-touch-editor
            aria-label={en ? 'Touch layout' : '触控布局调整'}
            onClick={() => {
              onClose();
              useAppStore.getState().openOverlay('touchEditor');
            }}
          >
            <SlidersHorizontal aria-hidden size={16} className="text-[#7CE6FC]" />
            <span>{en ? 'Touch layout' : '触控布局调整'}</span>
          </button>

          {confirmUpright && canUpright ? (
            <div className="flex gap-1.5" data-handheld-upright-confirm>
              <button
                type="button"
                className="hh-secondary !min-w-0 !px-2 text-[12px]"
                onClick={() => setConfirmUpright(false)}
              >
                {en ? 'Cancel' : '取消'}
              </button>
              <button
                type="button"
                className="hh-primary !min-w-0 !px-2 text-[12px]"
                data-handheld-confirm="R"
                onClick={triggerUpright}
              >
                {en ? 'Confirm' : '确认扶正'}
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="sm-handheld-action justify-center disabled:opacity-45"
              data-handheld-upright
              disabled={!canUpright}
              onClick={() => setConfirmUpright(true)}
            >
              <RotateCcw aria-hidden size={16} className={canUpright ? 'text-[#7CE6FC]' : 'text-[#6c8094]'} />
              <span>{en ? 'Self-right' : '一键扶正'}</span>
            </button>
          )}
        </div>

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
