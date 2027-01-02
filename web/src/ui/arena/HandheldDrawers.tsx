import type { HandheldPanel } from '@/ui/common/HandheldFrame';
import { HudRoomPanel } from './HudRoomPanel';
import { QuickGraphicsPopover, type QuickGraphicsPopoverProps } from './QuickGraphicsPopover';
import type { QuickSimPopoverProps } from './QuickSimPopover';
import { HandheldRobot } from './quickSim/HandheldRobot';

export type { HandheldPanel };

export interface HandheldDrawerProps {
  panel: HandheldPanel;
  onClose: () => void;
  competitionBlocked: boolean;
  onOpenPlayerSettings: () => void;
  onRobotAction?: QuickSimPopoverProps['onRobotAction'];
  onDirectParamsChange?: QuickSimPopoverProps['onDirectParamsChange'];
  onToggleAimbotPreview?: QuickGraphicsPopoverProps['onToggleAimbotPreview'];
}

/** One mounted panel at a time. Opening a separate overlay returns ownership to the viewport. */
export function HandheldDrawer({
  panel, onClose, competitionBlocked, onOpenPlayerSettings, onRobotAction, onDirectParamsChange, onToggleAimbotPreview,
}: HandheldDrawerProps) {
  switch (panel) {
    case 'room':
      return <HudRoomPanel onDrawerClose={onClose} competitionBlocked={competitionBlocked} defaultTab="settings" />;
    case 'graphics':
      return <QuickGraphicsPopover handheld onClose={onClose} onToggleAimbotPreview={onToggleAimbotPreview} />;
    case 'robot':
      return competitionBlocked ? null : (
        <HandheldRobot onClose={onClose} onRobotAction={onRobotAction} onDirectParamsChange={onDirectParamsChange}
          onOpenPlayerSettings={onOpenPlayerSettings} />
      );
  }
}
