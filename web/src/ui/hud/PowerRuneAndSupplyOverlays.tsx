import { playerScreenMask } from '@/app/runtime/PlayerScreen';
import type {
  MatchRobotSnapshot,
  MatchSnapshot,
  PlayerActionKind,
  TeamSide,
} from '@/contracts';
import { HandheldPowerRune } from '@/ui/handheld/HandheldPowerRune';
import type {
  LargeRuneScoreState,
  PendingDeliveryState,
  SupplyModalMode,
} from './hudTypes';
import { PowerRuneHudCluster } from './overlays/PowerRuneHudCluster';
import { DeliveryCountdownBanner } from './overlays/DeliveryCountdownBanner';
import { SupplyExchangeModals } from './overlays/SupplyExchangeModals';

export interface PowerRuneAndSupplyOverlaysProps {
  handheld?: boolean;
  /** Opens the fullscreen mobile Power Rune (`F`) panel when `handheld` is true. */
  runePanelOpen?: boolean;
  onCloseRunePanel?: () => void;
  snapshot: MatchSnapshot;
  robot: MatchRobotSnapshot | undefined;
  viewerTeam: TeamSide;
  /** External F-key hold progress 0..1 */
  externalHoldProgress?: number;
  /** Optional Large Power Rune 5-group hit ring table state */
  largeRuneDetails?: LargeRuneScoreState | null;
  /** Active supply modal: 'none' | 'ammo' | 'hp' | 'respawn' */
  activeModal: SupplyModalMode;
  onModalChange?: (mode: SupplyModalMode) => void;
  /** Active 6-second remote delivery countdown banner */
  pendingDelivery?: PendingDeliveryState | null;
  /** Whether to render DeliveryCountdownBanner directly (default true; set false when ArenaHudRoot embeds it in the unified under-gold stack). */
  renderDeliveryBanner?: boolean;
  /** Out-of-combat remaining seconds */
  outOfCombatSeconds?: number;
  onPlayerAction?: (action: PlayerActionKind, amount?: number) => void;
  onSelectPracticeRune?: (isLarge: boolean) => void;
  hudScale?: number;
}

export function PowerRuneAndSupplyOverlays({
  handheld = false,
  runePanelOpen = false,
  onCloseRunePanel,
  snapshot,
  robot,
  viewerTeam,
  externalHoldProgress,
  largeRuneDetails,
  activeModal,
  onModalChange,
  pendingDelivery,
  renderDeliveryBanner = true,
  outOfCombatSeconds = 0,
  onPlayerAction,
  onSelectPracticeRune,
  hudScale = 1,
}: PowerRuneAndSupplyOverlaysProps) {
  const blocked = viewerTeam !== 'spectator' && playerScreenMask(snapshot.stage, robot) !== null;
  return (
    <>
      {!blocked && (!handheld ? (
        <PowerRuneHudCluster
          snapshot={snapshot}
          robot={robot}
          viewerTeam={viewerTeam}
          externalHoldProgress={externalHoldProgress}
          inputBlocked={activeModal !== 'none'}
          largeRuneDetails={largeRuneDetails}
          onTrigger={() => onPlayerAction?.('trigger-power-rune')}
          onSelectPracticeRune={onSelectPracticeRune}
          hudScale={hudScale}
        />
      ) : runePanelOpen ? (
        <HandheldPowerRune
          snapshot={snapshot}
          robot={robot}
          viewerTeam={viewerTeam}
          externalHoldProgress={externalHoldProgress}
          inputBlocked={activeModal !== 'none'}
          largeRuneDetails={largeRuneDetails}
          onTrigger={() => onPlayerAction?.('trigger-power-rune')}
          onSelectPracticeRune={onSelectPracticeRune}
          onClose={() => onCloseRunePanel?.()}
        />
      ) : null)}

      {!blocked && robot?.team === viewerTeam && renderDeliveryBanner && pendingDelivery && pendingDelivery.remainingSeconds > 0 && (
        <DeliveryCountdownBanner delivery={pendingDelivery} hudScale={hudScale} />
      )}

      <SupplyExchangeModals
        handheld={handheld}
        snapshot={snapshot}
        robot={robot}
        viewerTeam={viewerTeam}
        activeModal={activeModal}
        onModalChange={onModalChange}
        pendingDelivery={pendingDelivery}
        outOfCombatSeconds={outOfCombatSeconds}
        onPlayerAction={onPlayerAction}
      />
    </>
  );
}
