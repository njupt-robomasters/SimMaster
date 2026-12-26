import type { ArenaId, TeamSide, VenueId } from '@/contracts';
import type { AppScreen } from '@/contracts/SessionPersistenceTypes';

export const DEFAULT_DESKTOP_RELEASES_URL =
  'https://github.com/njupt-robomasters/SimMaster/releases/latest';
export const DESKTOP_HANDOFF_SCHEME = 'simmaster://handoff';
export const DESKTOP_HANDOFF_URL_MAX_LENGTH = 2048;
export const DESKTOP_HANDOFF_MAX_AGE_MS = 10 * 60 * 1000;

export type DesktopHandoffTargetFeature = 'arena' | 'mcu' | 'sensors' | 'simrender';

export interface DesktopHandoffPayload {
  handoffId: string;
  arenaId: ArenaId;
  venueId: VenueId;
  screen: AppScreen;
  selectedTeam: TeamSide;
  selectedRobotId: number;
  selectedProfileId: string;
  roomCode?: string;
  roomPassword?: string;
  displayName?: string;
  targetFeature: DesktopHandoffTargetFeature;
  createdAtMs: number;
}

export type VersionComparisonResult = 'match' | 'local-outdated' | 'remote-outdated';

export type DesktopHandoffStatus =
  | 'idle'
  | 'requesting'
  | 'parked-in-desktop'
  | 'not-installed-fallback';

export interface DesktopHandoffState {
  status: DesktopHandoffStatus;
  payload: DesktopHandoffPayload | null;
  handoffUrl: string | null;
  startedAtMs: number | null;
  parkedAtMs: number | null;
  reason: string | null;
}

export type DesktopHandoffEvent =
  | { type: 'request'; payload: DesktopHandoffPayload; nowMs?: number }
  | { type: 'parked'; nowMs?: number }
  | { type: 'not-installed'; reason?: string }
  | { type: 'reset' };

const VALID_ARENAS = new Set<string>(['lab_flat', 'rmul2027_1v1', 'rmul2027_3v3', 'rmuc2027_7v7']);
const VALID_VENUES = new Set<string>(['default_studio', 'none']);
const VALID_SCREENS = new Set<string>(['menu', 'solo-setup', 'solo', 'lobby', 'room', 'arena']);
const VALID_TEAMS = new Set<string>(['red', 'blue', 'spectator']);
const VALID_FEATURES = new Set<string>(['arena', 'mcu', 'sensors', 'simrender']);

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_PROFILE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_ROOM_CODE_RE = /^[A-Za-z0-9_-]{1,32}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Generates a short collision-resistant handoff identifier.
 */
export function createDesktopHandoffId(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  }
  const timePart = Date.now().toString(36);
  const randPart = Math.random().toString(36).slice(2, 10);
  return `${timePart}${randPart}`.slice(0, 16);
}

function normalizeScreen(raw: string): AppScreen | null {
  if (!VALID_SCREENS.has(raw)) return null;
  return raw === 'solo' ? 'solo-setup' : (raw as AppScreen);
}

