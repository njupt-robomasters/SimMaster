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
  const { t, language } = useI18n();
  const en = handheld && language === 'en-US';
  const {
    chassisPriority, weaponPriority, perfLocked, fixedPerformance, isHeroSeat,
    chassisPower, heatLimit, handleChassisChange, handleWeaponChange,
  } = performance;
  const { uiPrefs, updateUiPrefs } = hud;
  return (
    <div className="flex flex-col gap-[14px]">
      <div className="rounded-[4px] border border-[#363D48] bg-[#191C22]/75 p-[18px] space-y-[10px]">
        <div className="flex items-center gap-[6px]">
          <h3 className="text-[14.5px] font-bold text-[#EFF4F8]">{en ? 'Performance' : '性能设置'}</h3>
          {!handheld && !fixedPerformance && <InfoDot tip="每局比赛需设置机器人性能，准备及自检阶段允许修改性能设置，比赛过程中不允许修改已有性能设置；若比赛前未手动选择，比赛开始后底盘和发射机构类型将被系统设置为指定类型" />}
        </div>
        <ComboRow<typeof chassisPriority | 'fixed'>
          label={en ? (fixedPerformance ? 'Power limit' : 'Chassis') : (fixedPerformance ? '底盘功率上限' : '底盘类型')}
          value={fixedPerformance ? 'fixed' : chassisPriority}
          disabled={perfLocked}
          valueColor="#E8EEF5"
          options={fixedPerformance ? [['fixed', chassisPower === undefined ? '—' : `${chassisPower} W`]] : [
            ['health', en ? 'HP' : '血量优先'],
            ['power', en ? 'Power' : '功率优先'],
          ]}
          onChange={(value) => { if (value !== 'fixed') handleChassisChange(value); }}
        />
        <ComboRow<typeof weaponPriority | 'fixed'>
          label={en ? (fixedPerformance ? 'Heat limit' : 'Launcher')
            : fixedPerformance ? (isHeroSeat ? '42mm 热量上限' : '17mm 热量上限') : '17mm发射机构类型'}
          value={fixedPerformance ? 'fixed' : weaponPriority}
          disabled={perfLocked}
          valueColor="#E8EEF5"
          options={fixedPerformance ? [['fixed', heatLimit === undefined ? '—' : `${heatLimit}`]] : [
            ['cooling', en ? 'Cooling' : '冷却优先'],
            ['burst', en ? 'Burst' : '爆发优先'],
          ]}
          onChange={(value) => { if (value !== 'fixed') handleWeaponChange(value); }}
        />
      </div>

      <div className="flex-1 rounded-[4px] border border-[#363D48] bg-[#191C22]/75 p-[18px] space-y-[10px]">
        <h3 className="text-[14.5px] font-bold text-[#EFF4F8]">{en ? 'View' : '图传'}</h3>
        <ComboRow
          label={en ? 'Orientation' : '图传方向'}
          value={uiPrefs.videoOrientation}
          valueColor="#42C4DC"
          options={[
            ['normal', en ? 'Normal' : '正向'],
            ['reversed', en ? 'Flipped' : '反向'],
          ]}
          onChange={(v) => updateUiPrefs({ videoOrientation: v })}
        />
        {handheld ? (
          <ComboRow
            label={en ? 'Crosshair' : '准心显示'}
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
            label="信道配置"
            tip="仿真图传虚拟信道标识（默认自动分配）"
            value={loggedIn ? 'auto' : 'none'}
            valueColor="#C8D0DA"
            disabled
            dataAttr="data-video-channel-row"
            options={[
              ['none', '-'],
              ['auto', '自动'],
              ['ch1', '信道 1'],
              ['ch2', '信道 2'],
              ['ch3', '信道 3'],
              ['ch4', '信道 4'],
            ]}
          />
        </>}
      </div>
    </div>
  );
}

