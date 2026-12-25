import React, { useRef } from 'react';
import { Volume2, VolumeX } from 'lucide-react';
import { audioManager } from '@/audio';
import { useAppStore } from '@/store';
import { ArenaChamferFrame, SM_THEME, TacticalToggleSwitch } from '@/ui/arena/arenaTheme';

/**
 * Stage 2 Audio Tab: every slider and toggle maps directly to `useAppStore.audioConfig`
 * (`enabled`, `sfxVolume`, `bgmVolume`) and syncs straight into `AudioManager`.
 */
export function SettingsAudioTab() {
  const audioConfig = useAppStore((s) => s.audioConfig);
  const patchAudioConfig = useAppStore((s) => s.patchAudioConfig);
  const pushToast = useAppStore((s) => s.pushToast);

  const lastSfxRef = useRef(audioConfig.sfxVolume > 0 ? audioConfig.sfxVolume : 0.75);
  const lastBgmRef = useRef(audioConfig.bgmVolume > 0 ? audioConfig.bgmVolume : 0.35);

  const sfxMuted = audioConfig.sfxVolume <= 0.001;
  const bgmMuted = audioConfig.bgmVolume <= 0.001;

  const toggleSfxMute = () => {
    if (sfxMuted) {
      patchAudioConfig({ sfxVolume: lastSfxRef.current || 0.75 });
    } else {
      lastSfxRef.current = audioConfig.sfxVolume;
      patchAudioConfig({ sfxVolume: 0 });
    }
  };

  const toggleBgmMute = () => {
    if (bgmMuted) {
      patchAudioConfig({ bgmVolume: lastBgmRef.current || 0.35 });
    } else {
      lastBgmRef.current = audioConfig.bgmVolume;
      patchAudioConfig({ bgmVolume: 0 });
    }
  };

  const handlePlayTestSfx = (label: string, kind: 'ui-confirm' | 'countdown-tick') => {
    audioManager.playSfx(kind);
    pushToast('info', `已播放测试音频：${label}`);
  };

  return (
    <ArenaChamferFrame
      cutSize={10}
      accentEdge="left"
      accentColor={SM_THEME.blue}
      surfaceColor={SM_THEME.surfaceCard}
      borderColor="#324B6B"
      className="p-4 space-y-4"
    >
      <TacticalToggleSwitch
        title="全局音频总开关"
        checked={audioConfig.enabled}
        onChange={(enabled) => patchAudioConfig({ enabled })}
        showDivider
      />

      {/* SFX Volume */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12.5px] text-[#C2D4E8]">音效与裁判提示音 (SFX)</span>
          <div className="flex items-center gap-2">
            <span className="font-mono text-[12px] font-semibold text-[#00B4D8]">
              {`${Math.round(audioConfig.sfxVolume * 100)}%`}
            </span>
            <button
              type="button"
              onClick={toggleSfxMute}
              className="p-1 rounded bg-[#182638] border border-[#304A68] text-[#95ABC6] hover:text-white cursor-pointer"
              title={sfxMuted ? '恢复音效音量' : '静音音效'}
            >
              {sfxMuted ? (
                <VolumeX className="w-3.5 h-3.5 text-[#E63946]" />
              ) : (
                <Volume2 className="w-3.5 h-3.5 text-[#7CE6FC]" />
              )}
            </button>
            <button
              type="button"
              onClick={() => handlePlayTestSfx('音效与提示音', 'ui-confirm')}
              className="px-2 py-0.5 rounded bg-[#1A2D42] border border-[#35567B] text-[10.8px] text-[#7CE6FC] hover:brightness-115 cursor-pointer"
            >
              测试
            </button>
          </div>
        </div>
        <input
          type="range"
          min={0}
          max={1}
          step={0.01}
          value={audioConfig.sfxVolume}
          onChange={(e) => {
            const v = Number(e.target.value);
            if (v > 0) lastSfxRef.current = v;
            patchAudioConfig({ sfxVolume: v });
          }}
          className="w-full accent-[#00B4D8] cursor-pointer"
        />
      </div>

      {/* BGM Volume */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12.5px] text-[#C2D4E8]">背景音乐 (BGM)</span>
          <div className="flex items-center gap-2">
            <span className="font-mono text-[12px] font-semibold text-[#00B4D8]">
              {`${Math.round(audioConfig.bgmVolume * 100)}%`}
            </span>
            <button
              type="button"
              onClick={toggleBgmMute}
              className="p-1 rounded bg-[#182638] border border-[#304A68] text-[#95ABC6] hover:text-white cursor-pointer"
              title={bgmMuted ? '恢复背景音乐音量' : '静音背景音乐'}
            >
              {bgmMuted ? (
                <VolumeX className="w-3.5 h-3.5 text-[#E63946]" />
              ) : (
                <Volume2 className="w-3.5 h-3.5 text-[#7CE6FC]" />
              )}
            </button>
            <button
              type="button"
              onClick={() => handlePlayTestSfx('比赛提示音', 'countdown-tick')}
              className="px-2 py-0.5 rounded bg-[#1A2D42] border border-[#35567B] text-[10.8px] text-[#7CE6FC] hover:brightness-115 cursor-pointer"
            >
              测试
            </button>
          </div>
        </div>
        <input
          type="range"
          min={0}
          max={1}
          step={0.01}
          value={audioConfig.bgmVolume}
          onChange={(e) => {
            const v = Number(e.target.value);
            if (v > 0) lastBgmRef.current = v;
            patchAudioConfig({ bgmVolume: v });
          }}
          className="w-full accent-[#00B4D8] cursor-pointer"
        />
      </div>
    </ArenaChamferFrame>
  );
}
