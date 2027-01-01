import { useMemo, useSyncExternalStore } from 'react';
import type { RobotInputCapabilities } from '@/input/InputAdapter';
import { useAppStore } from '@/store';
import {
  mobileTouchLayoutStore,
  useMobileTouchLayout,
  type MobileTouchLayoutStore,
} from './MobileTouchLayoutConfig';
import { AimPad, MoveStick } from './TouchAxes';
import { RuneButton, StanceSelector, TouchButton } from './TouchButtons';
import { CHAMFER_PLATE_CLIP, SAFE_AREA_STYLE, useTouchViewport, useTouchWidgets } from './touchViewport';
import { useTouchButtons } from './useTouchButtons';
import type { TouchLayoutStore } from './TouchLayoutStore';
import { HandheldTouchControls, type HandheldControlsProps } from './HandheldTouchControls';

const NOOP_SUBSCRIBE = () => () => {};
const NOOP_SNAPSHOT = () => null;

export interface MobileTouchControlsProps extends HandheldControlsProps {
  handheld?: boolean;
  visible?: boolean;
  /** Legacy layout store prop preserved for backward compatibility */
  store?: TouchLayoutStore;
  /** Primary mobile layout, preset, and sensitivity store */
  layoutStore?: MobileTouchLayoutStore;
  onOpenEditor?: () => void;
  className?: string;
}

function useLegacyWidgets(store?: TouchLayoutStore) {
  const snapshot = store ? () => store.getState() : NOOP_SNAPSHOT;
  const state = useSyncExternalStore(store?.subscribe ?? NOOP_SUBSCRIBE, snapshot, snapshot);
  const preset = state?.presets.find((p) => p.id === state.activePresetId) ?? state?.presets[0];
  return preset?.widgets;
}

function useResolvedCapabilities(
  selectedProfileId: string,
  override?: RobotInputCapabilities,
): Required<RobotInputCapabilities> {
  const robotCatalog = useAppStore((s) => s.robotCatalog);

  return useMemo(() => {
    if (override) {
      return {
        canJump: override.canJump !== false,
        hasFold: Boolean(override.hasFold),
        hasLegs: override.hasLegs !== false,
      };
    }
    const entry = robotCatalog.find((r) => r.profileId === selectedProfileId);
    if (!entry) {
      return { canJump: true, hasFold: false, hasLegs: true };
    }
    return {
      canJump: Boolean(entry.canJump),
      hasFold: Boolean(entry.hasFold),
      hasLegs: Boolean(entry.hasLegs),
    };
  }, [override, robotCatalog, selectedProfileId]);
}

export function MobileTouchControls(props: MobileTouchControlsProps) {
  if (!props.handheld) return <TabletTouchControls {...props} />;
  if (props.visible === false) return null;
  return (
    <HandheldTouchControls
      inputAdapter={props.inputAdapter}
      robotCapabilities={props.robotCapabilities}
      canActivatePowerRune={props.canActivatePowerRune}
      runeHoldProgress={props.runeHoldProgress}
      viewportSize={props.viewportSize}
      stickMode={props.stickMode}
    />
  );
}

function TabletTouchControls({
  inputAdapter,
  visible = true,
  stickMode = 'floating',
  store: legacyStore,
  layoutStore = mobileTouchLayoutStore,
  robotCapabilities,
  viewportSize,
  onOpenEditor,
  className = '',
}: MobileTouchControlsProps) {
  const { activePreset, aimSensitivity, stickDeadzone } = useMobileTouchLayout(layoutStore);
  const overrides = useLegacyWidgets(legacyStore);
  const viewport = useTouchViewport(viewportSize);
  const widgets = useTouchWidgets(activePreset.widgets, viewport, overrides);
  const profileId = useAppStore((s) => s.selectedProfileId);
  const { canJump, hasFold, hasLegs } = useResolvedCapabilities(profileId, robotCapabilities);
  const buttons = useTouchButtons(inputAdapter, visible, profileId);
  const access = useSyncExternalStore(inputAdapter.subscribeTouchAccess, inputAdapter.getTouchAccess);
  if (!visible) return null;

  // Fold occupies the jump slot unless the profile supports both actions.
  const foldSlot = canJump ? 'btn-fold' : 'btn-jump';

  return (
    <div
      className={`fixed inset-0 z-30 pointer-events-none select-none overflow-hidden ${className}`}
      style={SAFE_AREA_STYLE}
      data-testid="mobile-touch-controls"
      data-viewport-width={viewport.width}
      data-viewport-height={viewport.height}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="relative w-full h-full">
        {onOpenEditor && (
          <button
            type="button"
            onPointerDown={(e) => {
              e.stopPropagation();
              onOpenEditor();
            }}
            style={{ clipPath: CHAMFER_PLATE_CLIP }}
            className="absolute top-12 right-2 z-30 pointer-events-auto bg-[#0A1524]/82 hover:bg-[#10253E]/90 px-2.5 py-1 text-[11px] font-medium text-cyan-200 border border-cyan-400/45 shadow-[0_4px_14px_rgba(0,0,0,0.45)] transition-colors"
            aria-label="调整布局"
          >
            调整布局
          </button>
        )}

        <MoveStick
          widget={widgets['move-stick']}
          inputAdapter={inputAdapter}
          mode={stickMode}
          deadzone={stickDeadzone}
        />
        <AimPad widget={widgets['aim-pad']} inputAdapter={inputAdapter} sensitivity={aimSensitivity} />
        <TouchButton widget={widgets['btn-fire']} hold="fire" binding={buttons.fire} />
        <TouchButton widget={widgets['btn-autoaim']} hold="amber" binding={buttons.autoAim} />
        <TouchButton widget={widgets['btn-spin']} tap="cyan" binding={buttons.spin} />
        {canJump && (
          <TouchButton key="btn-jump" widget={widgets['btn-jump']} hold="emerald" binding={buttons.jump} />
        )}
        {hasFold && (
          <TouchButton
            key={foldSlot}
            widget={widgets[foldSlot]}
            tap="indigo"
            label={buttons.fold.active ? '展开' : '折叠'}
            binding={buttons.fold}
          />
        )}
        {hasLegs && (
          <StanceSelector
            widget={widgets['btn-stance']}
            legStance={buttons.legStance}
            onSelect={buttons.selectLegStance}
          />
        )}
        <TouchButton widget={widgets['btn-cap']} hold="cyan" binding={buttons.cap} />
        <RuneButton widget={widgets['btn-rune']} binding={buttons.rune} />
        <TouchButton widget={widgets['btn-supply']} tap="amber" binding={buttons.supply} />
        <TouchButton widget={widgets['btn-remote']} tap="emerald" binding={buttons.remote} />
        {access.camera && <TouchButton widget={widgets['btn-camera']} tap="cyan" binding={buttons.camera} />}
      </div>
    </div>
  );
}
