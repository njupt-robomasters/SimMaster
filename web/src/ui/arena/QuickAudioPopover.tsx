import React from 'react';
import { Volume2, VolumeX, X } from 'lucide-react';
import { audioManager } from '@/audio';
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
  const audioConfig = useAppStore((s) => s.audioConfig);
  const patchAudioConfig = useAppStore((s) => s.patchAudioConfig);

  const isMuted = !audioConfig.enabled;
  const sfxPct = Math.round(audioConfig.sfxVolume * 100);
  const bgmPct = Math.round(audioConfig.bgmVolume * 100);

  const handleTestSfx = () => {
    audioManager.playSfx('ui-confirm');
  };

  const handleTestBgm = () => {
    audioManager.playSfx('countdown-tick');
  };

  return (
    <ArenaChamferFrame
      cutSize={10}
      accentEdge="top"
      accentColor={isMuted ? SM_THEME.red : SM_THEME.blue}
      showBrackets
      className={`w-[368px] max-w-[92vw] p-3 flex flex-col gap-2.5 ${className}`}
      data-quick-audio-popover
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-[#253852]">
        <div className="flex items-center gap-1.5">
          {isMuted ? (
            <VolumeX className="w-3.5 h-3.5 text-[#FF8C94]" />
          ) : (
            <Volume2 className="w-3.5 h-3.5 text-[#7CE6FC]" />
          )}
          <span className="text-[13px] font-bold text-[#F1F6FC]">音频控制</span>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`px-1.5 py-0.5 rounded-[2px] font-mono text-[10px] font-semibold border ${
              isMuted
                ? 'bg-[#2A1219]/80 border-[#C93844]/65 text-[#FF9DA6]'
                : 'bg-[#0E2A38]/80 border-[#00B4D8]/55 text-[#7CE6FC]'
            }`}
          >
            {isMuted ? '已静音' : `SFX ${sfxPct}% · BGM ${bgmPct}%`}
          </span>
          <button
            type="button"
            onClick={onClose}
            className="p-0.5 text-[#95ABC6] hover:text-white cursor-pointer"
            aria-label="关闭音频面板"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Global Mute Row */}
      <TacticalToggleSwitch
        title="全局静音"
        checked={isMuted}
        onChange={(muted) => patchAudioConfig({ enabled: !muted })}
        compact
        showDivider
      />

      {/* Sliders */}
      <div className={`space-y-2 transition-opacity ${isMuted ? 'opacity-60' : 'opacity-100'}`}>
        <div className="flex items-center gap-2">
          <TacticalNumberSlider
            label="音效音量 (SFX)"
            labelClassName="w-[88px]"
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
            className="shrink-0 h-[24px] px-2 rounded-[3px] bg-[#132539] hover:bg-[#1B3550] border border-[#325275] text-[10.5px] font-semibold text-[#7CE6FC] transition-colors cursor-pointer whitespace-nowrap"
          >
            试听
          </button>
        </div>

        <div className="flex items-center gap-2">
          <TacticalNumberSlider
            label="背景音乐 (BGM)"
            labelClassName="w-[88px]"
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
            className="shrink-0 h-[24px] px-2 rounded-[3px] bg-[#132539] hover:bg-[#1B3550] border border-[#325275] text-[10.5px] font-semibold text-[#7CE6FC] transition-colors cursor-pointer whitespace-nowrap"
          >
            试听
          </button>
        </div>
      </div>
    </ArenaChamferFrame>
  );
}
