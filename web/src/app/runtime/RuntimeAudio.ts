import type { AssetManager } from '@/assets';
import { audioManager, readPersistedAudioSettings } from '@/audio';
import type { UnifiedMultiplayerManager } from '@/net';
import { useAppStore } from '@/store';
import type { AudioConfig } from '@/store/types';

/** Restore volume synchronously before startup, then follow the room clock or the local match. */
export class RuntimeAudio {
  private unsubscribeBgmSync: (() => void) | null = null;
  private uninstallUnlockHooks: (() => void) | null = null;
  private lastBgmStageKey: string | null = null;

  constructor(private readonly multiplayer: Pick<UnifiedMultiplayerManager, 'getRoomAudioAnchor'>) {}

  initialize(assets: AssetManager, current: AudioConfig): void {
    this.uninstallUnlockHooks = audioManager.installUnlockHooks();
    audioManager.setAssetManager(assets);
    const savedAudio = readPersistedAudioSettings();
    const effectiveAudio = {
      enabled: savedAudio.muted !== undefined ? !savedAudio.muted : current.enabled,
      bgmVolume: savedAudio.bgmVolume ?? current.bgmVolume,
      sfxVolume: savedAudio.sfxVolume ?? current.sfxVolume,
    };
    audioManager.setBgmVolume(effectiveAudio.bgmVolume, { persist: false });
    audioManager.setSfxVolume(effectiveAudio.sfxVolume, { persist: false });
    audioManager.setMuted(!effectiveAudio.enabled, { persist: false });
    if (
      current.enabled !== effectiveAudio.enabled ||
      current.bgmVolume !== effectiveAudio.bgmVolume ||
      current.sfxVolume !== effectiveAudio.sfxVolume
    ) {
      useAppStore.setState({ audioConfig: effectiveAudio });
    }
  }

  reset(): void {
    this.lastBgmStageKey = null;
    audioManager.setRoomAudioAnchor(null);
  }

  dispose(): void {
    this.unsubscribeBgmSync?.();
    this.unsubscribeBgmSync = null;
    this.uninstallUnlockHooks?.();
    this.uninstallUnlockHooks = null;
    audioManager.setRoomAudioAnchor(null);
  }

  bind(isBootstrapping: () => boolean): void {
    if (this.unsubscribeBgmSync) return;
    let prevScreen: string | undefined;
    let prevStage: number | undefined;
    let prevHandoffStatus: string | undefined;
    let prevRoomCode: string | null | undefined;
    this.unsubscribeBgmSync = useAppStore.subscribe((state) => {
      // Wait for the manifest so playback uses a verified cached URL from the first request.
      if (isBootstrapping()) return;
      const stage = state.screen === 'arena' ? (state.matchSnapshot?.stage ?? 0) : -1;
      const handoffStatus = state.desktopHandoffState.status;
      const roomCode = state.currentRoom?.roomCode ?? null;
      if (
        state.screen === prevScreen &&
        stage === prevStage &&
        handoffStatus === prevHandoffStatus &&
        roomCode === prevRoomCode
      ) {
        return;
      }
      prevScreen = state.screen;
      prevStage = stage;
      prevHandoffStatus = handoffStatus;
      prevRoomCode = roomCode;
      this.sync();
    });
  }

  /**
   * Aligns BGM & cue timing with native `RoomAudioClock.Track` + `WavLoopPlayer.StreamTrackSequence`:
   *  - Outside arena / NotStarted: `robot_heart`
   *  - Preparation (1) & SelfCheck (2): `prep_3min`
   *  - Countdown5s (3): NO BGM (stop immediately) + `countdown_5s` SFX cue only
   *  - InProgress (4): `match_loop` (starting only after countdown finishes & any active `countdown_5s` completes)
   *  - Settlement (5): stop BGM immediately, play `match_end` SFX to completion, THEN resume `robot_heart`
   *  - Paused (6): pause active BGM in place without switching tracks
   */
  sync(): void {
    const s = useAppStore.getState();
    if (s.desktopHandoffState.status === 'parked-in-desktop') {
      this.reset();
      return;
    }
    const roomAnchor = s.screen === 'arena' ? this.multiplayer.getRoomAudioAnchor() : null;
    audioManager.setRoomAudioAnchor(roomAnchor);
    if (roomAnchor) {
      this.lastBgmStageKey = null;
      return;
    }
    const stage = s.screen === 'arena' ? (s.matchSnapshot?.stage ?? 0) : -1;
    const key = `${s.screen}:${stage}`;
    if (key === this.lastBgmStageKey) return;
    const prevKey = this.lastBgmStageKey;
    const prevParts = prevKey ? prevKey.split(':') : null;
    const prevScreen = prevParts ? prevParts[0] : null;
    const prevStage = prevParts ? Number(prevParts[1]) : null;
    this.lastBgmStageKey = key;

    if (s.screen !== 'arena') {
      audioManager.stopCue();
      void audioManager.playBgm('robot_heart');
      return;
    }

    // MatchStage: 0=NotStarted, 1=Preparation, 2=SelfCheck, 3=Countdown5s, 4=InProgress, 5=Settlement, 6=Paused
    if (stage === 6) {
      audioManager.pauseBgm();
      return;
    }

    if (stage === 1 || stage === 2) {
      if (prevStage === 6 && audioManager.getState().activeBgm === 'prep_3min') {
        audioManager.resumeBgm();
      } else {
        void audioManager.playBgm('prep_3min');
      }
      return;
    }

    if (stage === 3) {
      // Strictly NO BGM during 5-second countdown; only countdown_5s cue plays.
      audioManager.stopBgm(0);
      if (prevKey !== null && prevScreen === 'arena') {
        void audioManager.playCue('countdown_5s');
      }
      return;
    }

    if (stage === 4) {
      if (prevStage === 6 && audioManager.getState().activeBgm === 'match_loop') {
        audioManager.resumeBgm();
      } else if (prevStage === 3) {
        void audioManager.playBgmAfterActiveCue('countdown_5s', 'match_loop', { fadeMs: 0 });
      } else {
        void audioManager.playBgm('match_loop');
      }
      return;
    }

    if (stage === 5) {
      if (prevKey !== null && prevScreen === 'arena') {
        void audioManager.playCueThenBgm('match_end', 'robot_heart', { fadeMs: 250 });
      } else {
        void audioManager.playBgm('robot_heart');
      }
      return;
    }

    if (prevStage === 6 && audioManager.getState().activeBgm === 'robot_heart') {
      audioManager.resumeBgm();
    } else {
      void audioManager.playBgm('robot_heart');
    }
  }
}
