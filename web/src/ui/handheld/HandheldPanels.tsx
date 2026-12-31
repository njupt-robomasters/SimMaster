import { useState, type ReactNode } from 'react';
import {
  Boxes, ChevronRight, Gavel, HeartPulse, PanelsTopLeft, RotateCcw, UserRoundCog, type LucideIcon,
} from 'lucide-react';
import { useI18n } from '@/i18n';
import { HandheldFrame } from '@/ui/common/HandheldFrame';
import type { ArenaHudRootProps } from '@/ui/hud/hudTypes';
import type { HandheldAction } from './handheldAccess';
import type { HandheldNavigation } from './useHandheldNavigation';

interface ActionProps extends Pick<ArenaHudRootProps, 'onPlayerAction' | 'onSupplyModalChange'> {
  navigation: HandheldNavigation;
  onOpenPlayerSettings?: () => void;
}

function actionLabels(en: boolean): Record<HandheldAction, [LucideIcon, string]> {
  return {
    O: [Boxes, en ? '17 mm ammunition' : '17 mm 弹药补给'],
    I: [Boxes, en ? '42 mm ammunition' : '42 mm 弹药补给'],
    H: [HeartPulse, en ? 'Remote HP & ammo' : '远程回血与补给'],
    P: [UserRoundCog, en ? 'Seat & player settings' : '战车登录与设置'],
    R: [RotateCcw, en ? 'Self-right' : '扶正战车'],
  };
}

export function HandheldActions({ navigation, onPlayerAction, onOpenPlayerSettings, onSupplyModalChange }: ActionProps) {
  const en = useI18n().language === 'en-US';
  const labels = actionLabels(en);
  const [confirming, setConfirming] = useState(false);
  // In the two-column action grid, force the second tap onto the other side of the screen.
  const rightButton = navigation.actions.indexOf('R') % 2 === 1;

  function activate(id: HandheldAction) {
    if (!navigation.actions.includes(id)) return;
    if (id === 'R' && !confirming) {
      setConfirming(true);
      return;
    }
    navigation.close();
    if (id === 'P') onOpenPlayerSettings?.();
    else if (id === 'R') onPlayerAction?.('upright-robot');
    else onSupplyModalChange?.(id === 'H' ? 'hp' : 'ammo');
  }

  return (
    <HandheldFrame panel="actions" icon={PanelsTopLeft} title={en ? 'Actions' : '战车操作'} onClose={navigation.close}>
      <div className="sm-handheld-scroll flex flex-col" data-handheld-sheet="actions">
        {confirming && navigation.actions.includes('R') ? (
          <div className="hh-surface">
            <p className="mb-4 mt-1 text-center text-base font-semibold">{en ? 'Right the robot in place?' : '确定原地扶正战车？'}</p>
            <div className={`flex gap-3 ${rightButton ? 'flex-row-reverse' : ''}`}>
              <button type="button" className="hh-secondary" onClick={() => setConfirming(false)}>{en ? 'Cancel' : '取消'}</button>
              <button type="button" className="hh-primary" data-handheld-confirm="R" onClick={() => activate('R')}>
                {en ? 'Confirm' : '确认扶正'}
              </button>
            </div>
          </div>
        ) : (
          <div className={`m-auto grid w-full gap-3 ${navigation.actions.length === 1 ? 'max-w-[320px]' : 'max-w-[650px] grid-cols-2'}`}>
            {navigation.actions.map(id => {
              const [Icon, label] = labels[id];
              return (
                <button type="button" key={id} data-handheld-action={id} onClick={() => activate(id)}
                  className="flex min-h-20 items-center gap-2 rounded-xl border border-[#36516e] bg-[#13263a] px-3 text-left font-semibold sm:gap-3 sm:px-4">
                  <Icon size={23} className="shrink-0 text-[#7ce6fc]" aria-hidden />
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{label}</span>
                  <kbd className="min-w-6 rounded border border-[#486783] p-1 text-center text-[#b9cadf]">{id}</kbd>
                  <ChevronRight size={16} className="shrink-0 text-slate-400" aria-hidden />
                </button>
              );
            })}
          </div>
        )}
      </div>
    </HandheldFrame>
  );
}

export function HandheldReferee({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  const en = useI18n().language === 'en-US';
  return (
    <HandheldFrame panel="referee" icon={Gavel} title={en ? 'Match controls' : '裁判操作'} onClose={onClose}>
      <div className="sm-handheld-scroll flex flex-col" data-handheld-sheet="referee">
        {children}
      </div>
    </HandheldFrame>
  );
}
