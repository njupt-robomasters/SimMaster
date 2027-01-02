import { SIGNAL_OFFLINE_MS } from '../../web/src/net/netConstants';

// The Realtime key and secret stay in Cloudflare Pages bindings.
interface Env {
  CF_TURN_KEY_ID?: string;
  CF_TURN_API_TOKEN?: string;
  TURNSTILE_SECRET_KEY?: string;
}

interface TurnIceServer {
  urls: string[];
  username: string;
  credential: string;
}

const ttlSeconds = 3600;
const CF_REALTIME_API_ORIGIN = 'https://rtc.live.cloudflare.com';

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
  if (!Array.isArray(raw)) return [];
  const servers: TurnIceServer[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const { username, credential } = entry;
    if (typeof username !== 'string' || !username || typeof credential !== 'string' || !credential) continue;
    const rawUrls: unknown[] = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    const urls = new Set(rawUrls
      .filter((u): u is string => typeof u === 'string')
      .map(u => u.trim())
      .filter(u => /^turns?:\S+$/i.test(u)));
    if (urls.size) servers.push({ urls: [...urls], username, credential });
  }
  return servers;
}

async function fetchCloudflareRealtimeTurn(
  keyId: string,
  apiToken: string,
  signal: AbortSignal,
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
      signal,
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as { iceServers?: unknown };
    const servers = normalizeTurnIceServers(payload?.iceServers);
    return servers.length > 0 ? servers : null;
  } catch {
    return null;
  }
}

export async function onRequestPost({ request, env }: { request: Request; env: Env }): Promise<Response> {
  const keyId = env.CF_TURN_KEY_ID?.trim();
  const apiToken = env.CF_TURN_API_TOKEN?.trim();
  if (!keyId || !apiToken) {
    if (new URL(request.url).searchParams.get('optional') === '1') {
      return new Response(null, { status: 204, headers: BASE_CORS_HEADERS });
    }
    return jsonResponse({ error: 'TURN_NOT_CONFIGURED' }, 503);
  }

  const signal = AbortSignal.timeout(SIGNAL_OFFLINE_MS / 3);
  const body = await request.json().catch(() => null) as { playerId?: unknown; turnstileToken?: unknown } | null;
  if (env.TURNSTILE_SECRET_KEY) {
    const token = typeof body?.turnstileToken === 'string' ? body.turnstileToken.trim() : '';
    if (!token) return jsonResponse({ error: 'TURNSTILE_REQUIRED' }, 403);

    const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY, response: token });
    const clientIp = request.headers.get('CF-Connecting-IP')?.trim();
    if (clientIp) form.set('remoteip', clientIp);

    try {
      const verify = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST', body: form, signal,
      });
      if (!verify.ok) return jsonResponse({ error: 'TURNSTILE_VERIFY_ERROR' }, 502);
      const result = await verify.json() as { success?: boolean };
      if (result?.success !== true) return jsonResponse({ error: 'TURNSTILE_FAILED' }, 403);
    } catch {
      return jsonResponse({ error: 'TURNSTILE_VERIFY_ERROR' }, 502);
    }
  }

  const rawId = typeof body?.playerId === 'string' ? body.playerId : '';
  const identifier = rawId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'guest';
  const expiresAtUnixSec = Math.floor(Date.now() / 1000) + ttlSeconds;
  const iceServers = await fetchCloudflareRealtimeTurn(keyId, apiToken, signal, identifier);
  if (!iceServers) return jsonResponse({ error: 'TURN_UPSTREAM_ERROR' }, 502);
  return jsonResponse({ iceServers, expiresAtUnixSec, ttlSeconds }, 200);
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
