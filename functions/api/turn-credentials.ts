/**
 * Cloudflare Pages Function — Mode 1 TURN Temporary Credential Issuer
 *
 * Supported backends (configure in Cloudflare Pages dashboard -> Environment variables):
 *   1. Cloudflare Realtime TURN (preferred when set):
 *        CF_TURN_KEY_ID       - Realtime TURN Key ID
 *        CF_TURN_API_TOKEN    - Realtime TURN API Token / Secret
 *   2. Self-hosted coturn (`draft-uberti-behave-turn-rest`, HMAC-SHA1):
 *        TURN_SHARED_SECRET   - coturn static-auth-secret
 *        TURN_URLS            - comma-separated turn:/turns: URLs
 *   Optional abuse protection (requires matching client Turnstile token):
 *        TURNSTILE_SECRET_KEY - Cloudflare Turnstile secret
 *
 * Note: Cloudflare Pages `_headers` does NOT apply to Pages Functions responses, so every
 * dynamic response explicitly sets `Cache-Control: no-store`.
 */

interface Env {
  CF_TURN_KEY_ID?: string;
  CF_TURN_API_TOKEN?: string;
  TURN_SHARED_SECRET?: string;
  TURN_URLS?: string;
  TURNSTILE_SECRET_KEY?: string;
}

interface TurnIceServer {
  urls: string[];
  username: string;
  credential: string;
}

const DEFAULT_TTL_SECONDS = 3600;
const CF_REALTIME_API_ORIGIN = 'https://rtc.live.cloudflare.com';
const UPSTREAM_TIMEOUT_MS = 4000;

const BASE_CORS_HEADERS: Readonly<Record<string, string>> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'no-store',
};

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...BASE_CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

function normalizeTurnIceServers(raw: unknown): TurnIceServer[] {
  const entries = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  const servers: TurnIceServer[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const candidate = entry as { urls?: unknown; username?: unknown; credential?: unknown };
    if (
      typeof candidate.username !== 'string' ||
      !candidate.username ||
      typeof candidate.credential !== 'string' ||
      !candidate.credential
    ) {
      continue;
    }
    const rawUrls = Array.isArray(candidate.urls)
      ? candidate.urls
      : typeof candidate.urls === 'string'
        ? [candidate.urls]
        : [];
    const urls = Array.from(
      new Set(
        rawUrls
          .filter((u): u is string => typeof u === 'string')
          .map((u) => u.trim())
          .filter((u) => /^turns?:\S+$/i.test(u)),
      ),
    );
    if (urls.length > 0) {
      servers.push({ urls, username: candidate.username, credential: candidate.credential });
    }
  }
  return servers;
}

async function fetchCloudflareRealtimeTurn(
  keyId: string,
  apiToken: string,
  ttlSeconds: number,
  customIdentifier: string,
): Promise<TurnIceServer[] | null> {
  const endpoint = `${CF_REALTIME_API_ORIGIN}/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ttl: ttlSeconds, customIdentifier }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as { iceServers?: unknown };
    const servers = normalizeTurnIceServers(payload?.iceServers);
    return servers.length > 0 ? servers : null;
  } catch {
    return null;
  }
}

async function mintCoturnCredentials(
  urls: string[],
  sharedSecret: string,
  expiry: number,
  safeId: string,
): Promise<TurnIceServer[]> {
  const username = `${expiry}:${safeId}`;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(sharedSecret),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(username));
  const bytes = new Uint8Array(sigBuf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return [{ urls, username, credential: btoa(binary) }];
}

export async function onRequestPost(context: { request: Request; env: Env }): Promise<Response> {
  const { request, env } = context;

  try {
    const cfTurnKeyId = (env.CF_TURN_KEY_ID ?? '').trim();
    const cfTurnApiToken = (env.CF_TURN_API_TOKEN ?? '').trim();
    const hasCfRealtime = Boolean(cfTurnKeyId && cfTurnApiToken);

    const coturnSecret = (env.TURN_SHARED_SECRET ?? '').trim();
    const coturnUrls = (env.TURN_URLS ?? '')
      .split(',')
      .map((u) => u.trim())
      .filter((u) => /^turns?:\S+$/i.test(u));
    const hasCoturn = Boolean(coturnSecret && coturnUrls.length > 0);

    if (!hasCfRealtime && !hasCoturn) {
      return jsonResponse({ error: 'TURN_NOT_CONFIGURED' }, 503);
    }

    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = await request.json();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      // allow empty or invalid JSON body
    }

    const turnstileToken =
      typeof body.turnstileToken === 'string' ? body.turnstileToken.trim() : '';

    if (env.TURNSTILE_SECRET_KEY) {
      if (!turnstileToken) {
        return jsonResponse({ error: 'TURNSTILE_REQUIRED' }, 403);
      }
      const form = new URLSearchParams();
      form.set('secret', env.TURNSTILE_SECRET_KEY);
      form.set('response', turnstileToken);
      const clientIp = request.headers.get('CF-Connecting-IP')?.trim();
      if (clientIp) {
        form.set('remoteip', clientIp);
      }

      let verifyJson: { success?: boolean };
      try {
        const verifyRes = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
        if (!verifyRes.ok) {
          return jsonResponse({ error: 'TURNSTILE_VERIFY_ERROR' }, 502);
        }
        verifyJson = (await verifyRes.json()) as { success?: boolean };
      } catch {
        return jsonResponse({ error: 'TURNSTILE_VERIFY_ERROR' }, 502);
      }

      if (!verifyJson || verifyJson.success !== true) {
        return jsonResponse({ error: 'TURNSTILE_FAILED' }, 403);
      }
    }

    const ttlSeconds = DEFAULT_TTL_SECONDS;
    const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
    const rawPlayerId = typeof body.playerId === 'string' ? body.playerId : '';
    const safeId = rawPlayerId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'guest';

    let iceServers: TurnIceServer[] | null = null;
    if (hasCfRealtime) {
      iceServers = await fetchCloudflareRealtimeTurn(cfTurnKeyId, cfTurnApiToken, ttlSeconds, safeId);
    }
    if (!iceServers && hasCoturn) {
      iceServers = await mintCoturnCredentials(coturnUrls, coturnSecret, expiry, safeId);
    }
    if (!iceServers) {
      return jsonResponse({ error: 'TURN_UPSTREAM_ERROR' }, 502);
    }

    return jsonResponse(
      {
        iceServers,
        expiresAtUnixSec: expiry,
        ttlSeconds,
      },
      200,
    );
  } catch {
    return jsonResponse({ error: 'TURN_INTERNAL_ERROR' }, 500);
  }
}

export async function onRequestOptions(): Promise<Response> {
  return new Response(null, {
    status: 204,
    headers: { ...BASE_CORS_HEADERS },
  });
}

export async function onRequest(): Promise<Response> {
  return jsonResponse({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'POST, OPTIONS' });
}
