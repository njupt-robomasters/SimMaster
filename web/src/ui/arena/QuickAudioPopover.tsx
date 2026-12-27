import React from 'react';
import { Volume2, VolumeX, X } from 'lucide-react';
import { audioManager } from '@/audio';
import { MatchStage } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { TacticalNumberSlider } from '@/ui/common/TacticalNumberSlider';
import { ArenaChamferFrame, SM_THEME, TacticalToggleSwitch } from './arenaTheme';

export interface QuickAudioPopoverProps {
  onClose: () => void;
  className?: string;
}

/**
 * Top-right compact obsidian-glass Audio popover:
 * global mute switch + uniform cyan SFX / BGM sliders (0–100%) with test buttons.
 */
export function QuickAudioPopover({ onClose, className = '' }: QuickAudioPopoverProps) {
  const { t, language } = useI18n();
  const audioConfig = useAppStore((s) => s.audioConfig);
  const patchAudioConfig = useAppStore((s) => s.patchAudioConfig);

  const isMuted = !audioConfig.enabled;
  const sfxPct = Math.round(audioConfig.sfxVolume * 100);
  const bgmPct = Math.round(audioConfig.bgmVolume * 100);
  const sliderLabelWidthClass = language === 'en-US' ? 'w-[76px]' : 'w-[62px]';

  const handleTestSfx = () => {
    audioManager.setSfxVolume(audioConfig.sfxVolume);
    audioManager.setMuted(!audioConfig.enabled);
    void audioManager.playSfx('level_up');
  };

  const handleTestBgm = () => {
    audioManager.setBgmVolume(audioConfig.bgmVolume);
    audioManager.setMuted(!audioConfig.enabled);
    // Unlock resumes an existing track. Only start a preview when the local timeline is idle.
    const { currentRoom, matchSnapshot } = useAppStore.getState();
    if (audioConfig.enabled && audioConfig.bgmVolume > 0 && !currentRoom &&
        (!matchSnapshot || matchSnapshot.stage === MatchStage.NotStarted) &&
        !audioManager.getState().activeBgm && !audioManager.isCuePlaying()) {
      void audioManager.playBgm('robot_heart', { fadeMs: 0 });
    }
  };

  return (
    <ArenaChamferFrame
      cutSize={10}
      accentEdge="top"
      accentColor={SM_THEME.blue}
      showBrackets
      className={`w-[368px] max-w-[92vw] p-3 flex flex-col gap-2.5 ${className}`}
      data-quick-audio-popover
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-[#253852]">
        <div className="flex items-center gap-1.5">
          {isMuted ? (
            <VolumeX className="w-3.5 h-3.5 text-[#94A3B8]" data-muted-speaker-icon />
          ) : (
            <Volume2 className="w-3.5 h-3.5 text-[#36D97C]" />
          )}
          <span className="text-[13px] font-bold text-[#F1F6FC]">{t('web.audio.title')}</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="p-0.5 text-[#95ABC6] hover:text-white cursor-pointer"
          aria-label={t('web.audio.closeAria')}
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Global Mute Row */}
      <TacticalToggleSwitch
        title={t('web.audio.globalMute')}
        checked={isMuted}
        onChange={(muted) => patchAudioConfig({ enabled: !muted })}
        compact
        showDivider
      />

      {/* Sliders */}
      <div className={`space-y-2 transition-opacity ${isMuted ? 'opacity-60' : 'opacity-100'}`}>
        <div className="flex items-center gap-2">
          <TacticalNumberSlider
            label={t('web.audio.sfxVolume')}
            labelClassName={sliderLabelWidthClass}
            value={sfxPct}
            min={0}
            max={100}
            step={1}
            precision={0}
            unit="%"
            onChange={(nextPct) => patchAudioConfig({ sfxVolume: nextPct / 100 })}
            className="flex-1 min-w-0"
          />
          <button
            type="button"
            onClick={handleTestSfx}
            data-audio-test="sfx"
            className="shrink-0 h-[24px] px-2 rounded-[3px] bg-[#00B4D8]/18 hover:bg-[#00B4D8]/30 border border-[#00B4D8]/80 text-[10.5px] font-semibold text-[#7CE6FC] hover:text-white transition-colors cursor-pointer whitespace-nowrap"
          >
            {t('web.audio.preview')}
          </button>
        </div>

        <div className="flex items-center gap-2">
          <TacticalNumberSlider
            label={t('web.audio.bgmVolume')}
            labelClassName={sliderLabelWidthClass}
            value={bgmPct}
            min={0}
            max={100}
            step={1}
            precision={0}
            unit="%"
            onChange={(nextPct) => patchAudioConfig({ bgmVolume: nextPct / 100 })}
            className="flex-1 min-w-0"
          />
          <button
            type="button"
            onClick={handleTestBgm}
            data-audio-test="bgm"
            className="shrink-0 h-[24px] px-2 rounded-[3px] bg-[#00B4D8]/18 hover:bg-[#00B4D8]/30 border border-[#00B4D8]/80 text-[10.5px] font-semibold text-[#7CE6FC] hover:text-white transition-colors cursor-pointer whitespace-nowrap"
          >
            {t('web.audio.preview')}
          </button>
        </div>
      </div>
    </ArenaChamferFrame>
  );
}
