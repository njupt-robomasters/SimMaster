import type { GpuPreference, RenderQualityConfig } from '@/contracts';
import { BUILTIN_FALLBACK_DICTIONARIES, resolveLanguagePreference } from '@/i18n';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import type { EngineContext } from './EngineContext';

/** Only Chromium needs a process restart. Native device changes rebuild the viewport in place. */
export class GpuSelection {
  private generation = 0;
  private applied: GpuPreference | null = null;
  private saved: GpuPreference | null = null;
  private requested: GpuPreference | null = null;
  private saving = false;

  constructor(private readonly context: EngineContext) {}

  bind(): void {
    if (!this.context.shell.isElectron()) return;
    const generation = ++this.generation;
    const initial = useAppStore.getState().renderQuality.gpuPreference;
    void this.context.shell.queryGpuInfo().then((info) => {
      if (generation !== this.generation || !info?.currentPreference) return;
      this.applied = info.appliedPreference;
      this.saved = this.requested = info.currentPreference;
      const state = useAppStore.getState();
      if (state.renderQuality.gpuPreference !== initial) {
        this.applyGpuPreference(state.renderQuality);
      } else if (initial !== info.currentPreference) {
        state.patchRenderQuality({ gpuPreference: info.currentPreference });
      }
      this.updateNotice();
    }).catch((err) => {
      if (generation === this.generation) this.failed('gpu.readFailed', err);
    });
  }

  dispose(): void {
    ++this.generation;
    this.applied = this.saved = this.requested = null;
    this.saving = false;
  }

  applyGpuPreference({ gpuPreference }: RenderQualityConfig): void {
    if (!this.applied || this.requested === gpuPreference) return;
    this.requested = gpuPreference;
    this.updateNotice();
    if (!this.saving) void this.persist(this.generation);
  }

  // Serialize writes so a rapid A → B → A cannot leave B in desktop-config.json.
  private async persist(generation: number): Promise<void> {
    this.saving = true;
    while (this.requested && this.requested !== this.saved) {
      const preference = this.requested;
      try {
        const result = await this.context.shell.saveGpuPreference(preference);
        if (generation !== this.generation) return;
        if (!result?.ok) throw new Error('Preference write rejected');
        this.saved = preference;
      } catch (err) {
        if (generation !== this.generation) return;
        this.failed('gpu.saveFailed', err);
        if (this.requested === preference && this.saved) {
          this.requested = this.saved;
          useAppStore.getState().patchRenderQuality({ gpuPreference: this.saved });
        }
      }
    }
    this.saving = false;
    this.updateNotice();
  }

  private updateNotice(): void {
    const gpuPreference = this.saving || this.saved !== this.requested || this.saved === this.applied
      ? null : this.saved;
    useAppStore.getState().setPendingGpuRestart(
      gpuPreference ? { gpuPreference, restarting: false } : null,
    );
  }

  async restartDesktopForGpuChange(): Promise<void> {
    const state = useAppStore.getState();
    const pending = state.pendingGpuRestart;
    if (!pending || pending.restarting || pending.gpuPreference !== this.saved || this.saving) return;
    const generation = this.generation;
    state.setPendingGpuRestart({ ...pending, restarting: true });
    try {
      const result = await this.context.shell.setGpuPreferenceAndRestart(pending.gpuPreference);
      if (generation !== this.generation || result?.relaunching) return;
      if (!result?.cancelled) this.failed('gpu.restartFailed', 'Relaunch rejected');
    } catch (err) {
      if (generation !== this.generation) return;
      this.failed('gpu.restartFailed', err);
    }
    this.updateNotice();
  }

  private failed(key: string, err: unknown): void {
    const state = useAppStore.getState();
    const message = BUILTIN_FALLBACK_DICTIONARIES[resolveLanguagePreference(state.language)][key];
    offlineLogger.warn('GPU', `${key} ${String(err)}`);
    state.pushToast('warning', message, 4500, 'engine:gpu-restart');
  }
}
