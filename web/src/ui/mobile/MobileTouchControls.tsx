import { HandheldTouchControls, type HandheldControlsProps } from './HandheldTouchControls';

export interface MobileTouchControlsProps extends HandheldControlsProps {
  visible?: boolean;
}

/** Unified touch controls for both phones (`handheld: true`) and tablets (`handheld: false`). */
export function MobileTouchControls(props: MobileTouchControlsProps) {
  if (props.visible === false) return null;
  return (
    <HandheldTouchControls
      inputAdapter={props.inputAdapter}
      handheld={Boolean(props.handheld)}
      robotCapabilities={props.robotCapabilities}
      canActivatePowerRune={props.canActivatePowerRune}
      runeHoldProgress={props.runeHoldProgress}
      viewportSize={props.viewportSize}
      stickMode={props.stickMode}
      onOpenEditor={props.onOpenEditor}
      className={props.className}
    />
  );
}
