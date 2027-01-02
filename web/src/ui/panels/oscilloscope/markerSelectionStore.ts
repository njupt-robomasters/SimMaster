import { useMemo, useSyncExternalStore } from 'react';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { createLanguageTranslator, useI18n, type I18nContextValue } from '@/i18n';
import { useAppStore } from '@/store';
import type { RobotManifestRegistry } from '@/sim/RobotManifestRegistry';
import type { RobotManifest } from '@/sim/types';
import { buildManifestMarkers } from './manifestMarkers';
import type { RobotMarkerItem } from './oscilloscopeTypes';

export {
  mulQuat,
  normalizeQuat,
  quatFromAxisAngle,
  quatFromRpyDeg,
  resolveMarkerWorldPose,
  rotateVec3ByQuat,
  rpyDegFromQuat,
  toVec3,
} from './markerPose';
export type { LiveRobotPoseContext, Quat, ResolvedWorldPose, Vec3 } from './markerPose';

/**
 * Sentinel ID stored inside `selectedMarkerIds` for the dedicated robot center origin triad (`base_link`).
 * Storing it in `selectedMarkerIds` guarantees `ArenaViewport`'s `selected3dMarkers.size > 0` gate
 * automatically activates `Robot3dMarkerOverlay` even when ONLY `机器人原点` is enabled.
 */
export const ROBOT_ORIGIN_MARKER_ID = '__robot_origin__';

const STORAGE_KEY = 'simmaster.oscilloscope.3dMarkers.v1';

function readPersistedSelection(): ReadonlySet<string> {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return new Set<string>();
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return new Set<string>();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set<string>();
    return new Set(parsed.filter((v): v is string => typeof v === 'string' && v.length > 0));
  } catch {
    return new Set<string>();
  }
}

function persistSelection(ids: ReadonlySet<string>): void {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    if (ids.size === 0) {
      window.sessionStorage.removeItem(STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(Array.from(ids)));
    }
  } catch {
    // Ignore restricted storage environments.
  }
}

let selectedMarkerIds: ReadonlySet<string> = readPersistedSelection();
const listeners = new Set<() => void>();

function notify(): void {
  persistSelection(selectedMarkerIds);
  for (const listener of listeners) {
    listener();
  }
}

export function getSelectedMarkerIds(): ReadonlySet<string> {
  return selectedMarkerIds;
}

export function getShowRobotOrigin(): boolean {
  return selectedMarkerIds.has(ROBOT_ORIGIN_MARKER_ID);
}

export function toggleRobotOrigin(): void {
  toggleMarker(ROBOT_ORIGIN_MARKER_ID);
}

export function toggleMarker(id: string): void {
  const next = new Set(selectedMarkerIds);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selectedMarkerIds = next;
  notify();
}

export function setMarkerSelected(id: string, selected: boolean): void {
  const has = selectedMarkerIds.has(id);
  if (has === selected) return;
  const next = new Set(selectedMarkerIds);
  if (selected) next.add(id);
  else next.delete(id);
  selectedMarkerIds = next;
  notify();
}

export function selectMarkers(ids: Iterable<string>): void {
  selectedMarkerIds = new Set(ids);
  notify();
}

export function clearMarkers(): void {
  if (selectedMarkerIds.size === 0) return;
  selectedMarkerIds = new Set<string>();
  notify();
}

export function subscribeSelectedMarkers(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Reactive React hook subscribing to checked 3D position marker IDs (including robot origin). */
export function useSelected3dMarkers(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribeSelectedMarkers,
    getSelectedMarkerIds,
    getSelectedMarkerIds,
  );
}

/** Reactive React hook subscribing to the dedicated `机器人原点 (base_link)` toggle state. */
export function useShowRobotOrigin(): boolean {
  return useSyncExternalStore(
    subscribeSelectedMarkers,
    getShowRobotOrigin,
    getShowRobotOrigin,
  );
}

/** Creates the dedicated robot center origin marker descriptor (`base_link`). */
export function createRobotOriginMarker(
  t: I18nContextValue['t'] = createLanguageTranslator(),
): RobotMarkerItem {
  return {
    id: ROBOT_ORIGIN_MARKER_ID,
    category: 'electronics',
    shape: 'origin',
    label: t('web.markers.robotOrigin'),
    link: 'base_link',
    mountLink: 'base_link',
    mountFrame: 'base',
    localXyz: [0, 0, 0],
    localRpyDeg: [0, 0, 0],
    color: '#00D4FF',
  };
}

export function resolveManifestMarkers(
  profileId: string,
  registry?: RobotManifestRegistry,
  t: I18nContextValue['t'] = createLanguageTranslator(),
): RobotMarkerItem[] {
  return buildManifestMarkers(getManifestSync(profileId, registry), t);
}

export function getManifestSync(
  profileId: string,
  registry?: RobotManifestRegistry,
): RobotManifest {
  return registry ? registry.getSync(profileId) : simMasterRuntime.session.getRobotManifest(profileId);
}

/** A same-ID ZIP replacement publishes a new catalog entry after installing the new manifest. */
export function useManifestMarkers(profileId: string) {
  const { t } = useI18n();
  const revision = useAppStore(state => state.robotCatalog.find(entry => entry.profileId === profileId));
  return useMemo(() => resolveManifestMarkers(profileId, undefined, t), [profileId, revision, t]);
}
