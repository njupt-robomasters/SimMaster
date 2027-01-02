import { useEffect, useState } from 'react';
import { togglePlatformFullscreen } from '@/app/PlatformShellAdapter';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import type { PlayerSettingsPanelViewProps } from '../PlayerSettingsPanelView';
import { ComboRow, InfoDot, OfficialSliderRow } from './PlayerFields';
import type { usePlayerPreferences } from './usePlayerPreferences';

type Preferences = ReturnType<typeof usePlayerPreferences>;

export function PerformanceSettings({ performance, hud, loggedIn, handheld }: {
  handheld?: boolean;
  performance: Preferences['performance'];
  hud: Preferences['hud'];
  loggedIn: boolean;
}) {
  const { t } = useI18n();
  const {
    chassisPriority, weaponPriority, perfLocked, fixedPerformance, isHeroSeat,
    chassisPower, heatLimit, handleChassisChange, handleWeaponChange,
  } = performance;
  const { uiPrefs, updateUiPrefs } = hud;
  return (
    <div className="flex flex-col gap-[14px]">
      <div className="rounded-[4px] border border-[#363D48] bg-[#191C22]/75 p-[18px] space-y-[10px]">
        <div className="flex items-center gap-[6px]">
          <h3 className="text-[14.5px] font-bold text-[#EFF4F8]">{t('web.playerSettings.performanceTitle')}</h3>
          {!handheld && !fixedPerformance && <InfoDot tip={t('web.playerSettings.performanceTip')} />}
        </div>
        <ComboRow<typeof chassisPriority | 'fixed'>
          label={t(fixedPerformance ? 'web.playerSettings.powerLimit' : 'web.playerSettings.chassisType')}
          value={fixedPerformance ? 'fixed' : chassisPriority}
          disabled={perfLocked}
          valueColor="#E8EEF5"
          options={fixedPerformance ? [['fixed', chassisPower === undefined ? '—' : `${chassisPower} W`]] : [
            ['health', t('web.playerSettings.chassisHealth')],
            ['power', t('web.playerSettings.chassisPower')],
          ]}
          onChange={(value) => { if (value !== 'fixed') handleChassisChange(value); }}
        />
        <ComboRow<typeof weaponPriority | 'fixed'>
          label={t(
            fixedPerformance
              ? (isHeroSeat ? 'web.playerSettings.heatLimit42' : 'web.playerSettings.heatLimit17')
              : 'web.playerSettings.launcher17Type',
          )}
          value={fixedPerformance ? 'fixed' : weaponPriority}
          disabled={perfLocked}
          valueColor="#E8EEF5"
          options={fixedPerformance ? [['fixed', heatLimit === undefined ? '—' : `${heatLimit}`]] : [
            ['cooling', t('web.playerSettings.launcherCooling')],
            ['burst', t('web.playerSettings.launcherBurst')],
          ]}
          onChange={(value) => { if (value !== 'fixed') handleWeaponChange(value); }}
        />
      </div>

      <div className="flex-1 rounded-[4px] border border-[#363D48] bg-[#191C22]/75 p-[18px] space-y-[10px]">
        <h3 className="text-[14.5px] font-bold text-[#EFF4F8]">{t('web.playerSettings.vtmTitle')}</h3>
        <ComboRow
          label={t('web.playerSettings.vtmOrientation')}
          value={uiPrefs.videoOrientation}
          valueColor="#42C4DC"
          options={[
            ['normal', t('web.playerSettings.vtmNormal')],
            ['reversed', t('web.playerSettings.vtmReversed')],
          ]}
          onChange={(v) => updateUiPrefs({ videoOrientation: v })}
        />
        {handheld ? (
          <ComboRow
            label={t('web.playerSettings.crosshairDisplay')}
            value={uiPrefs.showCrosshair ? 'show' : 'hide'}
            options={[['show', t('playerSettingsPanel.Show')], ['hide', t('playerSettingsPanel.Hide')]]}
            onChange={v => updateUiPrefs({ showCrosshair: v === 'show' })}
          />
        ) : <>
          <ComboRow
            label={t('playerSettingsPanel.VideoDecoding')}
            value="auto"
            disabled
            valueColor="#C8D0DA"
            options={[['auto', t('playerSettingsPanel.Auto')]]}
          />
          <ComboRow
            label={t('web.playerSettings.channelConfig')}
            tip={t('web.playerSettings.channelConfigTip')}
            value={loggedIn ? 'auto' : 'none'}
            valueColor="#C8D0DA"
            disabled
            dataAttr="data-video-channel-row"
            options={[
              ['none', '-'],
              ['auto', t('web.playerSettings.autoShort')],
              ['ch1', t('web.playerSettings.channelN', 1)],
              ['ch2', t('web.playerSettings.channelN', 2)],
              ['ch3', t('web.playerSettings.channelN', 3)],
              ['ch4', t('web.playerSettings.channelN', 4)],
            ]}
          />
        </>}
      </div>
    </div>
  );
}

