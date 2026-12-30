import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { TacticalNumberSlider } from '@/ui/common/TacticalNumberSlider';

export function AudioVolumeControls() {
  const { t } = useI18n();
  const config = useAppStore((s) => s.audioConfig);
  const patch = useAppStore((s) => s.patchAudioConfig);
  return (
    <div data-audio-volumes className="space-y-3">
      {(['sfxVolume', 'bgmVolume'] as const).map((field) => (
        <TacticalNumberSlider
          key={field}
          label={field === 'sfxVolume' ? t('web.audio.sfxVolume') : t('web.audio.bgmVolume')}
          labelClassName="w-24"
          min={0} max={100} step={1} precision={0} unit="%"
          value={Math.round(config[field] * 100)}
          onChange={(pct) => patch({ [field]: pct / 100 })}
        />
      ))}
    </div>
  );
}