export function HardwareSettings({ sensitivity, handheld }: { handheld?: boolean; sensitivity: Preferences['sensitivity'] }) {
  const { t, language } = useI18n();
  const en = handheld && language === 'en-US';
  const audioConfig = useAppStore((s) => s.audioConfig);
  const maxFps = useAppStore((s) => s.renderQuality.maxFps);
  const normalizedFps = maxFps === 0 || maxFps === 30 || maxFps === 120 ? maxFps : 60;
  const sfxPct = Math.round(audioConfig.sfxVolume * 100);
  const bgmPct = Math.round(audioConfig.bgmVolume * 100);
  return (
    <div className="rounded-[4px] border border-[#363D48] bg-[#191C22]/75 p-[18px] flex flex-col gap-[12px]">
      <h3 className="text-[14.5px] font-bold text-[#EFF4F8]">{handheld ? (en ? 'Controls & audio' : '操控与音量') : '硬件设置/图形设置'}</h3>

      <OfficialSliderRow
        label={en ? 'Sensitivity' : '控制灵敏度'}
        value={sensitivity.value}
        min={1}
        max={100}
        onChange={sensitivity.onChange}
      />
      <OfficialSliderRow
        label={en ? t('web.audio.sfxVolume') : '音量设置'}
        value={sfxPct}
        min={0}
        max={100}
        onChange={(v) => useAppStore.getState().patchAudioConfig({ sfxVolume: v / 100 })}
      />
      <OfficialSliderRow
        label={en ? t('web.audio.bgmVolume') : '背景音量设置'}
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
          label={en ? 'Frame rate' : '帧率设置'}
          controlWidth={110}
          value={String(normalizedFps)}
          valueColor="#E8EEF5"
          options={[
            ['30', '30 FPS'],
            ['60', '60 FPS'],
            ['120', '120 FPS'],
            ['0', en ? 'Unlimited' : '不限'],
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
      <h3 className="text-[14.5px] font-bold text-[#EFF4F8]">UI 设置/操作设置</h3>

      <div className="grid items-center gap-[12px]" style={{ gridTemplateColumns: '76px 1fr 1fr' }}>
        <span className="text-[12.8px] text-[#B4C6DA]">自定义UI</span>
        <button
          type="button"
          onClick={() => updateUiPrefs({ showCustomUi: !uiPrefs.showCustomUi })}
          className="h-[32px] rounded-[3px] border border-[#495160] bg-[#2C313A] hover:border-[#6A7688] text-[12.2px] text-[#E6ECF2] transition-colors cursor-pointer"
        >
          {uiPrefs.showCustomUi ? '隐藏' : '显示'}
        </button>
        <button
          type="button"
          onClick={() => {
            onClearCustomUi?.();
            useAppStore.getState().pushToast('info', '已清除自定义 UI 图层', 2400, 'hud:clear-custom-ui');
          }}
          className="h-[32px] rounded-[3px] border border-[#495160] bg-[#2C313A] hover:border-[#6A7688] text-[12.2px] text-[#E6ECF2] transition-colors cursor-pointer"
        >
          清除
        </button>
      </div>

      <ComboRow
        label="准心显示"
        value={uiPrefs.showCrosshair ? 'show' : 'hide'}
        valueColor="#42C4DC"
        options={[
          ['show', '显示'],
          ['hide', '隐藏'],
        ]}
        onChange={(v) => updateUiPrefs({ showCrosshair: v === 'show' })}
      />
      <ComboRow
        label="小地图设置"
        value={uiPrefs.showMinimap ? 'show' : 'hide'}
        valueColor="#42C4DC"
        options={[
          ['show', '显示'],
          ['hide', '隐藏'],
        ]}
        onChange={(v) => updateUiPrefs({ showMinimap: v === 'show' })}
      />
      <ComboRow
        label="显示设置"
        value={isFullscreen ? 'fullscreen' : 'windowed'}
        valueColor="#42C4DC"
        options={[
          ['fullscreen', '全屏'],
          ['windowed', '窗口化'],
        ]}
        onChange={(v) => {
          const wantFs = v === 'fullscreen';
          if (wantFs !== isFullscreen) void togglePlatformFullscreen();
        }}
      />
      <ComboRow
        label="键鼠控制指令来源"
        tip="自定义客户端和官方客户端同时仅能通过一个来源生成发送给机器人的键鼠指令。"
        value={uiPrefs.keyboardControlSource}
        valueColor="#42C4DC"
        dataAttr="data-control-command-source-row"
        options={[
          ['official', '官方客户端'],
          ['custom', '自定义客户端'],
        ]}
        onChange={(v) => updateUiPrefs({ keyboardControlSource: v })}
      />
    </div>
  );
}
