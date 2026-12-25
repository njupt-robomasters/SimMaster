/**
 * Cloudflare Pages Function — Mode 1 TURN Temporary Credential Issuer
 * Implements `draft-uberti-behave-turn-rest` (HMAC-SHA1) with optional Turnstile verification.
 *
 * Environment bindings (configure in Cloudflare Pages dashboard):
 *   TURN_SHARED_SECRET   - coturn static-auth-secret
 *   TURN_URLS            - comma-separated turn:/turns: URLs
 *   TURNSTILE_SECRET_KEY - optional Turnstile secret to mitigate abuse
 */

interface Env {
  TURN_SHARED_SECRET?: string;
  TURN_URLS?: string;
  TURNSTILE_SECRET_KEY?: string;
}

export async function onRequestPost(context: { request: Request; env: Env }): Promise<Response> {
  const { request, env } = context;
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };

  if (!env.TURN_SHARED_SECRET || !env.TURN_URLS) {
    return new Response(JSON.stringify({ error: 'TURN_NOT_CONFIGURED' }), { status: 503, headers: corsHeaders });
  }

  let body: { playerId?: string; turnstileToken?: string } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    // allow empty JSON body
  }

  if (env.TURNSTILE_SECRET_KEY) {
    if (!body.turnstileToken) {
      return new Response(JSON.stringify({ error: 'TURNSTILE_REQUIRED' }), { status: 403, headers: corsHeaders });
    }
    const form = new URLSearchParams();
    form.set('secret', env.TURNSTILE_SECRET_KEY);
    form.set('response', body.turnstileToken);
    const verifyRes = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
    });
    const verifyJson = (await verifyRes.json()) as { success?: boolean };
    if (!verifyJson.success) {
      return new Response(JSON.stringify({ error: 'TURNSTILE_FAILED' }), { status: 403, headers: corsHeaders });
    }
  }

  const ttlSeconds = 3600;
  const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
  const safeId = (body.playerId || 'guest').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  const username = `${expiry}:${safeId}`;

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(env.TURN_SHARED_SECRET),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(username));
  const bytes = new Uint8Array(sigBuf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  const credential = btoa(binary);

  const urls = env.TURN_URLS.split(',')
    .map((u) => u.trim())
    .filter(Boolean);

  return new Response(
    JSON.stringify({
      iceServers: [{ urls, username, credential }],
      expiresAtUnixSec: expiry,
      ttlSeconds,
    }),
    { status: 200, headers: corsHeaders }
  );
}

export async function onRequestOptions(): Promise<Response> {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}
