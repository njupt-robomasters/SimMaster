import { useEffect, useState } from 'react';
import { Gamepad2, LogOut, Maximize, Minimize, Volume2, VolumeX } from 'lucide-react';
import { togglePlatformFullscreen } from '@/app/PlatformShellAdapter';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';

function FullscreenAction() {
  const { language } = useI18n();
  const [full, setFull] = useState(() => typeof document !== 'undefined' && Boolean(document.fullscreenElement));
  useEffect(() => {
    const sync = () => setFull(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);
  if (typeof document === 'undefined' || !document.fullscreenEnabled) return null;
  const label = language === 'en-US'
    ? (full ? 'Exit fullscreen' : 'Fullscreen')
    : (full ? '退出全屏' : '进入全屏');
  return (
    <button type="button" className="sm-handheld-action" onClick={togglePlatformFullscreen}
      aria-label={label} data-handheld-fullscreen>
      {full ? <Minimize size={18} /> : <Maximize size={18} />}
    </button>
  );
}

export function HandheldSystemActions({ arena, onClose }: { arena: boolean; onClose: () => void }) {
  const { t, language } = useI18n();
  const sound = useAppStore(s => s.audioConfig.enabled);
  const layout = language === 'en-US' ? 'Touch layout' : '触控布局';
  const leave = language === 'en-US' ? 'Main menu' : '返回主菜单';
  return (
    <>
      {arena && <FullscreenAction />}
      <button type="button" className="sm-handheld-action" data-top-chrome-audio-btn aria-pressed={!sound}
        aria-label={sound ? t('web.topChrome.audioSettingsAria') : t('web.topChrome.audioTooltipMuted')}
        onClick={() => useAppStore.getState().patchAudioConfig({ enabled: !sound })}>
        {sound ? <Volume2 size={18} /> : <VolumeX size={18} className="text-[#a8b7ca]" />}
      </button>
      {arena && (
        <>
          <button type="button" className="sm-handheld-action" aria-label={layout} data-handheld-touch-editor
            onClick={() => {
              onClose();
              useAppStore.getState().openOverlay('touchEditor');
            }}>
            <Gamepad2 size={18} className="text-[#7CE6FC]" />
            <span className="sm-handheld-compact-label">{layout}</span>
          </button>
          <button type="button" className="sm-handheld-action" aria-label={leave} data-handheld-exit
            onClick={() => {
              onClose();
              useAppStore.getState().openArenaEscModal();
            }}>
            <LogOut size={17} />
            <span className="sm-handheld-compact-label">{leave}</span>
          </button>
        </>
      )}
    </>
  );
}
