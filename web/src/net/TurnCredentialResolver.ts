import type { TurnConfig } from '@/contracts';
import { bytesToBase64, hmacSha1, utf8ToBytes } from '@/identity/cryptoPrimitives';

export const TURN_CONFIG_STORAGE_KEY = 'simmaster.turnConfig.v1';

/** Keep the default pool short so a stalled resolver cannot delay ICE completion. */
export const DEFAULT_STUN_URLS: readonly string[] = [
  'stun:stun.miwifi.com:3478',
  'stun:stun.hitv.com:3478',
  'stun:stun.chat.bilibili.com:3478',
  'stun:stun.cloudflare.com:3478',
];

export const DEFAULT_TURN_TTL_SECONDS = 3600;
export const DEFAULT_TURN_FETCH_TIMEOUT_MS = 3500;
export const DEFAULT_CF_TURN_ENDPOINT = '/api/turn-credentials';
export const DEFAULT_HOSTED_CF_TURN_ORIGIN = 'https://simmaster.pages.dev';

export const DEFAULT_TURN_CONFIG: TurnConfig = {
  mode: 'none',
  cfEndpointUrl: DEFAULT_CF_TURN_ENDPOINT,
  turnUrls: [],
  sharedSecret: '',
  ttlSeconds: DEFAULT_TURN_TTL_SECONDS,
  stunUrls: [...DEFAULT_STUN_URLS],
};

// Hosting the web client alone does not provision a TURN credential service.
export function isCfTurnEnabled(): boolean {
  return import.meta.env.VITE_ENABLE_CF_TURN === 'true';
}

export function defaultTurnMode(): TurnConfig['mode'] {
  return isCfTurnEnabled() ? 'cf-functions' : 'none';
}

/**
 * Resolves the hosted credential endpoint. Same-origin HTTP(S) pages (including PR previews)
 * keep relative paths so they hit their own Pages Function, while non-HTTP(S) documents
 * (e.g. packaged file:// desktop bundles) resolve against the hosted origin.
 */
