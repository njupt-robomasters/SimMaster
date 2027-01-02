import { lazy, Suspense, useSyncExternalStore } from 'react';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';

const CollisionCanvas = lazy(() => import('./CollisionCanvas'));
let enabled = typeof location !== 'undefined' && new URLSearchParams(location.search).get('debugCollision') === '1';
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const getEnabled = () => enabled;

export function CollisionDebugSwitch() {
  const { t } = useI18n();
  const active = useSyncExternalStore(subscribe, getEnabled, getEnabled);
  const allowed = useAppStore(s => !s.currentRoom || s.lobbyRules.allowDebugMode);
  if (!allowed) return null;
  return (
    <button type="button" role="switch" aria-checked={active} data-collision-toggle
      className="inline-flex items-center gap-2 rounded-[4px] border border-[#29435E] bg-[#0E1E30] h-[26px] px-2.5 text-[11px] text-[#A8C1DA] hover:border-[#3D648A] cursor-pointer aria-checked:text-[#EBF9FF] aria-checked:border-[#00D4FF]/80"
      onClick={() => {
        enabled = !enabled;
        listeners.forEach(listener => listener());
      }}>
      {t('web.markers.collisionWireframe')}
      <span className={active ? 'text-[#00D4FF]' : 'text-[#708399]'}>{active ? t('web.common.on') : t('web.common.off')}</span>
    </button>
  );
}

export function CollisionDebugOverlay() {
  const active = useSyncExternalStore(subscribe, getEnabled, getEnabled);
  const industrial = useAppStore(s => s.renderQuality.previewAimbotCamera);
  if (!active || industrial) return null;
  return <Suspense fallback={null}><CollisionCanvas /></Suspense>;
}