function validateHandoffPayload(payload: DesktopHandoffPayload): DesktopHandoffPayload {
  if (!payload || typeof payload !== 'object') {
    throw new Error('DesktopHandoffPayload must be an object');
  }
  const handoffId = typeof payload.handoffId === 'string' ? payload.handoffId.trim() : '';
  if (!SAFE_ID_RE.test(handoffId)) {
    throw new Error('Invalid handoffId');
  }
  if (typeof payload.arenaId !== 'string' || !VALID_ARENAS.has(payload.arenaId)) {
    throw new Error(`Invalid arenaId: ${String(payload.arenaId)}`);
  }
  if (typeof payload.venueId !== 'string' || !VALID_VENUES.has(payload.venueId)) {
    throw new Error(`Invalid venueId: ${String(payload.venueId)}`);
  }
  const screen = typeof payload.screen === 'string' ? normalizeScreen(payload.screen) : null;
  if (!screen) {
    throw new Error(`Invalid screen: ${String(payload.screen)}`);
  }
  if (typeof payload.selectedTeam !== 'string' || !VALID_TEAMS.has(payload.selectedTeam)) {
    throw new Error(`Invalid selectedTeam: ${String(payload.selectedTeam)}`);
  }
  if (
    typeof payload.selectedRobotId !== 'number' ||
    !Number.isInteger(payload.selectedRobotId) ||
    payload.selectedRobotId < 0 ||
    payload.selectedRobotId > 999
  ) {
    throw new Error(`Invalid selectedRobotId: ${String(payload.selectedRobotId)}`);
  }
  const selectedProfileId =
    typeof payload.selectedProfileId === 'string' ? payload.selectedProfileId.trim() : '';
  if (!SAFE_PROFILE_RE.test(selectedProfileId)) {
    throw new Error(`Invalid selectedProfileId: ${String(payload.selectedProfileId)}`);
  }
  if (typeof payload.targetFeature !== 'string' || !VALID_FEATURES.has(payload.targetFeature)) {
    throw new Error(`Invalid targetFeature: ${String(payload.targetFeature)}`);
  }
  if (
    typeof payload.createdAtMs !== 'number' ||
    !Number.isFinite(payload.createdAtMs) ||
    payload.createdAtMs <= 0
  ) {
    throw new Error('Invalid createdAtMs');
  }

  const cleaned: DesktopHandoffPayload = {
    handoffId,
    arenaId: payload.arenaId,
    venueId: payload.venueId,
    screen,
    selectedTeam: payload.selectedTeam,
    selectedRobotId: payload.selectedRobotId,
    selectedProfileId,
    targetFeature: payload.targetFeature,
    createdAtMs: Math.trunc(payload.createdAtMs),
  };

  if (typeof payload.roomCode === 'string' && payload.roomCode.trim().length > 0) {
    const code = payload.roomCode.trim();
    if (!SAFE_ROOM_CODE_RE.test(code)) {
      throw new Error('Invalid roomCode');
    }
    cleaned.roomCode = code;
  }

  if (typeof payload.roomPassword === 'string' && payload.roomPassword.length > 0) {
    if (payload.roomPassword.length > 64 || CONTROL_CHAR_RE.test(payload.roomPassword)) {
      throw new Error('Invalid roomPassword');
    }
    cleaned.roomPassword = payload.roomPassword;
  }

  if (typeof payload.displayName === 'string' && payload.displayName.trim().length > 0) {
    const name = payload.displayName.trim();
    if (name.length > 64 || CONTROL_CHAR_RE.test(name)) {
      throw new Error('Invalid displayName');
    }
    cleaned.displayName = name;
  }

  return cleaned;
}

/**
 * Serializes a validated `DesktopHandoffPayload` into a compact `simmaster://handoff?...` URI.
 * Throws if validation fails or the resulting URL exceeds `DESKTOP_HANDOFF_URL_MAX_LENGTH`.
 */
export function buildDesktopHandoffUrl(payload: DesktopHandoffPayload): string {
  const clean = validateHandoffPayload(payload);
  const params = new URLSearchParams();
  params.set('v', '1');
  params.set('id', clean.handoffId);
  params.set('a', clean.arenaId);
  params.set('vn', clean.venueId);
  params.set('sc', clean.screen);
  params.set('tm', clean.selectedTeam);
  params.set('rid', String(clean.selectedRobotId));
  params.set('prof', clean.selectedProfileId);
  params.set('feat', clean.targetFeature);
  params.set('ts', String(clean.createdAtMs));

  if (clean.roomCode) params.set('rc', clean.roomCode);
  if (clean.roomPassword) params.set('rp', clean.roomPassword);
  if (clean.displayName) params.set('dn', clean.displayName);

  const url = `${DESKTOP_HANDOFF_SCHEME}?${params.toString()}`;
  if (url.length > DESKTOP_HANDOFF_URL_MAX_LENGTH) {
    throw new Error(
      `Desktop handoff URL exceeds maximum length (${url.length} > ${DESKTOP_HANDOFF_URL_MAX_LENGTH})`,
    );
  }
  return url;
}

/**
 * Strictly parses and validates a `simmaster://handoff?...` URL back into a `DesktopHandoffPayload`.
 * Returns `null` for any invalid scheme, malformed parameters, unsafe values, or oversized URLs.
 */