export function resolveCfTurnEndpointUrl(cfEndpointUrl?: string): string {
  const raw = (cfEndpointUrl || DEFAULT_CF_TURN_ENDPOINT).trim() || DEFAULT_CF_TURN_ENDPOINT;
  if (/^https?:\/\//i.test(raw)) return raw;
  const protocol = globalThis.location?.protocol;
  if (typeof protocol === 'string' && !/^https?:$/i.test(protocol)) {
    const origin = (import.meta.env.VITE_CF_TURN_ORIGIN || DEFAULT_HOSTED_CF_TURN_ORIGIN)
      .trim()
      .replace(/\/+$/, '');
    try {
      return new URL(raw, `${origin}/`).toString();
    } catch {
      return `${origin}${DEFAULT_CF_TURN_ENDPOINT}`;
    }
  }
  return raw;
}

export function defaultTurnConfig(): TurnConfig {
  return {
    mode: defaultTurnMode(),
    cfEndpointUrl: resolveCfTurnEndpointUrl(DEFAULT_CF_TURN_ENDPOINT),
    turnUrls: [],
    sharedSecret: '',
    ttlSeconds: DEFAULT_TURN_TTL_SECONDS,
    stunUrls: [...DEFAULT_STUN_URLS],
  };
}

export function availableTurnMode(mode: TurnConfig['mode'] | undefined): TurnConfig['mode'] {
  if (mode === 'host-local-secret') return mode;
  return mode === 'cf-functions' && isCfTurnEnabled() ? mode : 'none';
}

export interface MintedTurnCredential {
  urls: string[];
  username: string;
  credential: string;
  expiresAtUnixSec: number;
  ttlSeconds: number;
}

export interface ResolvedIceConfig {
  iceServers: RTCIceServer[];
  mode: TurnConfig['mode'];
  turnActive: boolean;
  expiresAtUnixSec: number | null;
  error?: string;
}

export interface MintLocalTurnOptions {
  turnUrls: string[];
  sharedSecret: string;
  peerId: string;
  ttlSeconds?: number;
  nowMs?: number;
  subtle?: SubtleCrypto | null;
}

export interface ResolveIceOptions {
  peerId?: string;
  turnstileToken?: string;
  fetchImpl?: typeof fetch;
  nowMs?: number;
  subtle?: SubtleCrypto | null;
  forceRefresh?: boolean;
  timeoutMs?: number;
}

function normalizeStunUrls(urls: string[] | undefined): string[] {
  const list = (urls && urls.length > 0 ? urls : [...DEFAULT_STUN_URLS])
    .map((u) => u.trim())
    .filter((u) => u.startsWith('stun:') || u.startsWith('stuns:'));
  return list.length > 0 ? Array.from(new Set(list)) : [...DEFAULT_STUN_URLS];
}

function normalizeTurnUrls(urls: string[] | undefined): string[] {
  if (!urls || urls.length === 0) return [];
  return Array.from(
    new Set(
      urls
        .map((u) => u.trim())
        .filter((u) => u.startsWith('turn:') || u.startsWith('turns:'))
    )
  );
}

function sanitizePeerIdForTurn(peerId: string): string {
  const cleaned = peerId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  return cleaned.length > 0 ? cleaned : 'guest';
}

function clampTtlSeconds(ttlSeconds: number | undefined): number {
  if (typeof ttlSeconds !== 'number' || !Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    return DEFAULT_TURN_TTL_SECONDS;
  }
  return Math.max(60, Math.min(86400, Math.floor(ttlSeconds)));
}

/**
 * Mode 2 (`host-local-secret`):
 * Implements `draft-uberti-behave-turn-rest` (HMAC-SHA1 over `<expiry>:<peerId>`)
 * directly in the host browser via WebCrypto without any backend server.
 */
export async function mintLocalTurnCredentials(
  options: MintLocalTurnOptions
): Promise<MintedTurnCredential> {
  const urls = normalizeTurnUrls(options.turnUrls);
  if (urls.length === 0) {
    throw new Error('At least one turn: or turns: URL is required');
  }
  if (!options.sharedSecret || options.sharedSecret.trim().length === 0) {
    throw new Error('TURN sharedSecret is required');
  }

  const ttlSeconds = clampTtlSeconds(options.ttlSeconds);
  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const expiresAtUnixSec = nowSec + ttlSeconds;
  const safePeerId = sanitizePeerIdForTurn(options.peerId);
  const username = `${expiresAtUnixSec}:${safePeerId}`;

  const macBytes = await hmacSha1(
    utf8ToBytes(options.sharedSecret),
    utf8ToBytes(username),
    options.subtle
  );
  const credential = bytesToBase64(macBytes);

  return {
    urls,
    username,
    credential,
    expiresAtUnixSec,
    ttlSeconds,
  };
}

function buildStunIceServers(stunUrls: string[]): RTCIceServer[] {
  return stunUrls.map((url) => ({ urls: url }));
}

interface CfTurnResponse {
  iceServers?: RTCIceServer[];
  expiresAtUnixSec?: number;
  ttlSeconds?: number;
  error?: string;
}

/**
 * Resolves STUN + optional Dual-Mode TURN ICE servers according to `TurnConfig`.
 */
export async function resolveIceServers(
  config: TurnConfig,
  options: ResolveIceOptions = {}
): Promise<ResolvedIceConfig> {
  const stunUrls = normalizeStunUrls(config.stunUrls);
  const baseServers = buildStunIceServers(stunUrls);
  const peerId = options.peerId ?? 'guest';

  if (availableTurnMode(config.mode) === 'none') {
    return {
      iceServers: baseServers,
      mode: 'none',
      turnActive: false,
      expiresAtUnixSec: null,
    };
  }

  if (config.mode === 'host-local-secret') {
    try {
      const minted = await mintLocalTurnCredentials({
        turnUrls: config.turnUrls,
        sharedSecret: config.sharedSecret,
        peerId,
        ttlSeconds: config.ttlSeconds,
        nowMs: options.nowMs,
        subtle: options.subtle,
      });
      return {
        iceServers: [
          ...baseServers,
          {
            urls: minted.urls,
            username: minted.username,
            credential: minted.credential,
          },
        ],
        mode: 'host-local-secret',
        turnActive: true,
        expiresAtUnixSec: minted.expiresAtUnixSec,
      };
    } catch (err) {
      return {
        iceServers: baseServers,
        mode: 'host-local-secret',
        turnActive: false,
        expiresAtUnixSec: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Mode 1: Cloudflare Pages Function (`POST /api/turn-credentials`)
  const endpoint = resolveCfTurnEndpointUrl(config.cfEndpointUrl);
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return {
      iceServers: baseServers,
      mode: 'cf-functions',
      turnActive: false,
      expiresAtUnixSec: null,
      error: 'Fetch API unavailable',
    };
  }

  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TURN_FETCH_TIMEOUT_MS;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timedOut = false;
  const timeoutId =
    controller !== null
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;

  try {
    const doFetch = async (): Promise<ResolvedIceConfig> => {
      const res = await fetchFn(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          playerId: sanitizePeerIdForTurn(peerId),
          ...(options.turnstileToken ? { turnstileToken: options.turnstileToken } : {}),
        }),
        ...(controller ? { signal: controller.signal } : {}),
      });

      const data = (await res.json().catch(() => ({}))) as CfTurnResponse;
      if (!res.ok) {
        return {
          iceServers: baseServers,
          mode: 'cf-functions',
          turnActive: false,
          expiresAtUnixSec: null,
          error: data.error || `HTTP_${res.status}`,
        };
      }

      const remoteServers = Array.isArray(data.iceServers) ? data.iceServers.flatMap((server) => {
        if (typeof server?.username !== 'string' || typeof server.credential !== 'string' ||
          !server.username || !server.credential) return [];
        const urls = [server.urls].flat().filter((url) => typeof url === 'string' && /^turns?:\S+$/i.test(url));
        return urls.length ? [{ urls, username: server.username, credential: server.credential }] : [];
      }) : [];
      const hasTurn = remoteServers.length > 0;
      const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
      const expiresAtUnixSec =
        typeof data.expiresAtUnixSec === 'number'
          ? data.expiresAtUnixSec
          : typeof data.ttlSeconds === 'number'
            ? nowSec + data.ttlSeconds
            : nowSec + DEFAULT_TURN_TTL_SECONDS;

      return {
        iceServers: [...baseServers, ...remoteServers],
        mode: 'cf-functions',
        turnActive: hasTurn,
        expiresAtUnixSec: hasTurn ? expiresAtUnixSec : null,
        error: hasTurn ? undefined : 'EMPTY_ICE_SERVERS',
      };
    };

    const fetchPromise = doFetch();
    if (!controller) {
      return await fetchPromise;
    }

    // Prevent unhandled rejections if fetch rejects after timeout race settles.
    void fetchPromise.catch(() => {});
    const abortPromise = new Promise<never>((_resolve, reject) => {
      if (controller.signal.aborted) {
        reject(new Error('TURN_FETCH_TIMEOUT'));
        return;
      }
      controller.signal.addEventListener(
        'abort',
        () => reject(new Error('TURN_FETCH_TIMEOUT')),
        { once: true },
      );
    });
    return await Promise.race([fetchPromise, abortPromise]);
  } catch (err) {
    return {
      iceServers: baseServers,
      mode: 'cf-functions',
      turnActive: false,
      expiresAtUnixSec: null,
      error: timedOut ? 'TURN_FETCH_TIMEOUT' : err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
  }
}

export function loadTurnConfig(): TurnConfig {
  try {
    const raw = globalThis.localStorage?.getItem(TURN_CONFIG_STORAGE_KEY);
    if (!raw) return defaultTurnConfig();
    const parsed = JSON.parse(raw) as Partial<TurnConfig>;
    const config: TurnConfig = {
      mode: parsed.mode === undefined ? defaultTurnMode() : availableTurnMode(parsed.mode),
      cfEndpointUrl:
        typeof parsed.cfEndpointUrl === 'string' && parsed.cfEndpointUrl.trim().length > 0
          ? parsed.cfEndpointUrl.trim()
          : resolveCfTurnEndpointUrl(DEFAULT_CF_TURN_ENDPOINT),
      turnUrls: Array.isArray(parsed.turnUrls)
        ? parsed.turnUrls.filter((u): u is string => typeof u === 'string')
        : [],
      sharedSecret: typeof parsed.sharedSecret === 'string' ? parsed.sharedSecret : '',
      ttlSeconds: clampTtlSeconds(parsed.ttlSeconds),
      stunUrls: normalizeStunUrls(
        Array.isArray(parsed.stunUrls)
          ? parsed.stunUrls.filter((u): u is string => typeof u === 'string')
          : undefined
      ),
    };
    // Bootstrap can load this before the store's persistence commands are registered.
    if (parsed.mode === 'cf-functions' && config.mode === 'none') return saveTurnConfig(config);
    return config;
  } catch {
    return defaultTurnConfig();
  }
}

export function saveTurnConfig(config: TurnConfig): TurnConfig {
  const sanitized: TurnConfig = {
    mode: availableTurnMode(config.mode),
    cfEndpointUrl: config.cfEndpointUrl.trim() || resolveCfTurnEndpointUrl(DEFAULT_CF_TURN_ENDPOINT),
    turnUrls: normalizeTurnUrls(config.turnUrls),
    sharedSecret: config.sharedSecret,
    ttlSeconds: clampTtlSeconds(config.ttlSeconds),
    stunUrls: normalizeStunUrls(config.stunUrls),
  };
  try {
    globalThis.localStorage?.setItem(TURN_CONFIG_STORAGE_KEY, JSON.stringify(sanitized));
  } catch {
    // Ignore storage quota errors in restricted contexts.
  }
  return sanitized;
}

export class TurnCredentialResolver {
  private config: TurnConfig;
  private cached: { key: string; resolved: ResolvedIceConfig } | null = null;
  private readonly refreshLeadSeconds: number;

  constructor(initialConfig?: TurnConfig, refreshLeadSeconds = 60) {
    this.config = initialConfig ? { ...initialConfig, mode: availableTurnMode(initialConfig.mode) } : loadTurnConfig();
    this.refreshLeadSeconds = refreshLeadSeconds;
  }

  getConfig(): TurnConfig {
    return {
      ...this.config,
      turnUrls: [...this.config.turnUrls],
      stunUrls: [...this.config.stunUrls],
    };
  }

  setConfig(next: TurnConfig, persist = true): TurnConfig {
    this.config = persist ? saveTurnConfig(next) : { ...next, mode: availableTurnMode(next.mode) };
    this.cached = null;
    return this.getConfig();
  }

  clearCache(): void {
    this.cached = null;
  }

  async resolve(options: ResolveIceOptions = {}): Promise<ResolvedIceConfig> {
    const peerId = options.peerId ?? 'guest';
    const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
    const cacheKey = `${this.config.mode}|${peerId}|${resolveCfTurnEndpointUrl(this.config.cfEndpointUrl)}|${this.config.turnUrls.join(',')}`;

    if (
      !options.forceRefresh &&
      this.cached &&
      this.cached.key === cacheKey &&
      (this.cached.resolved.expiresAtUnixSec === null ||
        this.cached.resolved.expiresAtUnixSec - this.refreshLeadSeconds > nowSec)
    ) {
      return this.cached.resolved;
    }

    const config = this.config;
    const resolved = await resolveIceServers(config, options);
    if (config === this.config && (resolved.turnActive || resolved.mode === 'none')) {
      this.cached = { key: cacheKey, resolved };
    }
    return resolved;
  }
}

export const turnCredentialResolver = new TurnCredentialResolver();
