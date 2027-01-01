const bgmTracks = ['prep_3min', 'match_loop', 'robot_heart'] as const;
const cueTracks = ['countdown_5s', 'match_end'] as const;
const gameplayTracks = [
  'fire_17mm', 'fire_42mm', 'hit_17mm', 'hit_42mm',
  'rune_activate', 'base_alarm', 'base_destroyed', 'base_unfold',
  'level_up', 'robot_death', 'firstblood', 'doublekill', 'triplekill',
  'quadrakill', 'pentakill', 'ace', 'enemy_killed', 'ally_killed', 'self_killed',
  'dart_hit', 'missile',
] as const;

export type BgmTrackId = (typeof bgmTracks)[number];
export type CueTrackId = (typeof cueTracks)[number];
export type SfxTrackId = (typeof gameplayTracks)[number];
export type AudioTrackId = BgmTrackId | CueTrackId | SfxTrackId;

export interface AudioTrackDescriptor {
  id: AudioTrackId;
  path: string;
  channel: 'bgm' | 'sfx';
  defaultLoop: boolean;
}

function tracks<T extends AudioTrackId>(
  ids: readonly T[],
  folder: 'bgm' | 'sfx',
  channel: AudioTrackDescriptor['channel'],
): Record<T, AudioTrackDescriptor> {
  return Object.fromEntries<AudioTrackDescriptor>(ids.map(id => [id, {
    id,
    path: `audio/${folder}/${id}.mp3`,
    channel,
    defaultLoop: channel === 'bgm',
  }] as const)) as Record<T, AudioTrackDescriptor>;
}

export const AUDIO_TRACKS: Record<AudioTrackId, AudioTrackDescriptor> = {
  ...tracks(bgmTracks, 'bgm', 'bgm'),
  // Countdown and settlement live beside the music, but play once through the effects gain.
  ...tracks(cueTracks, 'bgm', 'sfx'),
  ...tracks(gameplayTracks, 'sfx', 'sfx'),
};