export function parseDesktopHandoffUrl(rawUrl: string | null | undefined): DesktopHandoffPayload | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > DESKTOP_HANDOFF_URL_MAX_LENGTH ||
    CONTROL_CHAR_RE.test(trimmed)
  ) {
    return null;
  }
  if (!trimmed.toLowerCase().startsWith('simmaster://')) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'simmaster:') return null;
  const action = (parsed.hostname || parsed.pathname.replace(/^\/+/, '')).toLowerCase();
  if (action !== 'handoff') return null;

  const sp = parsed.searchParams;
  const pick = (shortKey: string, longKey: string): string | null => {
    const v = sp.get(shortKey) ?? sp.get(longKey);
    return v !== null ? v : null;
  };

  const handoffId = pick('id', 'handoffId')?.trim() ?? '';
  const arenaId = pick('a', 'arenaId')?.trim() ?? '';
  const venueId = pick('vn', 'venueId')?.trim() ?? '';
  const screenRaw = pick('sc', 'screen')?.trim() ?? '';
  const selectedTeam = pick('tm', 'selectedTeam')?.trim() ?? '';
  const robotIdRaw = pick('rid', 'selectedRobotId')?.trim() ?? '';
  const selectedProfileId = pick('prof', 'selectedProfileId')?.trim() ?? '';
  const targetFeature = pick('feat', 'targetFeature')?.trim() ?? '';
  const createdAtRaw = pick('ts', 'createdAtMs')?.trim() ?? '';

  if (!/^\d+$/.test(robotIdRaw) || !/^\d+$/.test(createdAtRaw)) {
    return null;
  }
  const selectedRobotId = Number(robotIdRaw);
  const createdAtMs = Number(createdAtRaw);

  const roomCode = pick('rc', 'roomCode') ?? undefined;
  const roomPassword = pick('rp', 'roomPassword') ?? undefined;
  const displayName = pick('dn', 'displayName') ?? undefined;

  try {
    return validateHandoffPayload({
      handoffId,
      arenaId: arenaId as ArenaId,
      venueId: venueId as VenueId,
      screen: screenRaw as AppScreen,
      selectedTeam: selectedTeam as TeamSide,
      selectedRobotId,
      selectedProfileId,
      roomCode,
      roomPassword,
      displayName,
      targetFeature: targetFeature as DesktopHandoffTargetFeature,
      createdAtMs,
    });
  } catch {
    return null;
  }
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  extra: number;
  prerelease: Array<number | string>;
}

function parseSemverString(raw: string): ParsedSemver | null {
  let s = raw.trim();
  if (!s) return null;
  if (s[0] === 'v' || s[0] === 'V') {
    s = s.slice(1);
  }
  const plusIdx = s.indexOf('+');
  if (plusIdx !== -1) {
    s = s.slice(0, plusIdx);
  }
  let prerelease: Array<number | string> = [];
  const dashIdx = s.indexOf('-');
  if (dashIdx !== -1) {
    const preRaw = s.slice(dashIdx + 1).trim();
    s = s.slice(0, dashIdx);
    if (preRaw.length > 0) {
      prerelease = preRaw.split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p));
    }
  }
  const parts = s.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    nums.push(Number(part));
  }
  while (nums.length < 3) {
    nums.push(0);
  }
  return {
    major: nums[0],
    minor: nums[1],
    patch: nums[2],
    extra: nums[3] ?? 0,
    prerelease,
  };
}

function formatNormalizedVersionTag(raw: string): string {
  const cleaned = String(raw || '').trim().replace(/^v/i, '');
  return cleaned ? `v${cleaned}` : 'v0.0.0';
}

/**
 * Compares two SemVer / protocol version strings cleanly (ignoring `+build` metadata,
 * handling `v` prefix and `-prerelease` precedence).
 */
export function compareProtocolOrAppVersion(
  localVersion: string,
  remoteVersion: string,
): VersionComparisonResult {
  const a = parseSemverString(String(localVersion ?? ''));
  const b = parseSemverString(String(remoteVersion ?? ''));

  if (!a || !b) {
    const sa = String(localVersion ?? '').trim().replace(/^v/i, '');
    const sb = String(remoteVersion ?? '').trim().replace(/^v/i, '');
    if (sa === sb) return 'match';
    return sa < sb ? 'local-outdated' : 'remote-outdated';
  }

  const coreDiff =
    a.major - b.major ||
    a.minor - b.minor ||
    a.patch - b.patch ||
    a.extra - b.extra;
  if (coreDiff !== 0) {
    return coreDiff < 0 ? 'local-outdated' : 'remote-outdated';
  }

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 'match';
  if (aPre.length > 0 && bPre.length === 0) return 'local-outdated';
  if (aPre.length === 0 && bPre.length > 0) return 'remote-outdated';

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return 'local-outdated';
    if (i >= bPre.length) return 'remote-outdated';
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aNum = typeof ai === 'number';
    const bNum = typeof bi === 'number';
    if (aNum && bNum) return (ai as number) < (bi as number) ? 'local-outdated' : 'remote-outdated';
    if (aNum && !bNum) return 'local-outdated';
    if (!aNum && bNum) return 'remote-outdated';
    return String(ai) < String(bi) ? 'local-outdated' : 'remote-outdated';
  }
  return 'match';
}

/**
 * Formats an objective Chinese version mismatch message for client/engine or multiplayer comparisons.
 */
