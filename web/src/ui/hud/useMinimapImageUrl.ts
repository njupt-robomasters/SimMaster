import { useEffect, useState } from 'react';
import type { ArenaId } from '@/contracts';
import { useAppStore } from '@/store';
import { getMinimapImageUrl } from './utils/minimapMath';

/** The preview and both HUD maps share the same verified image as the arena bundle. */
export function useMinimapImageUrl(arenaId: ArenaId): string | undefined {
  const resolve = useAppStore(s => s.commands.getMinimapUrl);
  const [image, setImage] = useState<{ arenaId: ArenaId; url: string }>();
  useEffect(() => {
    if (!resolve) return;
    let active = true;
    void resolve(arenaId).then(url => {
      if (active && url) setImage({ arenaId, url });
    }).catch(() => {
      // Keep the map grid available on a failed preview. Entry retries the verified bundle.
      if (active) setImage(undefined);
    });
    return () => { active = false; };
  }, [arenaId, resolve]);
  if (!resolve) return getMinimapImageUrl(arenaId);
  return image?.arenaId === arenaId ? image.url : undefined;
}
