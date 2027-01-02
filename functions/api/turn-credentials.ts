import { SIGNAL_OFFLINE_MS } from '../../web/src/net/netConstants';

// The Realtime key and secret stay in Cloudflare Pages bindings.
interface Env {
  CF_TURN_KEY_ID?: string;
  CF_TURN_API_TOKEN?: string;
}

interface TurnIceServer {
  urls: string[];
  username: string;
  credential: string;
}

const ttlSeconds = 3600;
const CF_REALTIME_API_ORIGIN = 'https://rtc.live.cloudflare.com';

const ALLOWED_TURN_ORIGIN_RE =
  /^(?:https:\/\/(?:[a-z0-9-]+\.)?simmaster\.(?:app|pages\.dev)|https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?|simmaster:\/\/app|file:\/\/|null)$/i;

export function isAllowedTurnOrigin(origin: string | null): boolean {
  return !origin || ALLOWED_TURN_ORIGIN_RE.test(origin);
}

function corsHeaders(origin: string | null): Record<string, string> {
  return {
    ...(origin && isAllowedTurnOrigin(origin) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store',
  };
}

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  origin: string | null,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(origin),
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
): Promise<TurnIceServer[] | null> {
  const endpoint = `${CF_REALTIME_API_ORIGIN}/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ttl: ttlSeconds, customIdentifier: 'guest' }),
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
  const origin = request.headers.get('Origin');
  if (!isAllowedTurnOrigin(origin)) {
    return jsonResponse({ error: 'ORIGIN_NOT_ALLOWED' }, 403, null);
  }

  const keyId = env.CF_TURN_KEY_ID?.trim();
  const apiToken = env.CF_TURN_API_TOKEN?.trim();
  if (!keyId || !apiToken) {
    if (new URL(request.url).searchParams.get('optional') === '1') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }
    return jsonResponse({ error: 'TURN_NOT_CONFIGURED' }, 503, origin);
  }

  const signal = AbortSignal.timeout(SIGNAL_OFFLINE_MS / 3);
  const expiresAtUnixSec = Math.floor(Date.now() / 1000) + ttlSeconds;
  const iceServers = await fetchCloudflareRealtimeTurn(keyId, apiToken, signal);
  if (!iceServers) return jsonResponse({ error: 'TURN_UPSTREAM_ERROR' }, 502, origin);
  return jsonResponse({ iceServers, expiresAtUnixSec, ttlSeconds }, 200, origin);
}

export async function onRequestOptions(context?: { request?: Request }): Promise<Response> {
  const origin = context?.request?.headers.get('Origin') ?? null;
  if (!isAllowedTurnOrigin(origin)) {
    return new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }
  return new Response(null, { status: 204, headers: corsHeaders(origin) });
}

export async function onRequest(context?: { request?: Request }): Promise<Response> {
  const origin = context?.request?.headers.get('Origin') ?? null;
  return jsonResponse({ error: 'METHOD_NOT_ALLOWED' }, 405, origin, { Allow: 'POST, OPTIONS' });
}
