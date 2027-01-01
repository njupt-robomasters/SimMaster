import { memo, useMemo, useSyncExternalStore } from 'react';
import type { InputAdapter, RobotInputCapabilities } from '@/input/InputAdapter';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import type { HandheldControlId, StageSize } from './handheldLayout';
import { handheldLayoutStore, activeHandheldPreset } from './handheldLayoutStore';
import { HandheldWidgetView } from './HandheldWidgetView';
import { useHandheldPointers } from './useHandheldPointers';
import { useHandheldStage } from './useHandheldStage';

export interface HandheldControlsProps {
  inputAdapter: InputAdapter;
  canActivatePowerRune?: boolean;
  runeHoldProgress?: number;
  robotCapabilities?: RobotInputCapabilities;
  viewportSize?: StageSize;
  stickMode?: 'floating' | 'fixed';
}

type Access = ReturnType<InputAdapter['getTouchAccess']>;

function available(id: HandheldControlId, access: Access, caps: RobotInputCapabilities, rune: boolean) {
  if (id === 'aim-pad') return true;
  if (id === 'btn-camera') return access.camera;
  if (!access.drive) return false;
  if (id === 'btn-autoaim') return access.autoAim;
  if (id === 'btn-jump') return caps.canJump;
  if (id === 'btn-fold') return caps.hasFold;
  if (id === 'btn-stance') return caps.hasLegs;
  if (id === 'btn-rune') return rune;
  return true;
}

function ActiveControls({
  inputAdapter, access, viewportSize, robotCapabilities = {}, stickMode = 'fixed', canActivatePowerRune = false, runeHoldProgress,
}: HandheldControlsProps & { access: Access }) {
  const en = useI18n().language === 'en-US';
  const layout = useSyncExternalStore(handheldLayoutStore.subscribe, handheldLayoutStore.getState);
  const preset = activeHandheldPreset(layout);
  const { ref, size, widgets } = useHandheldStage(preset, viewportSize);
  const visible = useMemo(
    () => widgets.filter((widget) => widget.visible && available(widget.id, access, robotCapabilities, canActivatePowerRune)),
    [widgets, access, robotCapabilities, canActivatePowerRune],
  );
  const { feedback, handlers } = useHandheldPointers(inputAdapter, preset, stickMode, visible);

  return (
    <div
      ref={ref}
      className="htc-stage htc-live"
      data-testid="mobile-touch-controls"
      data-handheld-preset={preset.id}
      data-viewport-width={size.width}
      data-viewport-height={size.height}
      onContextMenu={(event) => event.preventDefault()}
    >
      {visible.map((widget) => (
        <HandheldWidgetView
          key={widget.id}
          widget={widget}
          en={en}
          feedback={feedback}
          runeProgress={runeHoldProgress}
          {...handlers(widget)}
        />
      ))}
    </div>
  );
}

export const HandheldTouchControls = memo(function HandheldTouchControls(props: HandheldControlsProps) {
  const { inputAdapter } = props;
  const access = useSyncExternalStore(inputAdapter.subscribeTouchAccess, inputAdapter.getTouchAccess);
  const seat = useAppStore((state) => state.selectedRobotId);
  const profile = useAppStore((state) => state.selectedProfileId);
  if (access.suspended) return null;
  // Permission or seat changes invalidate the previous fingers, even if the next robot uses the same layout.
  return <ActiveControls key={[seat, profile, access.generation].join('/')} access={access} {...props} />;
});
