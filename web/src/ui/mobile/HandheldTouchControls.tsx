import { memo, useMemo, useSyncExternalStore, type MouseEvent } from 'react';
import { SlidersHorizontal } from 'lucide-react';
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
  handheld?: boolean;
  canActivatePowerRune?: boolean;
  runeHoldProgress?: number;
  robotCapabilities?: RobotInputCapabilities;
  viewportSize?: StageSize;
  stickMode?: 'floating' | 'fixed';
  onOpenEditor?: () => void;
  className?: string;
}

type Access = ReturnType<InputAdapter['getTouchAccess']>;

const preventContextMenu = (event: MouseEvent) => event.preventDefault();

function available(id: HandheldControlId, access: Access) {
  if (id === 'aim-pad') return true;
  if (id === 'btn-camera') return access.camera;
  return access.drive;
}

function ActiveControls({
  inputAdapter,
  access,
  handheld = true,
  viewportSize,
  stickMode = 'fixed',
  onOpenEditor,
  className,
}: HandheldControlsProps & { access: Access }) {
  const en = useI18n().language === 'en-US';
  const layout = useSyncExternalStore(handheldLayoutStore.subscribe, handheldLayoutStore.getState);
  const robotActions = useSyncExternalStore(inputAdapter.subscribeRobotActions, inputAdapter.getRobotActions);
  const actionState = useSyncExternalStore(inputAdapter.subscribeRobotActionState, inputAdapter.getRobotActionState);
  const preset = activeHandheldPreset(layout);
  const { ref, size, widgets } = useHandheldStage(preset, viewportSize, robotActions);
  const visible = useMemo(
    () => widgets.filter((widget) => widget.visible && available(widget.id, access)),
    [widgets, access],
  );
  const { feedback, widgetHandlers } = useHandheldPointers(inputAdapter, preset, stickMode, visible);

  return (
    <div
      ref={ref}
      className={className ? `htc-stage htc-live ${className}` : 'htc-stage htc-live'}
      data-testid="mobile-touch-controls"
      data-touch-surface={handheld ? 'phone' : 'tablet'}
      data-touch-preset={preset.id}
      data-handheld-preset={handheld ? preset.id : undefined}
      data-viewport-width={size.width}
      data-viewport-height={size.height}
      onContextMenu={preventContextMenu}
    >
      {!handheld && onOpenEditor && (
        <button
          type="button"
          className="htc-tablet-edit-btn"
          data-touch-open-editor
          aria-label={en ? 'Edit layout' : '调整布局'}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={onOpenEditor}
        >
          <SlidersHorizontal size={14} aria-hidden />
          <span>{en ? 'Layout' : '调整布局'}</span>
        </button>
      )}
      {visible.map((widget) => (
        <HandheldWidgetView
          key={widget.id}
          widget={widget}
          en={en}
          live
          pressed={feedback.held.has(widget.id)}
          actionActive={Boolean(widget.action && actionState[widget.action.id])}
          aimFireState={widget.id === 'btn-fire' ? feedback.aimFireState : undefined}
          autoAimAvailable={widget.id === 'btn-fire' ? access.autoAim : undefined}
          {...widgetHandlers}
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
