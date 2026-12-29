import { type GpuPreference, type RenderQualityConfig } from '@/contracts';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import type { EngineContext } from './EngineContext';

export class GpuSelection {
  constructor(
    private readonly context: EngineContext,
  ) {}

  gpuInfoSynced = false;
  bootElectronGpuPref: GpuPreference | null = null;
  bootElectronAdapterId: string | null = null;
  appliedElectronGpuPref: GpuPreference | null = null;
  appliedElectronAdapterId: string | null = null;

  getBootElectronGpuConfig(): {
    gpuPreference: GpuPreference;
    selectedAdapterId: string | null;
  } | null {
    if (!this.gpuInfoSynced || !this.bootElectronGpuPref) return null;
    return {
      gpuPreference: this.bootElectronGpuPref,
      selectedAdapterId: this.bootElectronAdapterId,
    };
  }

  private resolveEffectiveGpuConfig(quality: RenderQualityConfig): {
    effectivePref: GpuPreference;
    adapterLabel: string;
    isAlreadyActive: boolean;
  } {
    const st = useAppStore.getState();
    const matched = quality.selectedAdapterId
      ? st.availableGpus.find((g) => g.id === quality.selectedAdapterId)
      : undefined;
    const effectivePref: GpuPreference =
      matched?.kind === 'discrete'
        ? 'high-performance'
        : matched?.kind === 'integrated'
          ? 'low-power'
          : quality.gpuPreference;

    const adapterLabel =
      matched?.name ??
      (quality.selectedAdapterId
        ? quality.selectedAdapterId
        : effectivePref === 'high-performance'
          ? '高性能显卡'
          : effectivePref === 'low-power'
            ? '节能核显'
            : '自动选择显卡');

    const activeNameCandidates = [
      st.renderStatus.running ? st.renderStatus.activeGpu : '',
      st.renderStats.gpuName,
    ]
      .map((s) => (s || '').trim().toLowerCase())
      .filter((s) => s.length > 0 && s !== 'auto' && s !== 'detecting...');

    const matchedNameLower = matched?.name?.trim().toLowerCase() ?? '';
    const matchesActiveByName = Boolean(
      matchedNameLower &&
        activeNameCandidates.some(
          (cand) => cand.includes(matchedNameLower) || matchedNameLower.includes(cand),
        ),
    );
    const isAlreadyActive = Boolean(
      matched &&
        (matched.isActive === true || matchesActiveByName) &&
        effectivePref === (this.bootElectronGpuPref ?? effectivePref),
    );

    return { effectivePref, adapterLabel, isAlreadyActive };
  }

  applyGpuPreference(quality: RenderQualityConfig): void {
    const st = useAppStore.getState();
    // Switching GPU while 光追渲染器 is active switches LIVE inside native render with ZERO Electron restart.
    if (st.activeRenderBackendId === 'render-shm') {
      const adapterChanged = quality.selectedAdapterId !== this.appliedElectronAdapterId;
      this.appliedElectronGpuPref = quality.gpuPreference;
      this.appliedElectronAdapterId = quality.selectedAdapterId;
      if (st.pendingGpuRestart) {
        st.setPendingGpuRestart(null);
      }
      if (
        adapterChanged &&
        quality.selectedAdapterId &&
        typeof this.context.localEngine.isConnected === 'function' &&
        this.context.localEngine.isConnected() &&
        typeof this.context.localEngine.configureRender === 'function' &&
        st.renderStatus.running
      ) {
        const w = st.renderStatus.width || 1280;
        const h = st.renderStatus.height || 720;
        void this.context.localEngine
          .configureRender({
            enabled: true,
            width: w,
            height: h,
            adapterId: quality.selectedAdapterId,
            arenaId: st.arenaId,
            venueId: st.venueId,
            quality,
          })
          .then((res) => {
            if (!this.context.disposed && res) {
              useAppStore.getState().setRenderStatus(res);
            }
          })
          .catch((err) => {
            offlineLogger.warn('GPU', `Live render GPU switch failed: ${String(err)}`);
          });
      }
      return;
    }

    if (!this.context.shell.isElectron() || !this.gpuInfoSynced) return;
    const prefChanged = quality.gpuPreference !== this.appliedElectronGpuPref;
    const adapterChanged = quality.selectedAdapterId !== this.appliedElectronAdapterId;
    if (!prefChanged && !adapterChanged) return;

    this.appliedElectronGpuPref = quality.gpuPreference;
    this.appliedElectronAdapterId = quality.selectedAdapterId;

    const { effectivePref, adapterLabel, isAlreadyActive } = this.resolveEffectiveGpuConfig(quality);
    const revertedToBoot =
      quality.gpuPreference === this.bootElectronGpuPref &&
      quality.selectedAdapterId === this.bootElectronAdapterId;

    offlineLogger.info(
      'GPU',
      `Saving desktop GPU preference (no auto-restart): pref=${effectivePref} adapter=${quality.selectedAdapterId ?? 'auto'} alreadyActive=${isAlreadyActive}`,
    );

    // Always persist quietly without abruptly terminating the Electron window.
    void this.context.shell
      .saveGpuPreference(effectivePref, quality.selectedAdapterId)
      .catch((err) => {
        offlineLogger.warn('GPU', `Failed to save GPU preference: ${String(err)}`);
      });

    if (revertedToBoot) {
      st.setPendingGpuRestart(null);
      return;
    }

    if (isAlreadyActive) {
      st.setPendingGpuRestart(null);
      st.pushToast('info', `当前已在使用 ${adapterLabel}，无需重启`, 3200, 'engine:gpu-restart');
      return;
    }

    st.setPendingGpuRestart({
      adapterId: quality.selectedAdapterId,
      adapterLabel,
      gpuPreference: effectivePref,
      restarting: false,
    });
    st.pushToast(
      'info',
      '已保存显卡偏好，点击「立即重启生效」即可应用',
      4200,
      'engine:gpu-restart',
    );
  }

  async restartDesktopForGpuChange(): Promise<void> {
    if (!this.context.shell.isElectron()) return;
    const st = useAppStore.getState();
    const pending = st.pendingGpuRestart;
    const targetPref = pending?.gpuPreference ?? st.renderQuality.gpuPreference;
    const targetAdapterId = pending ? pending.adapterId : st.renderQuality.selectedAdapterId;
    const adapterLabel = pending?.adapterLabel ?? '所选显卡';

    st.setPendingGpuRestart({
      adapterId: targetAdapterId,
      adapterLabel,
      gpuPreference: targetPref,
      restarting: true,
    });
    st.pushToast('info', '正在保存配置并重启 SimMaster 桌面端…', 4500, 'engine:gpu-restart');

    try {
      const res = await this.context.shell.setGpuPreferenceAndRestart(targetPref, targetAdapterId);
      if (!res?.relaunching) {
        useAppStore.getState().setPendingGpuRestart({
          adapterId: targetAdapterId,
          adapterLabel,
          gpuPreference: targetPref,
          restarting: false,
        });
      }
    } catch (err) {
      offlineLogger.warn('GPU', `Failed to restart desktop for GPU change: ${String(err)}`);
      useAppStore.getState().setPendingGpuRestart({
        adapterId: targetAdapterId,
        adapterLabel,
        gpuPreference: targetPref,
        restarting: false,
      });
    }
  }
}
