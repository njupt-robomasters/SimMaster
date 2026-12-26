/**
 * Cloudflare Pages Function — Mode 1 TURN Temporary Credential Issuer
 * Implements `draft-uberti-behave-turn-rest` (HMAC-SHA1) with optional Turnstile verification.
 *
 * Environment bindings (configure in Cloudflare Pages dashboard):
 *   TURN_SHARED_SECRET   - coturn static-auth-secret
 *   TURN_URLS            - comma-separated turn:/turns: URLs
 *   TURNSTILE_SECRET_KEY - optional Turnstile secret to mitigate abuse
 *
 * Note: Cloudflare Pages `_headers` does NOT apply to Pages Functions responses, so every
 * dynamic response explicitly sets `Cache-Control: no-store`.
 */

interface Env {
  TURN_SHARED_SECRET?: string;
  TURN_URLS?: string;
  TURNSTILE_SECRET_KEY?: string;
}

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

export async function onRequestPost(context: { request: Request; env: Env }): Promise<Response> {
  const { request, env } = context;

  try {
    const urls = (env.TURN_URLS ?? '')
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);

    if (!env.TURN_SHARED_SECRET || urls.length === 0) {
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
          signal: AbortSignal.timeout(4000),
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

    const ttlSeconds = 3600;
    const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
    const rawPlayerId = typeof body.playerId === 'string' ? body.playerId : '';
    const safeId = rawPlayerId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'guest';
    const username = `${expiry}:${safeId}`;

    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(env.TURN_SHARED_SECRET),
      { name: 'HMAC', hash: 'SHA-1' },
      false,
      ['sign'],
    );
    const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(username));
    const bytes = new Uint8Array(sigBuf);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    const credential = btoa(binary);

    return jsonResponse(
      {
        iceServers: [{ urls, username, credential }],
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
