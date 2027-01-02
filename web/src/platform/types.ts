export interface WebGlPlatformAdapter {
  readonly id: string;
  readonly matches: (rendererName: string | null) => boolean;
  readonly supportsTimerQueries: boolean;
}

export interface WebGlPlatformProfile {
  readonly platformId: string;
  readonly rendererName: string | null;
  readonly supportsTimerQueries: boolean;
}