export function HardwareSettings({ sensitivity, handheld }: { handheld?: boolean; sensitivity: Preferences['sensitivity'] }) {
  const { t } = useI18n();
  const audioConfig = useAppStore((s) => s.audioConfig);
  const maxFps = useAppStore((s) => s.renderQuality.maxFps);
  const normalizedFps = maxFps === 0 || maxFps === 30 || maxFps === 120 ? maxFps : 60;
  const sfxPct = Math.round(audioConfig.sfxVolume * 100);
  const bgmPct = Math.round(audioConfig.bgmVolume * 100);
  return (
    <div className="rounded-[4px] border border-[#363D48] bg-[#191C22]/75 p-[18px] flex flex-col gap-[12px]">
      <h3 className="text-[14.5px] font-bold text-[#EFF4F8]">
        {t(handheld ? 'web.playerSettings.controlsAudioTitle' : 'web.playerSettings.hardwareGraphicsTitle')}
      </h3>

      <OfficialSliderRow
        label={t('web.playerSettings.sensitivity')}
        value={sensitivity.value}
        min={1}
        max={100}
        onChange={sensitivity.onChange}
      />
      <OfficialSliderRow
        label={t('web.playerSettings.sfxVolume')}
        value={sfxPct}
        min={0}
        max={100}
        onChange={(v) => useAppStore.getState().patchAudioConfig({ sfxVolume: v / 100 })}
      />
      <OfficialSliderRow
        label={t('web.playerSettings.bgmVolume')}
        value={bgmPct}
        min={0}
        max={100}
        onChange={(v) => useAppStore.getState().patchAudioConfig({ bgmVolume: v / 100 })}
      />

      <div className="pt-[2px] space-y-[10px]">
        {!handheld && <ComboRow
          label={t('globalTopChrome.Vsync')}
          controlWidth={110}
          value="on"
          disabled
          valueColor="#C8D0DA"
          options={[['on', t('playerSettingsPanel.On')]]}
        />}
        <ComboRow
          label={t('web.playerSettings.fpsLimit')}
          controlWidth={110}
          value={String(normalizedFps)}
          valueColor="#E8EEF5"
          options={[
            ['30', '30 FPS'],
            ['60', '60 FPS'],
            ['120', '120 FPS'],
            ['0', t('web.playerSettings.fpsUnlimited')],
          ]}
          onChange={(v) => useAppStore.getState().patchRenderQuality({ maxFps: Number(v) })}
        />
      </div>
    </div>
  );
}

export function HudSettings({ hud, onClearCustomUi }: {
  hud: Preferences['hud'];
  onClearCustomUi: PlayerSettingsPanelViewProps['onClearCustomUi'];
}) {
  const { t } = useI18n();
  const { uiPrefs, updateUiPrefs } = hud;
  const [isFullscreen, setIsFullscreen] = useState(
    () => typeof document !== 'undefined' && Boolean(document.fullscreenElement),
  );
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const syncFullscreen = () => setIsFullscreen(Boolean(document.fullscreenElement));
    syncFullscreen();
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => document.removeEventListener('fullscreenchange', syncFullscreen);
  }, []);
  return (
    <div className="rounded-[4px] border border-[#363D48] bg-[#191C22]/75 p-[18px] flex flex-col gap-[14px]">
      <h3 className="text-[14.5px] font-bold text-[#EFF4F8]">{t('web.playerSettings.uiControlsTitle')}</h3>

      <div className="grid items-center gap-[12px]" style={{ gridTemplateColumns: '76px 1fr 1fr' }}>
        <span className="text-[12.8px] text-[#B4C6DA]">{t('web.playerSettings.customUi')}</span>
        <button
          type="button"
          onClick={() => updateUiPrefs({ showCustomUi: !uiPrefs.showCustomUi })}
          className="h-[32px] rounded-[3px] border border-[#495160] bg-[#2C313A] hover:border-[#6A7688] text-[12.2px] text-[#E6ECF2] transition-colors cursor-pointer"
        >
          {uiPrefs.showCustomUi ? t('playerSettingsPanel.Hide') : t('playerSettingsPanel.Show')}
        </button>
        <button
          type="button"
          onClick={() => {
            onClearCustomUi?.();
            useAppStore.getState().pushToast('info', t('web.playerSettings.customUiCleared'), 2400, 'hud:clear-custom-ui');
          }}
          className="h-[32px] rounded-[3px] border border-[#495160] bg-[#2C313A] hover:border-[#6A7688] text-[12.2px] text-[#E6ECF2] transition-colors cursor-pointer"
        >
          {t('web.common.clear')}
        </button>
      </div>

      <ComboRow
        label={t('web.playerSettings.crosshairDisplay')}
        value={uiPrefs.showCrosshair ? 'show' : 'hide'}
        valueColor="#42C4DC"
        options={[
          ['show', t('playerSettingsPanel.Show')],
          ['hide', t('playerSettingsPanel.Hide')],
        ]}
        onChange={(v) => updateUiPrefs({ showCrosshair: v === 'show' })}
      />
      <ComboRow
        label={t('web.playerSettings.minimapSettings')}
        value={uiPrefs.showMinimap ? 'show' : 'hide'}
        valueColor="#42C4DC"
        options={[
          ['show', t('playerSettingsPanel.Show')],
          ['hide', t('playerSettingsPanel.Hide')],
        ]}
        onChange={(v) => updateUiPrefs({ showMinimap: v === 'show' })}
      />
      <ComboRow
        label={t('web.playerSettings.displayMode')}
        value={isFullscreen ? 'fullscreen' : 'windowed'}
        valueColor="#42C4DC"
        options={[
          ['fullscreen', t('web.playerSettings.fullscreen')],
          ['windowed', t('web.playerSettings.windowed')],
        ]}
        onChange={(v) => {
          const wantFs = v === 'fullscreen';
          if (wantFs !== isFullscreen) void togglePlatformFullscreen();
        }}
      />
      <ComboRow
        label={t('web.playerSettings.inputSource')}
        tip={t('web.playerSettings.inputSourceTip')}
        value={uiPrefs.keyboardControlSource}
        valueColor="#42C4DC"
        dataAttr="data-control-command-source-row"
        options={[
          ['official', t('web.playerSettings.officialClient')],
          ['custom', t('web.playerSettings.customClient')],
        ]}
        onChange={(v) => updateUiPrefs({ keyboardControlSource: v })}
      />
    </div>
  );
}