export function formatVersionMismatchMessageZh(
  localVersion: string,
  remoteVersion: string,
  labels?: { localLabel?: string; remoteLabel?: string },
): string {
  const localTag = formatNormalizedVersionTag(localVersion);
  const remoteTag = formatNormalizedVersionTag(remoteVersion);
  const localLabel = labels?.localLabel ?? '当前客户端';
  const remoteLabel = labels?.remoteLabel ?? '目标端';
  const cmp = compareProtocolOrAppVersion(localVersion, remoteVersion);

  if (cmp === 'match') {
    return `${localLabel}与${remoteLabel}版本一致（${localTag}）。`;
  }
  if (cmp === 'local-outdated') {
    return `${localLabel}版本（${localTag}）低于${remoteLabel}版本（${remoteTag}），请更新至 ${remoteTag} 后再继续。`;
  }
  return `${localLabel}版本（${localTag}）高于${remoteLabel}版本（${remoteTag}），请将${remoteLabel}更新至 ${localTag}。`;
}

/**
 * Formats an objective Chinese notice when the detected local Desktop client is older than
 * the latest available version or active Web version.
 */
export function formatDesktopOutdatedNoticeZh(
  desktopVersion: string,
  latestVersion: string,
): string {
  const desktopTag = formatNormalizedVersionTag(desktopVersion);
  const latestTag = formatNormalizedVersionTag(latestVersion);
  const cmp = compareProtocolOrAppVersion(desktopVersion, latestVersion);
  if (cmp === 'local-outdated') {
    return `检测到本地桌面端版本为 ${desktopTag}，最新版本为 ${latestTag}，建议更新桌面端以保持完整兼容。`;
  }
  return `本地桌面端当前版本为 ${desktopTag}，已处于最新状态。`;
}

/**
 * Human-readable Chinese label helpers for session handoff summaries.
 */
export function formatHandoffFeatureLabelZh(feature: DesktopHandoffTargetFeature): string {
  switch (feature) {
    case 'mcu':
      return '硬件电控仿真';
    case 'sensors':
      return '本地传感器接入';
    case 'simrender':
      return 'SimRender 原生渲染';
    case 'arena':
    default:
      return '仿真赛场会话';
  }
}

export function formatHandoffArenaLabelZh(arenaId: ArenaId): string {
  switch (arenaId) {
    case 'lab_flat':
      return '平地实验室';
    case 'rmul2027_1v1':
      return 'RMUL 2027 1V1';
    case 'rmul2027_3v3':
      return 'RMUL 2027 3V3';
    case 'rmuc2027_7v7':
      return 'RMUC 2027 7V7';
    default:
      return arenaId;
  }
}

export function formatHandoffTeamLabelZh(team: TeamSide, robotId?: number): string {
  if (team === 'spectator') return '观战席';
  const side = team === 'red' ? '红方' : '蓝方';
  return typeof robotId === 'number' && robotId > 0 ? `${side} · #${robotId}` : side;
}

export function createInitialDesktopHandoffState(): DesktopHandoffState {
  return {
    status: 'idle',
    payload: null,
    handoffUrl: null,
    startedAtMs: null,
    parkedAtMs: null,
    reason: null,
  };
}

export function beginDesktopHandoff(
  _state: DesktopHandoffState,
  payload: DesktopHandoffPayload,
  nowMs: number = Date.now(),
): DesktopHandoffState {
  const cleanPayload = validateHandoffPayload(payload);
  const handoffUrl = buildDesktopHandoffUrl(cleanPayload);
  return {
    status: 'requesting',
    payload: cleanPayload,
    handoffUrl,
    startedAtMs: nowMs,
    parkedAtMs: null,
    reason: null,
  };
}

export function markDesktopHandoffParked(
  state: DesktopHandoffState,
  nowMs: number = Date.now(),
): DesktopHandoffState {
  if (state.status !== 'requesting' || !state.payload) {
    return state;
  }
  return {
    ...state,
    status: 'parked-in-desktop',
    parkedAtMs: nowMs,
    reason: null,
  };
}

export function markDesktopHandoffNotInstalled(
  state: DesktopHandoffState,
  reason: string = 'desktop-not-detected',
): DesktopHandoffState {
  if (state.status !== 'requesting') {
    return state;
  }
  return {
    ...state,
    status: 'not-installed-fallback',
    parkedAtMs: null,
    reason,
  };
}

export function cancelOrResumeWebHandoff(_state: DesktopHandoffState): DesktopHandoffState {
  return createInitialDesktopHandoffState();
}

export function transitionDesktopHandoffState(
  state: DesktopHandoffState,
  event: DesktopHandoffEvent,
): DesktopHandoffState {
  switch (event.type) {
    case 'request':
      return beginDesktopHandoff(state, event.payload, event.nowMs);
    case 'parked':
      return markDesktopHandoffParked(state, event.nowMs);
    case 'not-installed':
      return markDesktopHandoffNotInstalled(state, event.reason);
    case 'reset':
      return cancelOrResumeWebHandoff(state);
    default:
      return state;
  }
}
