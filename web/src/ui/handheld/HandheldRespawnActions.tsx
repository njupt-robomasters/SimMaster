import { useState } from 'react';
import type { RespawnCardModalProps } from '@/ui/hud/overlays/RespawnCardModal';

type RespawnActions = Pick<RespawnCardModalProps,
  'language' | 'canBuyImmediateRespawn' | 'respawnCost' | 'respawnReady' | 'onPlayerAction' | 'onModalChange'
>;

/** Confirm on the opposite side of the card so a double tap cannot spend team gold. */
export function HandheldRespawnActions({
  language, canBuyImmediateRespawn, respawnCost, respawnReady, onPlayerAction, onModalChange,
}: RespawnActions) {
  const en = language === 'en-US';
  const [confirm, setConfirm] = useState(false);
  const price = `${respawnCost} ${en ? 'gold' : '金币'}`;
  const complete = (action: 'buy-respawn' | 'confirm-respawn') => {
    if (action === 'buy-respawn' ? !canBuyImmediateRespawn || !confirm : !respawnReady) return;
    setConfirm(false);
    onPlayerAction?.(action);
    onModalChange?.('none');
  };
  return (
    <div className="flex gap-3">
      {canBuyImmediateRespawn && confirm ? (
        <>
          <button type="button" className="hh-secondary" data-handheld-cancel onClick={() => setConfirm(false)}>
            {en ? 'Cancel' : '取消'}
          </button>
          <button type="button" className="hh-primary" data-handheld-confirm="F1" onClick={() => complete('buy-respawn')}>
            {en ? 'Confirm' : '确认买活'} · {price}
          </button>
        </>
      ) : (
        <>
          {canBuyImmediateRespawn && (
            <button type="button" className="hh-secondary" data-handheld-action="F1" data-respawn-buyback-btn onClick={() => setConfirm(true)}>
              {en ? 'Buyback' : '买活'} · {price}
            </button>
          )}
          <button type="button" className="hh-primary" data-handheld-action="Y" data-respawn-free-btn
            disabled={!respawnReady} onClick={() => complete('confirm-respawn')}>
            {en ? 'Free respawn' : '免费复活'}
          </button>
        </>
      )}
    </div>
  );
}
