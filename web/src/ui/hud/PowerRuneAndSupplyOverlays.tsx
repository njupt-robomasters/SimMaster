import React from 'react';
import { playerScreenMask } from '@/app/runtime/PlayerScreen';
import type {
  MatchRobotSnapshot,
  MatchSnapshot,
  PlayerActionKind,
  TeamSide,
} from '@/contracts';
import type {
  LargeRuneScoreState,
  PendingDeliveryState,
  SupplyModalMode,
} from './hudTypes';
import { PowerRuneHudCluster } from './overlays/PowerRuneHudCluster';
import { DeliveryCountdownBanner } from './overlays/DeliveryCountdownBanner';
import { SupplyExchangeModals } from './overlays/SupplyExchangeModals';

export interface PowerRuneAndSupplyOverlaysProps {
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
  /** Team shared 17mm quota total (default 1000) */
  teamAmmoQuotaTotal?: number;
  /** Team shared 17mm quota already used */
  teamAmmoQuotaUsed?: number;
  /** Out-of-combat remaining seconds */
  outOfCombatSeconds?: number;
  onPlayerAction?: (action: PlayerActionKind, amount?: number) => void;
  onSelectPracticeRune?: (isLarge: boolean) => void;
  hudScale?: number;
}

export function PowerRuneAndSupplyOverlays({
  snapshot,
  robot,
  viewerTeam,
  externalHoldProgress,
  largeRuneDetails,
  activeModal,
  onModalChange,
  pendingDelivery,
  renderDeliveryBanner = true,
  teamAmmoQuotaTotal = 1000,
  teamAmmoQuotaUsed,
  outOfCombatSeconds = 0,
  onPlayerAction,
  onSelectPracticeRune,
  hudScale = 1,
}: PowerRuneAndSupplyOverlaysProps) {
  const blocked = viewerTeam !== 'spectator' && playerScreenMask(snapshot.stage, robot) !== null;
  return (
    <>
      {!blocked && <PowerRuneHudCluster
        snapshot={snapshot}
        robot={robot}
        viewerTeam={viewerTeam}
        externalHoldProgress={externalHoldProgress}
        largeRuneDetails={largeRuneDetails}
        onTrigger={() => onPlayerAction?.('trigger-power-rune')}
        onSelectPracticeRune={onSelectPracticeRune}
        hudScale={hudScale}
      />}

      {!blocked && renderDeliveryBanner && pendingDelivery && pendingDelivery.remainingSeconds > 0 && (
        <DeliveryCountdownBanner delivery={pendingDelivery} hudScale={hudScale} />
      )}

      <SupplyExchangeModals
        snapshot={snapshot}
        robot={robot}
        viewerTeam={viewerTeam}
        activeModal={activeModal}
        onModalChange={onModalChange}
        pendingDelivery={pendingDelivery}
        teamAmmoQuotaTotal={teamAmmoQuotaTotal}
        teamAmmoQuotaUsed={teamAmmoQuotaUsed}
        outOfCombatSeconds={outOfCombatSeconds}
        onPlayerAction={onPlayerAction}
      />
    </>
  );
}
